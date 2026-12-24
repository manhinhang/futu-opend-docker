# End-to-end test

A `node:test` suite (`script/e2e.test.mjs`) that drives the FutuOpenD container with **real credentials** and verifies the full stack: container process health, TCP API + WebSocket readiness, zero-dependency OpenAPI binary protocol + paper-trade account discovery, and the official Futu Python SDK (`futu-api`).

Runs both **locally** and in **GitHub Actions** (`.github/workflows/e2e.yml`) using a dedicated paper-trade-only Futu account via repository secrets (`FUTU_ACCOUNT_ID` and `FUTU_ACCOUNT_PWD_MD5`).

## Why

The CI publish workflow's "validation" step (`.github/workflows/publish.yml:117`) accepts both exit code `0` _and_ `14` (login-failed) as a pass — it only checks that the binary starts. Without E2E tests, nothing proves the image can log in, hash the password (`script/start.sh`), apply the XML template, mount the RSA key, serve the OpenAPI + WebSocket ports, or talk to Futu client SDKs.

This suite fills that gap. It catches:

- Broken `start.sh` sed replacements
- MD5 hashing regressions (`FUTU_ACCOUNT_PWD_MD5` was added in commit `bedcded`)
- XML template drift
- Upstream OpenD behavior changes after a version bump
- RSA pem mount/permission issues (`>>>API启用RSA: 否`)
- WebSocket / port-mapping configuration mistakes
- OpenAPI RSA + AES-128-CBC handshake, `GetGlobalState`, simulated (`TrdEnv_Simulate`) trading, and official `futu-api` Python SDK compatibility across both `ubuntu` and `centos` targets

CI publish builds keep their existing exit-code gate; `.github/workflows/e2e.yml` runs the full E2E suite on `workflow_dispatch`, pushes to `main`, and same-repo PRs (skipping docs-only changes, fork PRs, and Dependabot PRs).

## What it verifies

| #   | Test (`script/e2e.test.mjs`)                                                             | Signal                                                                                                     |
| --- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1   | `container is up and not in a failed state`                                              | `docker inspect` health is not `unhealthy`/`missing`                                                       |
| 2   | `FutuOpenD process is running inside the container`                                      | `pgrep FutuOpenD` succeeds                                                                                 |
| 3   | `TCP API port is reachable from the host`                                                | `net.connect` to `127.0.0.1:11111`                                                                         |
| 4   | `logs do not contain a login-failure marker and confirm RSA is enabled`                  | No `login fail` / `密码错误` / `登录失败` / `verify code error`, plus `>>>API启用RSA: 是` in `docker logs` |
| 5   | `WebSocket handshake completes with HTTP 101 Switching Protocols`                        | Raw HTTP upgrade against `127.0.0.1:33333` returns `HTTP/1.1 101` + `Sec-WebSocket-Accept`                 |
| 6   | `OpenAPI InitConnect (RSA) and GetGlobalState (AES-CBC) succeed`                         | `script/lib/futu-client.mjs` completes encrypted `1001` + `1002` (`qotLogined` and `trdLogined` true)      |
| 7   | `OpenAPI Trd_GetAccList returns simulated (paper-trade) account(s)`                      | `2001` returns at least one `TrdEnv_Simulate` (`0`) account                                                |
| 8   | `Futu Python SDK (OpenQuoteContext + OpenSecTradeContext) connects with RSA and queries` | `script/e2e_python_sdk.py` passes `get_global_state`, `get_acc_list`, and read-only simulated queries      |
| 9   | `container still up after API exercise`                                                  | Health re-inspected post-handshake                                                                         |

Note on Test 8 (Python SDK): when `E2E_REQUIRE_PYTHON_SDK` is unset/false locally and `futu-api` is not installed under `E2E_PYTHON_BIN` (default `python3`), Test 8 skips cleanly so local Node-only runs keep working. In CI (`E2E_REQUIRE_PYTHON_SDK=true`), a missing Python SDK fails the test.

A Node `futu-api` npm SDK prototype also remains parked at `script/lib/_pending/futu-probe.mjs` — see [Future work](#future-work).

The "ready" gate before tests run waits for OpenD's log line `>>>WebSocket监听地址:`, which is only printed _after_ successful login (`script/e2e.test.mjs` `READY_MARKER_RE`).

## Architecture

```text
e2e.test.mjs (before)
    │
    ├── preflight()              docker, futu.pem (or LOCAL_RSA_FILE_PATH), opend_version.json, env creds
    │                             (or pre-populated .env.e2e)
    ├── readEnvCredentials() ── FUTU_ACCOUNT_ID + FUTU_ACCOUNT_PWD_MD5 (preferred),
    │                             deprecated FUTU_ACCOUNT_PWD, or FUTU_OPEND_LOGIN_BY_REMEMBER=1
    │   └── writeEnvFile()       .env.e2e (mode 0600)
    │                             • BASE_IMG (ubuntu | centos, default ubuntu)
    │                             • FUTU_ACCOUNT_ID / FUTU_ACCOUNT_PWD_MD5 or FUTU_OPEND_LOGIN_BY_REMEMBER=1
    │                             • LOCAL_RSA_FILE_PATH (host bind-mount)
    │                             • FUTU_OPEND_WEBSOCKET_PORT=33333 / FUTU_OPEND_WEBSOCKET_IP=0.0.0.0
    │                               (read by start.sh inside the container)
    │                             • FUTU_OPEND_SIMULATE_TRADE=enable
    │                             • FUTU_OPEND_VER (sourced from opend_version.json's
    │                               stableVersion; consumed by compose build.args)
    ├── composeUp() ──────────── docker compose --build                          (script/lib/docker.mjs)
    │                             -f docker-compose.yaml --env-file .env.e2e
    │                             target: final-${BASE_IMG:-ubuntu}-target
    └── waitForReady()           tail logs → drive interactive telnet login (10.10+/10.12+)
                                 → gate on >>>WebSocket监听地址 / fail-fast on >>>登录失败
                                 (in CI / E2E_FAIL_ON_2FA=1, also fail-fast on SMS 2FA or CAPTCHA)

it() × 9 (Docker + WS + Node OpenAPI TCP client + Python futu-api SDK)

after → fullCleanup() → composeDown [-v unless login_by_remember] [+ rm .env.e2e if generated]
```

A single compose file (`docker-compose.yaml`) is used. Container env values come from compose-time interpolation (`${VAR:-default}` in the `environment:` block); a user-created `.env` (copied from the tracked `.env.example` template; the user-local `.env` is gitignored) is auto-loaded for the bare `docker compose up` case, and the e2e test passes `--env-file .env.e2e` to inject real creds + WebSocket settings. The compose file uses `network_mode: host` (and `build.network: host`) by default — verified necessary for OpenD's outbound to Futu on this setup; bridge networking silently produces `>>>登录失败,网络异常`.

## Prerequisites (one-time)

1. **Docker daemon running.**
2. **`FUTU_ACCOUNT_ID`, `FUTU_ACCOUNT_PWD_MD5`, and `FUTU_ACCOUNT_PWD` (or `FUTU_OPEND_LOGIN_BY_REMEMBER=1` with cached `futu-opend-data`) set** in the shell that runs `npm run test:e2e`. Because FutuOpenD 10.10+/10.12+ ignores XML `<login_account>`/`<login_pwd_md5>` and prompts interactively (`请输入账号` / `Please enter account` → `请输入密码` / `Please enter password` → remember Y/N), `e2e.test.mjs` keeps `FUTU_ACCOUNT_PWD` in Node process memory solely to answer the telnet password prompt (port `22222`) — it is never written to `.env.e2e` or injected into the container environment when `FUTU_ACCOUNT_PWD_MD5` is present, and is scrubbed from diagnostic log tails. When `FUTU_OPEND_LOGIN_BY_REMEMBER=1` is set (and `RememberAccList.dat` is already cached in `futu-opend-data`), password env vars are optional and cleanup runs `docker compose down --remove-orphans` without `-v` so the remembered session persists. Source creds however you like — 1Password CLI, `.env`, or manual export. With the `op` CLI:

   ```bash
   export FUTU_ACCOUNT_ID=$(op read "op://<vault>/<item>/username")
   # Preferred: MD5 hash so plaintext never enters the shell or .env.e2e.
   export FUTU_ACCOUNT_PWD_MD5=$(op read "op://<vault>/<item>/password" | tr -d '\n' | md5sum | awk '{print $1}')
   # Legacy fallback (deprecated; still accepted by the harness):
   # export FUTU_ACCOUNT_PWD=$(op read "op://<vault>/<item>/password")
   ```

   Replace `<vault>` and `<item>` with your own UUIDs (extract from your 1Password share URL: `&v=<vault>&i=<item>`). The test never invokes `op` — it has no opinion on where the values come from. If you can't set env vars in the launching shell (e.g. non-interactive agent), see the **Pre-populating .env.e2e** subsection below.

3. **`./futu.pem` exists with mode `0644`** (or point `LOCAL_RSA_FILE_PATH` at an existing `0644` key file).

   ```bash
   openssl genrsa -out futu.pem 1024
   chmod 0644 futu.pem
   ```

   `0600` will fail at runtime: the in-container `futu` user runs as a different UID than the host owner of the file, so it can't read a `0600`-mode bind mount. The test will start, OpenD will log `>>>API启用RSA: 否`, and Futu will reject the login.

4. **`node_modules/` not root-owned.** If a previous `npm install` ran as root, `npm install` will `EACCES`:

   ```bash
   sudo rm -rf node_modules package-lock.json
   ```

5. **`npm install`** — only the existing dependencies; the test has no extra runtime npm requirements.

## Quick start

```bash
# 1. Export creds in the shell. Source them however you like.
export FUTU_ACCOUNT_ID=$(op read "op://<vault>/<item>/username")
# Preferred — MD5 hash, never plaintext:
export FUTU_ACCOUNT_PWD_MD5=$(op read "op://<vault>/<item>/password" | tr -d '\n' | md5sum | awk '{print $1}')
# Or, deprecated legacy fallback:
# export FUTU_ACCOUNT_PWD=$(op read "op://<vault>/<item>/password")

# 2. Run the test.
npm install
npm run test:e2e

# 3. If OpenD prompts for an SMS verification code on first login,
#    drop the digits into /tmp/futu-sms-code:
echo 123456 > /tmp/futu-sms-code
```

Expected outcome on a healthy run: **9 passing** (or 8 passing + 1 skipped if `futu-api` is not installed locally), ~30–60s total once the image is cached locally.

To include the official Futu Python SDK test locally:

```bash
pip install -r script/requirements-e2e.txt
E2E_REQUIRE_PYTHON_SDK=1 npm run test:e2e
```

To target CentOS locally instead of Ubuntu:

```bash
BASE_IMG=centos npm run test:e2e
```

### Pre-populating `.env.e2e`

The test detects an existing `.env.e2e` and skips the env-var read entirely (`script/e2e.test.mjs:312-326`). Useful when:

- The shell launching `npm run test:e2e` can't export env vars (e.g. non-interactive agent runner).
- You want to source credentials from somewhere other than env vars (1Password file, manual paste, etc.).

Minimal `.env.e2e` template (use `FUTU_ACCOUNT_PWD_MD5`; the deprecated
`FUTU_ACCOUNT_PWD` is still accepted but triggers a stderr warning at startup):

```bash
FUTU_ACCOUNT_ID=<your-account-id>
FUTU_ACCOUNT_PWD_MD5=<md5-of-your-password>
# Or, deprecated legacy fallback:
# FUTU_ACCOUNT_PWD=<your-password>
LOCAL_RSA_FILE_PATH=/absolute/path/to/futu.pem
FUTU_OPEND_WEBSOCKET_PORT=33333
FUTU_OPEND_WEBSOCKET_IP=0.0.0.0
FUTU_OPEND_VER=10.13.7308   # mirror opend_version.json's stableVersion
```

Write it with mode `0600`. The test will leave a pre-populated `.env.e2e` alone on cleanup; only files it generated itself get unlinked. If `FUTU_OPEND_LOGIN_BY_REMEMBER=1` is set in `.env.e2e` or the environment, `fullCleanup()` preserves `futu-opend-data` across runs. Both `npm run test:e2e` and `npm run test:k8s` accept `FUTU_OPEND_LOGIN_BY_REMEMBER=1` (with `e2e.k8s.test.mjs` injecting `FUTU_OPEND_LOGIN_BY_REMEMBER: "1"` onto the Deployment container env) and `LOCAL_RSA_FILE_PATH`.

## 2FA / SMS handling

OpenD may require an SMS verification code or picture CAPTCHA on first login from a new device, and Futu's "device whitelist" can wear off.

- **Non-interactive CI (`CI=true` or `E2E_FAIL_ON_2FA=1`)**: `waitForReady()` fails fast immediately if OpenD emits either an SMS 2FA or picture CAPTCHA prompt, avoiding a 5-minute hang on an ephemeral GitHub-hosted runner.
- **Interactive / local runs**: the test detects the SMS prompt by tailing `docker logs` for any of: `input_phone_verify_code`, `verify code`, `短信验证码`, `手机验证码` (`script/e2e.test.mjs`). It then routes the user response one of two ways:

- **TTY (`input.isTTY` true)**: standard `readline` prompt.
- **Non-TTY (agent runner, dmux pane)**: prints a banner and polls `/tmp/futu-sms-code`. Operator writes the digits to that file (`echo 123456 > /tmp/futu-sms-code`); the test consumes and `unlink`s it (`script/e2e.test.mjs`).

Either way, the code is **delivered to OpenD via telnet on port 22222** with `\r\n` line termination (`script/lib/docker.mjs` `sendTelnetCommand`). `docker attach` to PID 1 silently drops input on this image — telnet is the documented automation entrypoint per the README's "Method 2: telnet" section.

The 5-minute file-drop timeout is enough for a normal SMS round-trip; the overall `npm run test:e2e` timeout is 10 minutes.

## GitHub Actions CI (`.github/workflows/e2e.yml`)

- **Secrets**: `FUTU_ACCOUNT_ID`, `FUTU_ACCOUNT_PWD_MD5`, and `FUTU_ACCOUNT_PWD` repository secrets (dedicated paper-trade-only account; `FUTU_ACCOUNT_PWD` is used in runner memory to answer OpenD 10.12+'s interactive telnet login prompt and masked by GitHub Actions).
- **Triggers**: `workflow_dispatch` (input `base_img`: `all` / `ubuntu` / `centos`), `push` on `main`, and `pull_request` on `main`.
- **Fork and Dependabot PR safety**: `unit-tests` (Node + Python unit tests) runs on all PRs without secrets. The `e2e` job skips fork PRs, Dependabot PRs (GitHub withholds Actions repository secrets from `dependabot[bot]` `pull_request` workflows; `e2e` still runs on `push` to `main` after merge), and docs-only changes.
- **Rate-limit / session guard**: workflow-level `concurrency: { group: futu-opend-e2e, cancel-in-progress: false }` and `strategy: { max-parallel: 1, fail-fast: true }` execute `ubuntu` and `centos` sequentially so concurrent logins never kick sessions or trigger Futu's 30-minute rate limit.

## Module reference

| File                                 | Role                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `script/e2e.test.mjs`                | The `node:test` suite + `before/after` orchestration. Holds `waitForReady`, `wsHandshake`, `tcpProbe`, OpenAPI + Python SDK checks, and interactive/SMS telnet handlers.                                                                                                                                                                                                        |
| `script/lib/futu-client.mjs`         | Zero-dependency ESM Futu OpenAPI TCP client (`InitConnect` RSA PKCS#1 v1.5 + `GetGlobalState` / `Trd_GetAccList` AES-128-CBC over JSON framing).                                                                                                                                                                                                                                |
| `script/e2e_python_sdk.py`           | Official Futu Python SDK (`futu-api`) RSA + paper-trade probe (`OpenQuoteContext` + `OpenSecTradeContext`).                                                                                                                                                                                                                                                                     |
| `script/requirements-e2e.txt`        | Python dependency manifest (`futu-api`) for CI and local SDK testing.                                                                                                                                                                                                                                                                                                           |
| `script/start.sh`                    | Runs inside the container. Sed-substitutes the XML config; if `FUTU_OPEND_WEBSOCKET_PORT` is set, also uncomments `<websocket_port>` / `<websocket_ip>` to enable the WS listener.                                                                                                                                                                                              |
| `script/lib/docker.mjs`              | `composeUp`/`composeDown`, `inspectHealth`/`inspectExitCode`, `getLogs`, `pgrepFutuOpend`, `tailLogs(container, onLine)`, `sendTelnetCommand(line)`, and `driveInteractiveTelnetLogin(...)`.                                                                                                                                                                                    |
| `script/lib/_pending/futu-probe.mjs` | **Not active.** Stub for the future Node `futu-api` SDK round-trip experiment — references the `futu-api` npm package, which is intentionally not in `package.json`. See [Future work](#future-work).                                                                                                                                                                           |
| `docker-compose.yaml`                | Single compose file. `network_mode: host` + `build.network: host` baked in; `build.target: final-${BASE_IMG:-ubuntu}-target`; container env via `${VAR}` interpolation from `--env-file`.                                                                                                                                                                                       |
| `package.json` (`test:e2e` script)   | `node --test --test-timeout=600000 script/e2e.test.mjs`                                                                                                                                                                                                                                                                                                                         |
| `script/e2e.k8s.test.mjs`            | Sibling harness for the [`k8s/`](../k8s/README.md) reference deployment. Two backends via `K8S_E2E_BACKEND`: `kind` (manifest-only — durable log signals, no live login) and `existing` (full e2e against the user's current `kubectl` context). The docker-compose harness is the canonical "FutuOpenD really logs in" test; the k8s harness is the manifest-equivalence test. |
| `script/lib/k8s.mjs`                 | `kind`/`kubectl`/port-forward helpers used by the k8s harness — `createKindCluster`, `kindLoadImage`, `tailKubectlLogs`, `startPortForward`, etc.                                                                                                                                                                                                                               |

### Module format

Active e2e files use ESM (`.mjs`) so they can `import` directly. The pre-existing unit test (`script/check_version.test.js`) is CJS; the boundary is intentional. New test code should follow ESM and use `.mjs`. Don't add `"type": "module"` to `package.json` until the unit test migrates.

### Tunable timeouts

`script/e2e.test.mjs` declares all timeouts in a single `TIMEOUTS` object near the top (`ready`, `tcpProbe`, `wsHandshake`, `smsDrop`). Adjust there if a slow connection or large image pull blows the budget.

### Debug logging

Set `E2E_DEBUG=1` in the environment to surface best-effort cleanup failures (`composeDown`, `unlink`) that are otherwise swallowed:

```bash
E2E_DEBUG=1 npm run test:e2e
```

## Known issues & gotchas

### Bridge network can fail apt-get during build

Docker Compose's default bridge network has flaky connectivity to `archive.ubuntu.com` on some local setups (timeouts/silent failures during `apt-get update`). The compose file works around this by setting `build.network: host` so apt uses the host's stack. CI publish builds (GitHub Actions) work without it; this is purely for local builds.

If you remove `build.network: host` and apt times out, restore it. The runtime image (`final-ubuntu`) is still based on `ubuntu:18.04` for FutuOpenD-binary compatibility, but the build stage is now `ubuntu:22.04` — bionic apt issues no longer apply because nothing apt-installs in the bionic runtime stage.

### Compose healthcheck is misconfigured

`docker-compose.yaml`'s healthcheck runs `bash -c '</dev/tcp/127.0.0.1/11111'` _inside_ the container — but OpenD binds the API to its hostname interface (per `<ip>` in the XML), not loopback. So the healthcheck stays in `starting` forever even when everything is up.

The test ignores it. Tests 1 and 6 only assert "not unhealthy" rather than `=healthy`. Long-term fix: change the healthcheck to use the bound interface (or pgrep + a short tcp check on the published interface) in `docker-compose.yaml`.

### Futu rate-limits rapid login retries

Multiple compose-ups in quick succession (or within a few minutes) trigger Futu's rate limiter, which returns `>>>登录失败,网络异常，请稍后再试` regardless of whether your credentials are correct. Wait 30+ minutes between aggressive debugging cycles. Account lockout threshold is roughly 10 wrong-password attempts; rate-limit messages don't appear to count against it but err on the side of caution.

### futu-api npm SDK Init times out (parked)

The active suite asserts the WS upgrade returns HTTP 101 — that's enough to prove the WebSocket layer is up. A full protobuf round-trip via the `futu-api` SDK was prototyped at `script/lib/_pending/futu-probe.mjs` but doesn't complete on Node 24 against this OpenD build: the WS handshake succeeds, but the SDK's protobuf-framed `Init` request gets no response and the client retries in a loop. Suspects in rough order: SDK frame format vs. OpenD expectations, `bytebuffer` interaction with Node's built-in `WebSocket`, or the SDK's published ESM packaging on Node 24's `--experimental-detect-module`.

`futu-api` is intentionally **not** in `package.json` — adding it back is the first step of any future debugging. To re-activate the experiment:

1. `npm install --save-dev futu-api`
2. Move `script/lib/_pending/futu-probe.mjs` back to `script/lib/futu-probe.mjs`
3. Either pin a known-good SDK + Node combination, or hand-roll the protobuf framing using `Common.proto` (44-byte header) and the `.proto` files shipped in `node_modules/futu-api/proto/`.

### Credentials can leak via debug commands

`docker compose config` and `docker exec <container> env` both print container env in plaintext, including `FUTU_ACCOUNT_PWD` if it's set, and `FUTU_ACCOUNT_PWD_MD5` regardless. **Avoid both** when sharing your screen, pasting into a chat, or running in an agent session whose transcript persists. Prefer `FUTU_ACCOUNT_PWD_MD5` so plaintext never enters the surface area in the first place. If credentials surface unintentionally, rotate the Futu password and update the 1Password item.

## Operational notes

- The E2E suite runs both **locally** (`npm run test:e2e`) and in **GitHub Actions** (`.github/workflows/e2e.yml`) using the dedicated paper-trade account secrets.
- Each successful run consumes one Futu login session; CI runs `ubuntu` and `centos` sequentially (`max-parallel: 1`) under a single `futu-opend-e2e` concurrency group to avoid concurrent session kicks.
- Cleanup runs in `after` and on `SIGINT`/`SIGTERM` (`script/e2e.test.mjs`); `Ctrl+C` mid-run won't leave a stray container or temp files. Pre-populated `.env.e2e` files are preserved (only generated ones get unlinked — see `ctx.envFileWasPreExisting`).

## Future work

- [ ] Re-activate the Node `futu-api` npm SDK round-trip test (`script/lib/_pending/futu-probe.mjs` → frame-format debugging or hand-rolled protobuf).
- [ ] Bump the runtime stage off Ubuntu 18.04. The build stage is already on jammy (commit `b6ac476`), but the final image stays bionic for FutuOpenD-binary compatibility. Test that the binary still runs on a newer libc base (jammy / debian:12).
- [ ] Fix the in-container healthcheck so tests 1 and 9 can assert `=healthy` instead of `≠unhealthy`.
- [x] GitHub Actions CI E2E integration using repository secrets (`FUTU_ACCOUNT_ID`, `FUTU_ACCOUNT_PWD_MD5`) and paper-trade verification (`.github/workflows/e2e.yml`).
