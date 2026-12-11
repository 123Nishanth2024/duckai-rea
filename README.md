# duckai-rea

A self-hosted **OpenAI-compatible API** for [duck.ai](https://duck.ai). The main service connects directly to duck.ai, with a local ONNX service for captcha classification.

| Directory | Purpose | Default listener |
| --- | --- | --- |
| `captcha/` | Node HTTP service and Python ONNX duck classifier | `127.0.0.1:9977` |
| `duck-main/` | OpenAI-compatible chat and image generation | `127.0.0.1:8899` |

## API

- `POST /v1/chat/completions`: chat with streaming, `tools` / `tool_calls`, and `reasoning_content`.
- `POST /v1/images/generations`: text-to-image and reference-image generation with `n`, `size`, and `response_format`.
- `GET /v1/models`: available models.
- `GET /health`: service health.
- `GET /files/:name`: generated image files.

Base URL: `http://<host>:8899/v1`. Authentication is required for all endpoints, including health checks and image downloads.

This API implements a subset of OpenAI request options. Unknown models return `404`. Required and named tool choices are enforced, and tool descriptions and parameter schemas are passed to the model. Strict tool-schema enforcement, `max_tokens`, `max_completion_tokens`, `stop`, and JSON/structured `response_format` for chat are unsupported and return `400`. Image `n` must be an integer from 1 to 4, and image `response_format` accepts `url` or `b64_json`.

## Quick Start

Use Linux with Node.js 22.22.2+, 24.15+, or 26+, Python 3.9 or later, and direct outbound HTTPS access to duck.ai. The Docker image uses Node.js 24.

Set `REPOSITORY_URL` to your repository's Git URL before running the clone command below. If you already have a checkout, start from its root directory and skip the first two commands.

```bash
git clone "https://github.com/123Nishanth2024/duckai-rea" duckai-rea
cd duckai-rea
cp .env.example .env
npm install
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r captcha/requirements.txt
bash start.sh
```

On Debian/Ubuntu, install `python3-venv` if virtual environment creation fails. Keep the environment activated when starting the service, or set `PYTHON=/absolute/path/to/duckai-rea/.venv/bin/python` in `.env` for a process manager. The ONNX model and labels must be present in `captcha/`.

If `API_KEY` is empty, the service generates a random key on first start and saves it to `data/api_key` with mode `600`. To use a fixed key, set `API_KEY` in `.env`. Use that configured key in the examples below; `data/api_key` is for automatically generated keys. Startup logs show the key source without disclosing the key. Startup fails if a generated key cannot be saved.

In another terminal, check the service:

```bash
KEY=$(cat data/api_key)
curl -f -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/health
curl -f -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/v1/models
```

Chat:

```bash
curl http://127.0.0.1:8899/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"hello"}]}'
```

Generate an image:

```bash
curl http://127.0.0.1:8899/v1/images/generations \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6-luna","prompt":"a cute duck on a pond","n":1,"size":"1024x1024"}'
```

## Docker

```bash
cp .env.example .env  # Only if .env does not already exist.
docker compose up -d --build
docker compose logs -f
```

Compose publishes the API at `127.0.0.1:8899` on the host and keeps the solver inside the container. It persists API keys in `./data` and generated images in `./duck-main/output`. The API listens on `0.0.0.0` inside the container so port forwarding works; host access remains loopback-only. Use the default `PYTHON=python3` in Docker, rather than a host virtual environment path.

## Configuration

Settings come from the root `.env` file or environment variables. `start.sh` loads `.env`, which takes precedence over inherited values. See [.env.example](.env.example) for all sample settings and [ai_deploy.md](ai_deploy.md) for deployment and verification steps.

- `API_KEY`: required authentication; generated and persisted when unset.
- `HOST` / `PORT`: API listener, default `127.0.0.1:8899` for local startup.
- `PUBLIC_BASE_URL`: public origin for generated image URLs, such as `https://api.example.com`; otherwise the request host is used.
- `CAPTCHA_SOLVER`: local solver endpoint, default `http://127.0.0.1:9977/topk`.
- `PYTHON`: interpreter for dependency checks and ONNX inference, default `python3`.
- `CAPTCHA_HOST` / `CAPTCHA_PORT`: local solver listener; keep it private. Update `CAPTCHA_SOLVER` if you change these values in `.env`.
- `MAX_CONCURRENCY`: concurrent upstream requests, default `2`. Increase gradually after measuring memory usage and upstream limits.
- `REQUEST_TIMEOUT_MS`: request deadline covering queue waits, upstream requests, and captcha solving, default `180000`. Disconnects cancel queued and active work. Numeric concurrency, queue, and timing settings must be valid integers.
- `CORS_ORIGIN`: allowed browser origin, default `*`.

The host must be able to reach duck.ai directly. Availability, rate limits, captcha challenges, and content restrictions depend on the upstream service.

Run `npm test` to verify HTTP API behavior, streaming and retries, captcha recovery and solver error handling, queue cancellation, image download protections, optional HTTP proxy tunneling, and `NO_PROXY` bypasses. The automated suite uses local fixtures; actual model inference and live upstream acceptance require separate checks.

If a forward proxy is required, the API supports `HTTP_PROXY` / `HTTPS_PROXY` and `NO_PROXY`, including lowercase equivalents. Leave them unset for direct connections. Use an HTTP(S) proxy URL; SOCKS and `ALL_PROXY` are not supported. Local captcha requests remain direct. In Docker, a proxy on the host must use an address reachable from the container; `127.0.0.1` refers to the container itself.

## Security

- Send `Authorization: Bearer <key>` or `x-api-key: <key>` with every API request.
- For public access, place the API behind a reverse proxy with TLS. Keep the solver port private.
- Image inputs accept data URLs, raw base64, or public HTTP(S) image URLs. Strings are never interpreted as local file paths.
- Remote image fetching blocks private, loopback, and link-local addresses, pins validated DNS addresses, rejects redirects, and enforces a 20 MiB limit while reading the response.
- Generated files use restricted names such as `gen-*.jpg` and require API authentication.
- Keep `.env`, `data/`, generated images, and logs out of version control.

## Layout

```text
duckai-rea/
  captcha/           # Local solver, ONNX model, labels, and Python requirements
  duck-main/         # API server and SDK core (src/)
  start.sh           # Starts and supervises both services
  .env.example
  Dockerfile
  docker-compose.yml
  ai_deploy.md       # Deployment guide for operators and assistants
  README.md
```

## Notice

This project is intended for learning and research. Follow duck.ai's terms of service and applicable laws. The repository contains no real account credentials, payment secrets, or OAuth keys.
