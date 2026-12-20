# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project at a glance

Docker container for **FutuOpenD** — Futu Securities' trading API gateway. Multi-stage build with Ubuntu 18.04 / CentOS 7 runtime images, published to GHCR. For the project knowledge base (file map, conventions, anti-patterns) see [AGENTS.md](AGENTS.md); for the e2e harness deep-dive see [docs/E2E.md](docs/E2E.md).

## Common commands

```bash
# Build locally (Ubuntu runtime — default)
docker build -t futu-opend-docker \
  --build-arg FUTU_OPEND_VER=10.13.7308 \
  --target final-ubuntu-target .

# Build locally (CentOS runtime)
docker build -t futu-opend-docker \
  --build-arg FUTU_OPEND_VER=10.13.7308 \
  --target final-centos-target .

# Run with compose (auto-loads .env — copy from .env.example first — plus ./futu.pem)
cp .env.example .env   # one-time; .env is gitignored, fill in your creds there
docker compose up -d
docker compose logs -f futu-opend
docker compose down            # preserves the futu-opend-data volume
docker compose down -v         # wipes the persisted login session

# Single unit test
node --test script/check_version.test.js
npm run test:unit              # alias for all Node unit tests (script/*.test.js)
python3 -m unittest discover -s script -p 'test_*.py'

# Full e2e suite (real login, ~10 min budget). See docs/E2E.md for prereqs.
npm run test:e2e
BASE_IMG=centos npm run test:e2e
E2E_REQUIRE_PYTHON_SDK=1 npm run test:e2e

# Scrape Futu's download page for new versions
node script/check_version.js

# Manually fetch the FutuOpenD tarball
bash script/download_futu_opend.sh Futu_OpenD_10.13.7308_Ubuntu18.04.tar.gz

# Deliver SMS 2FA via telnet (preferred for automation; `docker attach` is the
# interactive alternative — see README Method 1)
echo "input_phone_verify_code -code=XXXXXX" | telnet localhost 22222

# Deliver SMS 2FA to the e2e harness when running non-TTY (CI / agent)
echo 123456 > /tmp/futu-sms-code

# Dry-run the agent completion-check Stop hook (what agents run before finishing)
echo '{}' | node script/agent_completion_check.js --agent=claude   # or antigravity / codex
AGENT_COMPLETION_CHECK=0 claude                                     # disable the hook for a session
```

## Architecture: read these files in order

1. **`Dockerfile`** — multi-stage. Build stages on `ubuntu:22.04` / `centos:centos7`; runtime stages on `ubuntu:18.04` (bionic, binary compat) / `centos:centos7`. Targets `final-ubuntu-target` (default for compose and the `final` alias) and `final-centos-target`. Each runtime stage creates the non-root `futu` user and pre-creates `/home/futu/.com.futunn.FutuOpenD` so a named volume mount inherits `futu:futu` ownership.
2. **`script/start.sh`** — runtime brain. Strictly validates `FUTU_OPEND_LOGIN_BY_REMEMBER` and 17 optional `FUTU_OPEND_*` CLI/XML flags up front, `sed`-templates `FutuOpenD.xml` (commenting out `<login_pwd_md5>` when unused and keeping `FUTU_OPEND_WEBSOCKET_KEY_MD5` in XML only, never argv), MD5-hashes `FUTU_ACCOUNT_PWD` only when needed (emitting a stderr deprecation warning), conditionally enables WebSocket when `FUTU_OPEND_WEBSOCKET_PORT` is set, and replaces bash via `exec "$FUTU_OPEND_BIN" "${FUTU_OPEND_ARGS[@]}"` so FutuOpenD runs as PID 1 (forwarding container signals and preserving `docker attach` stdin).
3. **`docker-compose.yaml`** — `network_mode: host` (mandatory; bridge silently fails), `build.target: final-${BASE_IMG:-ubuntu}-target`, plus the named volume `futu-opend-data` for login session persistence. Healthcheck is a TCP probe on `127.0.0.1:11111` (see gotcha below).
4. **`script/e2e.test.mjs` + `script/lib/docker.mjs` + `script/lib/futu-client.mjs` + `script/e2e_python_sdk.py`** — `node:test` e2e suite (9 assertions). Covers container/WebSocket readiness, interactive telnet login for FutuOpenD 10.10+/10.12+ (`FUTU_ACCOUNT_PWD` kept in Node memory when `FUTU_ACCOUNT_PWD_MD5` is present), RSA-encrypted OpenAPI `InitConnect` + AES-CBC `GetGlobalState` / `Trd_GetAccList` (`TrdEnv_Simulate`), and official `futu-api` Python SDK verification; uses telnet 2FA locally and fails fast on 2FA/CAPTCHA in CI (`E2E_FAIL_ON_2FA=1` / `CI=true`). Full architecture in [docs/E2E.md](docs/E2E.md).
5. **`.github/workflows/publish.yml` & `.github/workflows/e2e.yml`** — `publish.yml` builds/pushes `BASE_IMG` × `FUTU_OPEND_VER` → GHCR; `e2e.yml` runs Node + Python unit tests on all PRs and sequential `ubuntu` → `centos` live E2E runs using the paper-trade secrets (`FUTU_ACCOUNT_ID`, `FUTU_ACCOUNT_PWD_MD5`, `FUTU_ACCOUNT_PWD`), skipping docs-only changes and fork PRs.

## Critical gotchas

- **Host network is mandatory.** Bridge networking produces `>>>登录失败,网络异常` ~45 s after login attempt with healthy creds. Both `network_mode: host` and `build.network: host` are set in `docker-compose.yaml`; do not flip them without a verified replacement.
- **`futu.pem` must be mode `0644`, not `0600`.** The container runs as the `futu` UID, distinct from the host user that owns the bind-mounted file. `0600` silently disables RSA (`>>>API启用RSA: 否`) and Futu rejects login.
- **Named volume `futu-opend-data`** at `/home/futu/.com.futunn.FutuOpenD` persists the login session (device-whitelist token, captcha PNG). The current Dockerfile pre-creates that path with `futu:futu` ownership so a fresh mount inherits the right uid; pre-PR-65 images didn't, so a volume created against an older image will keep its root-owned mount point and fail with EACCES on first write. Fix with `docker compose down -v` (wipes the volume — costs the cached login session, requires a fresh SMS code on next start). `docker compose pull` does **not** help: this compose file builds locally (no `image:` directive) and the volume's contents are preserved across image bumps.
- **Compose healthcheck stays in `starting` forever.** It runs `</dev/tcp/127.0.0.1/11111`, but FutuOpenD binds the hostname-resolved interface (set by `FUTU_OPEND_IP=0.0.0.0`), not loopback. Tests should assert `state.Health.Status != "unhealthy"`, never `== "healthy"`. The Dockerfile-shipped healthcheck is `pgrep FutuOpenD` — use that as ground truth.
- **2FA / SMS delivery** has three routes: (1) telnet to port `22222` with CRLF — preferred for automation; (2) `docker attach futu-opend` for interactive use; (3) e2e harness file-drop at `/tmp/futu-sms-code` for non-TTY runs.
- **`FUTU_ACCOUNT_PWD` is deprecated; use `FUTU_ACCOUNT_PWD_MD5`.** `start.sh` still accepts plaintext as a legacy fallback (it MD5-hashes at runtime) but emits a stderr `WARNING: FUTU_ACCOUNT_PWD is deprecated…` when only the plaintext is set. `FUTU_ACCOUNT_PWD_MD5` takes priority when both are set.
- **Avoid `docker compose config` and `docker exec <container> env`** — both leak `FUTU_ACCOUNT_PWD` in plaintext (and `FUTU_ACCOUNT_PWD_MD5` if set, though the hash is less catastrophic than the original).
- **`FUTU_OPEND_LOGIN_BY_REMEMBER=1` needs CLI `-login_account` and `RememberAccList.dat`.** FutuOpenD `10.12.7208` ignores XML `<login_account>`/`<login_pwd_md5>` in CLI mode, and older builds ignore `-login_by_remember` if `<login_pwd_md5>` is present. `start.sh` handles both by passing `-login_account=$FUTU_ACCOUNT_ID -login_by_remember=1` and commenting out `<login_pwd_md5>` in `/tmp/FutuOpenD.xml`. Remembered credentials live in `/home/futu/.com.futunn.FutuOpenD/F3CNN/LoginInfo/RememberAccList.dat` (inside `futu-opend-data`); wiping the volume clears them too.
- **`FUTU_OPEND_*` boolean/enum validation & omitted `-console`.** FutuOpenD's `GetParamValueBool` treats non-integer strings like `false` as `true`, so `start.sh` normalizes all boolean env vars (`0`/`1`/`true`/`false`/`yes`/`no`/`on`/`off`) and fails fast on invalid enums or unpaired WebSocket TLS flags. `-console` is intentionally not exposed (`-console=0` daemonizes and exits PID 1 or silences `docker logs`).
- **Futu rate-limits rapid login retries.** Wait 30+ minutes between aggressive debug cycles; rate-limit messages look identical to network errors.
- **Agent completion-check Stop hook** (`.agents/hooks.json`, `.claude/settings.json`, `.codex/hooks.json` → `script/agent_completion_check.js`). On a dirty tree it runs `npm run test:unit`, Python unit tests and `pre-commit run --files <changed>`, and blocks the stop once with the failure tails. pre-commit auto-fixers (prettier, markdownlint `--fix`, shfmt, whitespace) rewrite files and report "failed" — the first block after an edit may just mean "review the reformat". Missing `node_modules` blocks with "run `npm ci`". Codex asks to trust `.codex/hooks.json` on first use and again after every edit to it.

## Pointers

- **Install / day-2 ops runbook (load this first)** → [skills/futu-opend/SKILL.md](skills/futu-opend/SKILL.md). Use it whenever the user asks to install, set up, deploy, restart, re-login, send an SMS code to, bump the version of, or troubleshoot FutuOpenD on compose / `docker run` / k8s.
- Project knowledge base (file map, conventions, anti-patterns, version/port reference) → [AGENTS.md](AGENTS.md)
- E2E harness deep-dive (architecture, prerequisites, 2FA handling, troubleshooting) → [docs/E2E.md](docs/E2E.md)
- User-facing usage (image tags, prerequisites, login flow) → [README.md](README.md)
