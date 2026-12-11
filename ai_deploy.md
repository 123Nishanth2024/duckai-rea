# Deployment Guide

Instructions for operators and assistants deploying duckai-rea on Linux. Use the existing checkout when available. The stack connects directly to duck.ai and runs two supervised processes: the API and its local ONNX captcha solver.

## 1. Requirements

- Node.js 22.22.2+, 24.15+, or 26+, and npm (the Docker image uses Node.js 24).
- Python 3.9 or later with pip and virtual environment support.
- Direct outbound HTTPS access to duck.ai.
- The bundled `captcha/mobilenetv2-7.onnx` model and `captcha/imagenet_classes.txt` labels.

```bash
node --version
npm --version
python3 --version
ls captcha/mobilenetv2-7.onnx captcha/imagenet_classes.txt captcha/duck_check.py duck-main/server.js start.sh
```

If model files are stored in Git LFS, install Git LFS and run `git lfs install` followed by `git lfs pull`. An LFS pointer is not a usable ONNX model. ONNX Runtime must provide a wheel for the host's Python version and platform; do not assume native Android/Termux support.

## 2. Install and Configure

From the repository root:

```bash
npm install
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r captcha/requirements.txt
python3 -c "import onnxruntime, PIL, numpy; print('Python dependencies ready')"
cp -n .env.example .env
```

On Debian/Ubuntu, install `python3-venv` if needed. In `.env`, set `PYTHON` to the absolute path of `.venv/bin/python` when using systemd or another manager that does not activate the virtual environment. `start.sh` checks dependencies with this interpreter and passes it to the solver.

| Setting | Purpose | Default |
| --- | --- | --- |
| `HOST` | Local API bind address | `127.0.0.1` |
| `PORT` | API port | `8899` |
| `API_KEY` | Authentication token; generated if empty | Empty |
| `PUBLIC_BASE_URL` | Public origin for generated image URLs | Request host |
| `DUCK_MODEL` | Default model | `gpt-6-luna` |
| `PYTHON` | Python interpreter for ONNX inference | `python3` |
| `CAPTCHA_HOST` | Solver bind address; keep private | `127.0.0.1` |
| `CAPTCHA_PORT` | Solver port | `9977` |
| `CAPTCHA_SOLVER` | Solver URL used by the API | `http://127.0.0.1:9977/topk` |
| `MAX_CONCURRENCY` | Concurrent upstream requests | `2` |
| `CORS_ORIGIN` | Allowed browser origin | `*` |

Start with the default concurrency and increase only after testing memory use and upstream rate limits. If changing the solver port, update its URL too. `.env` is sourced as shell configuration by `start.sh`; use shell-compatible assignments and quote values containing spaces or shell metacharacters.

Authentication is always enabled. An empty `API_KEY` generates a random key saved in `data/api_key` with mode `600`. If an explicit `API_KEY` is configured, use that value; the generated-key file may be absent or contain an older key. Startup logs disclose only the key source. Startup fails if a generated key cannot be persisted.

Direct connections are the default. If needed, configure an HTTP(S) forward proxy with `HTTP_PROXY` / `HTTPS_PROXY`; `NO_PROXY` controls bypasses, and lowercase equivalents are accepted. SOCKS and `ALL_PROXY` are unsupported. Local captcha requests stay direct. In Docker, use a proxy address reachable from the container rather than a host loopback URL.

## 3. Start Locally

```bash
bash start.sh
```

The solver listens at `127.0.0.1:9977` and the API at `127.0.0.1:8899` by default. Startup fails if Python or the model assets are missing. If Python dependencies are missing, startup attempts to install them using `PYTHON`; installing them in advance in a virtual environment avoids system pip restrictions. Stop both services with `Ctrl+C`.

For a persistent Linux deployment, create `/etc/systemd/system/duckai-rea.service` with the following content, replacing the checkout path and service account:

```ini
[Unit]
Description=duckai-rea OpenAI-compatible API
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=duckai
WorkingDirectory=/opt/duckai-rea
ExecStart=/usr/bin/bash /opt/duckai-rea/start.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

The account must exist, have access to Node and Python, and be able to write `data/` and `duck-main/output/`. Set `PYTHON=/opt/duckai-rea/.venv/bin/python` in `.env` for this example. If Node is installed outside the system PATH, configure the service PATH accordingly.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now duckai-rea
sudo systemctl status duckai-rea --no-pager
sudo journalctl -u duckai-rea -f
```

## 4. Docker Alternative

Docker installs Node and Python dependencies in the image; host dependency installation is unnecessary.

```bash
cp -n .env.example .env
docker compose config
docker compose up -d --build
docker compose logs -f
```

Use `PYTHON=python3` in the container, not a host virtual environment path. Compose sets `HOST=0.0.0.0` inside the container and publishes only the host loopback address. The host and container ports follow `PORT` from `.env`, defaulting to `8899`. The solver is not published. Keep its default loopback address and URL because both processes share the container.

Bind mounts preserve generated keys in `./data` and images in `./duck-main/output`. Keep these directories writable and private. `docker compose down` stops the stack; `docker compose up -d` starts it again. The configured restart policy restarts it after Docker restarts.

## 5. Verify

Run these checks before reporting a deployment as successful. Adjust addresses if ports changed. A solver health response confirms the HTTP listener only; a real inference request is needed to verify the Python runtime and model.

Run `npm test` for automated local regressions before deployment. Unsupported chat options (`max_tokens`, `max_completion_tokens`, `stop`, structured response formats, and strict tool schemas) return `400`; unknown model names return `404`. See the README for supported API options. Numeric concurrency and timing settings must be valid integers, and `REQUEST_TIMEOUT_MS` covers queue waits, upstream requests, and captcha solving.

```bash
# Use the configured API_KEY instead if it is nonempty.
KEY=$(cat data/api_key)
curl -f http://127.0.0.1:9977/health
curl -f -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/health
curl -f -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/v1/models
```

For Docker, run the solver check inside the container using Node:

```bash
docker compose exec duckai node -e 'fetch("http://127.0.0.1:9977/health").then(async r => { console.log(await r.text()); if (!r.ok) process.exitCode = 1; }).catch(e => { console.error(e); process.exitCode = 1; })'
```

To test inference locally with a real image:

```bash
curl -f http://127.0.0.1:9977/check \
  -H 'Content-Type: image/jpeg' --data-binary @/path/to/test.jpg
```

Expect JSON containing a boolean `duck`, a numeric `confidence`, and class predictions. In Docker, run an equivalent request from inside the container, or use a successful captcha-solving upstream request as evidence. Do not expose port `9977` for testing.

Chat:

```bash
curl -f http://127.0.0.1:8899/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"Introduce yourself in one sentence."}]}'
```

Streaming:

```bash
curl -fN http://127.0.0.1:8899/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6-luna","stream":true,"messages":[{"role":"user","content":"Count to five."}]}'
```

Image generation:

```bash
curl -f http://127.0.0.1:8899/v1/images/generations \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6-luna","prompt":"a cute duck on a pond, sunny day","n":1,"size":"1024x1024"}'
```

Expect a `data` array containing image URLs. Request `"response_format":"b64_json"` for base64 output. Image generation can take tens of seconds. Inspect logs for network failures, upstream rate limits, captcha failures, or content restrictions before retrying. API requests without a valid key should return `401`.

OpenAI SDK example, after installing the `openai` Python package:

```python
from pathlib import Path
from openai import OpenAI

key = Path("data/api_key").read_text().strip()  # Or the explicitly configured key.
client = OpenAI(base_url="http://127.0.0.1:8899/v1", api_key=key)
print(client.chat.completions.create(
    model="gpt-6-luna",
    messages=[{"role": "user", "content": "hello"}],
).choices[0].message.content)
```

## 6. Public Access

Keep the API on host loopback and place it behind an HTTPS reverse proxy. This also works with Compose's loopback port mapping. Set `PUBLIC_BASE_URL=https://api.example.com` and restart the service so generated image URLs use the public origin.

Example Nginx location inside an appropriately configured TLS server:

```nginx
location / {
    proxy_pass http://127.0.0.1:8899;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;
    proxy_read_timeout 300s;
}
```

For an intentional direct public listener, local startup requires `HOST=0.0.0.0`; Docker requires changing the host address in the Compose port mapping. Restrict access with appropriate firewall rules and provide TLS. Never publish the solver port.

## 7. Troubleshooting

| Symptom | Check |
| --- | --- |
| `Cannot find module 'express'` | Run `npm install` in the repository root. |
| `401 invalid api key` | Use the configured key or the current generated key with the Authorization header. |
| API unreachable externally | Loopback is the default; configure an HTTPS reverse proxy. |
| `No module named onnxruntime` | Install requirements with the same `PYTHON` interpreter used by startup. |
| System pip rejects installation | Use a virtual environment and configure its Python path. |
| Solver health passes but inference fails | Check model/labels, Python dependencies, and interpreter path. |
| Chat returns 418 | Check solver logs, inference, and `CAPTCHA_SOLVER`. |
| Upstream connection failures | Verify direct HTTPS access to duck.ai from the host or container. |
| Image generation fails or returns 451 | Inspect logs for upstream content restrictions and try an appropriate prompt. |
| Port already in use | Change `PORT`; update the reverse proxy and test URLs. |
| Slow first request | Captcha solving and proof-of-work can add startup latency. |
| Memory pressure | Lower `MAX_CONCURRENCY` and monitor Python inference processes. |

Image inputs do not read local paths. Remote image URLs have SSRF checks and must return images. Keep `.env`, generated keys, outputs, and logs out of version control.

## 8. Handoff

Report the actual deployment state, including checks that could not be completed:

- Base URL and available models (`GET /v1/models`).
- How to retrieve the API key securely.
- Copyable authenticated chat and image requests.
- Process manager, restart behavior, log command, and bind address.
- Results of health, model listing, solver inference, chat, streaming, and image checks.

Do not describe health checks alone as proof that upstream requests or ONNX inference work.
