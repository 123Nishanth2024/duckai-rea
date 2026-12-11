const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");

function harness(env = {}) {
  const calls = [];
  const timers = [];
  const removed = [];
  const process = new EventEmitter();
  process.env = env;
  process.exit = (code) => { process.exitCode = code; };
  const server = {
    listen() {},
    close(callback) { this.closed = true; this.onClose = callback; },
    closeAllConnections() { this.connectionsClosed = true; },
  };
  const context = {
    __dirname: path.resolve(__dirname, ".."),
    Buffer, URL, process,
    console: { log() {} },
    setTimeout(fn, delay) {
      const timer = { fn, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    require(name) {
      if (name === "http") return {
        createServer(handler) { server.handler = handler; return server; },
      };
      if (name === "fs") return {
        writeFileSync() {},
        unlink(file, callback) { removed.push(file); callback(); },
      };
      if (name === "child_process") return {
        execFile(py, args, options, callback) {
          const child = { signals: [], kill(signal) { this.signals.push(signal); } };
          calls.push({ py, args, options, callback, child });
          return child;
        },
      };
      return require(name);
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  async function request(data, url = "/topk") {
    const req = new EventEmitter();
    Object.assign(req, { method: "POST", url, headers: { "content-type": "application/json" } });
    let result;
    const res = {
      writeHead(status) { this.status = status; },
      end(body) { result = { status: this.status, body: JSON.parse(body) }; },
    };
    const done = server.handler(req, res);
    req.emit("data", Buffer.from(JSON.stringify(data)));
    req.emit("end");
    await done;
    return result;
  }
  return { context, calls, timers, removed, process, server, request };
}

function result(file, confidence = 0.5) {
  return { path: file, duck: true, confidence, top: [{ label: "drake", prob: 0.5 }] };
}

test("rejects invalid concurrency before listening", () => {
  for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "9007199254740992"]) {
    assert.throws(() => harness({ MAX_CONCURRENCY: value }), /positive integer/);
  }
  harness({ MAX_CONCURRENCY: "1" });
});

test("rejects subprocess failure even with complete valid stdout", async () => {
  const h = harness();
  const pending = h.context.runCheckMany(["/a"]);
  h.calls[0].callback(new Error("timed out"), JSON.stringify(result("/a")), "timeout");
  await assert.rejects(pending, /timeout/);
});

test("requires exact result count, paths, boolean verdicts and finite probabilities", async () => {
  const valid = [result("/a"), result("/b")];
  const cases = [
    [], [valid[0]], [...valid, result("/c")],
    [valid[0], valid[0]], [valid[0], result("/other")],
    [valid[0], { ...valid[1], path: "/x/../b" }],
    [valid[0], null], [valid[0], { ...valid[1], duck: "true" }],
    [valid[0], { ...valid[1], confidence: "0.5" }],
    [valid[0], result("/b", null)], [valid[0], result("/b", -0.1)],
    [valid[0], result("/b", 1.1)],
    [valid[0], { ...valid[1], top: null }],
    [valid[0], { ...valid[1], top: [{ label: 3, prob: 0.2 }] }],
    [valid[0], { ...valid[1], top: [{ label: "drake", prob: 1.1 }] }],
  ];
  for (const rows of cases) {
    const h = harness();
    const pending = h.context.runCheckMany(["/a", "/b"]);
    h.calls[0].callback(null, rows.map(JSON.stringify).join("\n"), "");
    await assert.rejects(pending, /bad python output/);
  }
  for (const stdout of ['{"confidence": NaN}', JSON.stringify(valid[0]) + '\n{"path":"/b","duck":true,"confidence":1e999,"top":[]}']) {
    const h = harness();
    const pending = h.context.runCheckMany(["/a", "/b"]);
    h.calls[0].callback(null, stdout, "");
    await assert.rejects(pending, /bad python output/);
  }
});

test("accepts complete results in any order without changing scores", async () => {
  const h = harness();
  const pending = h.context.runCheckMany(["/a", "/b"]);
  const rows = [result("/b", 1), { ...result("/a", 0), duck: false }];
  h.calls[0].callback(null, rows.map(JSON.stringify).join("\n"), "");
  assert.equal(JSON.stringify(await pending), JSON.stringify(rows));
});

test("null and scalar JSON produce HTTP 400 without spawning Python", async () => {
  const h = harness();
  for (const input of [null, false, 1, "images"]) {
    assert.equal((await h.request(input)).status, 400);
  }
  assert.equal(h.calls.length, 0);
});

test("HTTP batches fail on partial output and clean up every temporary image", async () => {
  const h = harness();
  const pending = h.request({ count: 2, k: 1, images: ["data:image/png;base64,YQ==", "data:image/png;base64,Yg=="] });
  await Promise.resolve();
  const call = h.calls[0];
  call.callback(null, JSON.stringify(result(call.args.at(-2))), "");
  assert.equal((await pending).status, 500);
  assert.equal(h.removed.length, 2);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} terminates active children and rejects queued/new inference`, async () => {
    const h = harness({ MAX_CONCURRENCY: "1" });
    const active = h.context.withSlot(() => h.context.runCheckMany(["/a"]));
    const queued = h.context.withSlot(() => h.context.runCheckMany(["/b"]));
    const activeRejected = assert.rejects(active, /shutting down/);
    const queuedRejected = assert.rejects(queued, /shutting down/);
    h.process.emit(signal);
    h.process.emit(signal);
    assert.equal(h.server.closed, true);
    assert.deepEqual(h.calls[0].child.signals, ["SIGTERM"]);
    await queuedRejected;
    await assert.rejects(h.context.withSlot(() => h.context.runCheckMany(["/c"])), /shutting down/);
    await assert.rejects(h.context.runCheckMany(["/d"]), /shutting down/);
    assert.equal((await h.request({}, "/health")).status, 503);
    h.calls[0].callback(new Error("terminated"), "", "");
    await activeRejected;
    h.server.onClose();
    assert.equal(h.calls.length, 1);
    assert.equal(h.timers.length, 2);
    assert.ok(h.timers.every((timer) => timer.cleared));
  });
}

test("shutdown escalates to SIGKILL and bounds exit for stuck children/connections", () => {
  const h = harness();
  h.context.runCheckMany(["/a"]);
  h.process.emit("SIGTERM");
  h.timers.find((timer) => timer.delay === 1000).fn();
  assert.deepEqual(h.calls[0].child.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(h.server.connectionsClosed, true);
  h.timers.find((timer) => timer.delay === 2000).fn();
  assert.equal(h.process.exitCode, 1);
});
