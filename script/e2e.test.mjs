// End-to-end test for the FutuOpenD docker image.
//
// Reads real credentials from FUTU_ACCOUNT_ID plus FUTU_ACCOUNT_PWD_MD5
// (preferred) or the deprecated FUTU_ACCOUNT_PWD env vars, builds and starts
// the container with the gitignored ./futu.pem, handles the first-run 2FA
// prompt interactively, and exercises the OpenAPI surface with a live
// GetGlobalState call.
//
// Local-only by design. CI keeps its existing exit-code gate.
//
// Prerequisites:
//   - FUTU_ACCOUNT_ID and either FUTU_ACCOUNT_PWD_MD5 (preferred) or the
//     deprecated FUTU_ACCOUNT_PWD env vars set
//     (e.g. via `export FUTU_ACCOUNT_ID=$(op read "op://<vault>/<item>/username")`)
//   - ./futu.pem exists
//   - docker daemon running
//
// Run: npm run test:e2e

import { describe, before, after, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { promisify } from 'node:util'
import net from 'node:net'

import {
  ACCOUNT_PROMPT_RE,
  CONTAINER_NAME,
  composeUp,
  composeDown,
  dockerAvailable,
  driveInteractiveTelnetLogin,
  getLogs,
  inspectExitCode,
  inspectHealth,
  pgrepFutuOpend,
  sendTelnetCommand,
  tailLogs
} from './lib/docker.mjs'
import {
  probeOpenApi,
  RET_TYPE_SUCCEED,
  TRD_ENV
} from './lib/futu-client.mjs'

const execFileP = promisify(execFile)

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_DIR = resolve(HERE, '..')
const ENV_FILE = resolve(PROJECT_DIR, '.env.e2e')
const PEM_FILE = process.env.LOCAL_RSA_FILE_PATH
  ? resolve(process.env.LOCAL_RSA_FILE_PATH)
  : resolve(PROJECT_DIR, 'futu.pem')
const COMPOSE_FILE = resolve(PROJECT_DIR, 'docker-compose.yaml')
const OPEND_VERSION_FILE = resolve(PROJECT_DIR, 'opend_version.json')

const WS_PORT = 33333
const API_PORT = 11111
const TELNET_PORT = 22222
const SMS_DROP_FILE = '/tmp/futu-sms-code'
const BASE_IMG = (process.env.BASE_IMG || 'ubuntu').trim().toLowerCase()
if (!['ubuntu', 'centos'].includes(BASE_IMG)) {
  throw new Error(`Invalid BASE_IMG "${BASE_IMG}" (expected "ubuntu" or "centos")`)
}

const TIMEOUTS = {
  // overall budget for waitForReady (compose up → WS listener log marker)
  ready: 300_000,
  // single-poll TCP probe attempt
  tcpProbe: 1_500,
  // host-side WS upgrade handshake
  wsHandshake: 5_000,
  // SMS file-drop wait when stdin is not a TTY
  smsDrop: 5 * 60 * 1000,
  // top-level test:e2e budget — see test:e2e script in package.json
  // (mirrored here for documentation, not enforced from this file)
  testRun: 10 * 60 * 1000
}

// Patterns FutuOpenD emits when it needs the SMS verification code or CAPTCHA.
// Match conservatively — a false positive here would block the test.
const TWO_FA_RE = /(input_phone_verify_code|verify code|短信验证码|手机验证码)/i
const CAPTCHA_RE = /(input_pic_verify_code|PicVerifyCode|图形验证码|图片验证码)/i

// Set E2E_DEBUG=1 to log best-effort cleanup failures that are normally swallowed.
const debugLog = process.env.E2E_DEBUG
  ? (msg) => output.write(`[e2e:debug] ${msg}\n`)
  : () => {}

function preflight ({ skipEnvCredCheck = false } = {}) {
  if (!dockerAvailable()) {
    throw new Error('docker is not installed or not on PATH')
  }
  if (!existsSync(PEM_FILE)) {
    throw new Error(
      `Missing RSA key at ${PEM_FILE}. Generate with:\n` +
      '  openssl genrsa -out futu.pem 1024'
    )
  }
  if (!existsSync(COMPOSE_FILE)) {
    throw new Error(
      `Missing ${COMPOSE_FILE}. Re-run from a clean checkout — this file is committed.`
    )
  }
  if (!existsSync(OPEND_VERSION_FILE)) {
    throw new Error(
      `Missing ${OPEND_VERSION_FILE}. Re-run from a clean checkout — this file is committed.`
    )
  }
  if (!skipEnvCredCheck) assertEnvCredentials()
}

function parseBoolFlag (raw, name) {
  const norm = (raw ?? '').trim().toLowerCase()
  if (['', '0', 'false', 'no', 'off'].includes(norm)) return false
  if (['1', 'true', 'yes', 'on'].includes(norm)) return true
  throw new Error(`Invalid ${name} value "${raw}" (expected 1/true/yes/on or 0/false/no/off)`)
}

const NON_INTERACTIVE_CI =
  parseBoolFlag(process.env.E2E_FAIL_ON_2FA, 'E2E_FAIL_ON_2FA') ||
  parseBoolFlag(process.env.CI, 'CI')

function scrubSecrets (text) {
  if (!text) return text
  let out = text
  const candidates = new Set([
    ...ctx.secretValues,
    process.env.FUTU_ACCOUNT_ID,
    process.env.FUTU_ACCOUNT_PWD_MD5,
    process.env.FUTU_ACCOUNT_PWD
  ])
  for (const val of candidates) {
    const trimmed = val?.trim()
    if (trimmed) out = out.replaceAll(trimmed, '***')
  }
  return out
}

function parseEnvFile (text) {
  const map = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
    if (!m) continue
    let value = m[2]
    const quoted = value.match(/^(['"])(.*)\1$/)
    if (quoted) value = quoted[2]
    map[m[1]] = value
  }
  return map
}

function assertEnvCredentials () {
  const loginByRemember = parseBoolFlag(
    process.env.FUTU_OPEND_LOGIN_BY_REMEMBER,
    'FUTU_OPEND_LOGIN_BY_REMEMBER'
  )
  if (!process.env.FUTU_ACCOUNT_ID) {
    throw new Error(
      'Missing env var: FUTU_ACCOUNT_ID. ' +
      'Set it in the shell that runs the test, e.g.:\n' +
      '  export FUTU_ACCOUNT_ID=$(op read "op://<vault>/<item>/username")'
    )
  }
  if (!loginByRemember && !process.env.FUTU_ACCOUNT_PWD_MD5 && !process.env.FUTU_ACCOUNT_PWD) {
    throw new Error(
      'Missing password env var. Set FUTU_ACCOUNT_PWD_MD5 (preferred) or ' +
      'the deprecated FUTU_ACCOUNT_PWD, or enable FUTU_OPEND_LOGIN_BY_REMEMBER=1, e.g.:\n' +
      '  export FUTU_ACCOUNT_PWD_MD5=$(op read "op://<vault>/<item>/password" | tr -d "\\n" | md5sum | awk \'{print $1}\')\n' +
      'Or pre-populate .env.e2e (see docs/E2E.md).'
    )
  }
  const checkNewline = ['FUTU_ACCOUNT_ID', 'FUTU_ACCOUNT_PWD_MD5', 'FUTU_ACCOUNT_PWD']
  const malformed = checkNewline
    .filter((name) => process.env[name] && /[\r\n]/.test(process.env[name]))
  if (malformed.length > 0) {
    throw new Error(
      `${malformed.join(', ')} contain newline(s). ` +
      'compose env-file is line-oriented; the embedded newline would silently ' +
      'malform .env.e2e and OpenD would fail login with a confusing error.'
    )
  }
}

function readEnvCredentials () {
  return {
    accountId: process.env.FUTU_ACCOUNT_ID,
    accountPwdMd5: process.env.FUTU_ACCOUNT_PWD_MD5,
    accountPwd: process.env.FUTU_ACCOUNT_PWD,
    loginByRemember: parseBoolFlag(
      process.env.FUTU_OPEND_LOGIN_BY_REMEMBER,
      'FUTU_OPEND_LOGIN_BY_REMEMBER'
    )
  }
}

function readStableOpendVersion () {
  const raw = JSON.parse(readFileSync(OPEND_VERSION_FILE, 'utf8'))
  if (!raw.stableVersion) {
    throw new Error(`opend_version.json missing "stableVersion" key (read from ${OPEND_VERSION_FILE})`)
  }
  return raw.stableVersion
}

function writeEnvFile ({ accountId, accountPwdMd5, accountPwd, loginByRemember }) {
  // Quote values to survive special chars (compose env-file is naive).
  // FUTU_OPEND_WEBSOCKET_PORT/_IP are read by start.sh inside the container
  // to enable the WebSocket listener (see script/start.sh).
  // FUTU_OPEND_VER is read by docker-compose.yaml's build.args so the
  // image is built against the version in opend_version.json.
  // FUTU_OPEND_IP=0.0.0.0 — the compose file runs network_mode: host and
  // start.sh's default `cat /etc/hostname` resolves to the host's hostname
  // (not routable inside the container's view of the host stack).
  const lines = [`FUTU_ACCOUNT_ID=${accountId}`]
  // Prefer login_by_remember when enabled; otherwise prefer MD5 so start.sh
  // consumes it directly without re-hashing or emitting a deprecation warning.
  if (loginByRemember) {
    lines.push('FUTU_OPEND_LOGIN_BY_REMEMBER=1')
  } else if (accountPwdMd5) {
    lines.push(`FUTU_ACCOUNT_PWD_MD5=${accountPwdMd5}`)
  } else {
    lines.push(`FUTU_ACCOUNT_PWD=${accountPwd}`)
  }
  lines.push(
    `BASE_IMG=${BASE_IMG}`,
    `LOCAL_RSA_FILE_PATH=${PEM_FILE}`,
    'FUTU_OPEND_IP=0.0.0.0',
    `FUTU_OPEND_WEBSOCKET_PORT=${WS_PORT}`,
    'FUTU_OPEND_WEBSOCKET_IP=0.0.0.0',
    `FUTU_OPEND_SIMULATE_TRADE=${process.env.FUTU_OPEND_SIMULATE_TRADE || 'enable'}`,
    `FUTU_OPEND_VER=${readStableOpendVersion()}`
  )
  if (process.env.FUTU_OPEND_LOGIN_REGION) {
    lines.push(`FUTU_OPEND_LOGIN_REGION=${process.env.FUTU_OPEND_LOGIN_REGION}`)
  }
  writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 })
}

async function readSmsCodeFromDrop () {
  // Stdin isn't usable when the test is launched from a non-interactive
  // shell (e.g. spawned by an agent), so we use a one-shot file drop:
  // the operator writes the code to /tmp/futu-sms-code and we consume it.
  const deadline = Date.now() + TIMEOUTS.smsDrop
  output.write(
    '\n' +
    '╔══════════════════════════════════════════════════════════════════════╗\n' +
    '║  FutuOpenD is asking for an SMS verification code.                   ║\n' +
    '║  Check your phone, then write the code (digits only) to:             ║\n' +
    `║    ${SMS_DROP_FILE.padEnd(64)}    ║\n` +
    '║  Example: echo 123456 > /tmp/futu-sms-code                           ║\n' +
    '╚══════════════════════════════════════════════════════════════════════╝\n'
  )
  while (Date.now() < deadline) {
    if (existsSync(SMS_DROP_FILE)) {
      const code = readFileSync(SMS_DROP_FILE, 'utf8').trim()
      try { unlinkSync(SMS_DROP_FILE) } catch (err) { debugLog(`unlink ${SMS_DROP_FILE} failed: ${err.message}`) }
      if (!/^\d{4,8}$/.test(code)) {
        throw new Error(`Invalid SMS code format in ${SMS_DROP_FILE}: "${code}"`)
      }
      return code
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`No SMS code dropped at ${SMS_DROP_FILE} within ${TIMEOUTS.smsDrop}ms`)
}

async function promptAndSendSmsCode () {
  let code
  if (input.isTTY) {
    const rl = createInterface({ input, output })
    try {
      code = (await rl.question('Enter SMS code: ')).trim()
    } finally {
      rl.close()
    }
    if (!/^\d{4,8}$/.test(code)) {
      throw new Error(`Invalid SMS code format: "${code}"`)
    }
  } else {
    code = await readSmsCodeFromDrop()
  }
  // Use the telnet control port — the documented automation entrypoint
  // (README "Method 2: telnet"). `docker attach` silently drops input.
  const reply = await sendTelnetCommand(`input_phone_verify_code -code=${code}`)
  output.write(`[e2e] SMS code sent via telnet (got ${reply.length} bytes back)\n`)
}

function tcpProbe (port, host = '127.0.0.1', timeoutMs = TIMEOUTS.tcpProbe) {
  return new Promise((resolveOk) => {
    const sock = net.connect(port, host)
    const timer = setTimeout(() => { sock.destroy(); resolveOk(false) }, timeoutMs)
    sock.once('connect', () => { clearTimeout(timer); sock.end(); resolveOk(true) })
    sock.once('error', () => { clearTimeout(timer); resolveOk(false) })
  })
}

// OpenD log markers that indicate post-login state.
// Only printed once login completes successfully — the WS listener is
// announced *after* the credential check passes.
const READY_MARKER_RE = /(?:>>>\s*WebSocket监听地址|WebSocket Listening Address)/i
const LOGIN_FAIL_RE = /(?:>>>\s*登录失败|登录失败|Login failed)/i

async function waitForPort (port, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await tcpProbe(port)) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

// Single loop that drives the container to a "ready to serve OpenAPI" state.
// Watches OpenD's log stream for:
//   - interactive account/password prompts (FutuOpenD 10.10+/10.12+, one-shot via telnet)
//   - 2FA / CAPTCHA prompts (fail fast in CI; telnet SMS locally)
//   - the WS-listener-up marker (post-login signal)
//   - login-failure markers (fail fast)
// Ready when the log marker AND a TCP probe to both ports succeed —
// the marker proves login completed; the probes catch broken port mappings.
// (TCP alone isn't enough: docker-proxy answers SYN before the inner service
// binds, so a connect() can succeed against an unready container.)
async function waitForReady (timeoutMs) {
  const deadline = Date.now() + timeoutMs

  let interactiveLoginStarted = false
  let interactiveLoginError = null
  let interactiveLoginP = null
  let twoFaSent = false
  let twoFaPending = false
  let smsHandlerP = null
  let twoFaError = null
  let readyMarkerSeen = false
  let loginFailLine = null

  function triggerInteractiveLoginOnce () {
    if (interactiveLoginStarted || interactiveLoginError) return
    interactiveLoginStarted = true
    output.write('[e2e] interactive login prompt detected; submitting credentials via telnet…\n')
    interactiveLoginP = (async () => {
      const telnetReady = await waitForPort(TELNET_PORT, 5_000)
      if (!telnetReady) {
        throw new Error(`Telnet control port ${TELNET_PORT} not reachable for interactive login`)
      }
      await driveInteractiveTelnetLogin({
        accountId: ctx.interactiveCreds.accountId,
        password: ctx.interactiveCreds.password,
        remember: ctx.loginByRemember,
        host: '127.0.0.1',
        port: TELNET_PORT
      })
      output.write('[e2e] interactive credentials submitted via telnet\n')
    })().catch((err) => {
      interactiveLoginError = err
      output.write(`[e2e] interactive login failed: ${scrubSecrets(err.message)}\n`)
    })
  }

  const stopTail = tailLogs(
    CONTAINER_NAME,
    (line) => {
      if (READY_MARKER_RE.test(line)) readyMarkerSeen = true
      if (LOGIN_FAIL_RE.test(line)) loginFailLine = line
      if (!interactiveLoginStarted && ACCOUNT_PROMPT_RE.test(line)) {
        triggerInteractiveLoginOnce()
      }
      if (!twoFaError && CAPTCHA_RE.test(line)) {
        if (NON_INTERACTIVE_CI) {
          twoFaError = new Error(
            `OpenD requested picture CAPTCHA in non-interactive CI mode: ${scrubSecrets(line.trim())}`
          )
        } else {
          output.write(`[e2e] picture CAPTCHA requested: ${scrubSecrets(line.trim())}\n`)
        }
      }
      if (!twoFaPending && !twoFaSent && !twoFaError && TWO_FA_RE.test(line)) {
        if (NON_INTERACTIVE_CI) {
          twoFaError = new Error(
            `OpenD requested SMS 2FA in non-interactive CI mode: ${scrubSecrets(line.trim())}`
          )
          return
        }
        twoFaPending = true
        smsHandlerP = promptAndSendSmsCode()
          .then(() => { twoFaSent = true })
          .catch((err) => {
            twoFaError = err
            output.write(`[e2e] SMS handler failed: ${err.message}\n`)
          })
          .finally(() => {
            twoFaPending = false
            smsHandlerP = null
          })
      }
    },
    (err, line) => debugLog(`tailLogs listener threw on "${line.slice(0, 60)}…": ${err.message}`)
  )

  try {
    while (Date.now() < deadline) {
      const exit = await inspectExitCode(CONTAINER_NAME)
      if (exit !== null && exit !== 0) {
        const logs = await getLogs().catch(() => '')
        throw new Error(
          `container exited with code ${exit}.\n--- last logs ---\n${scrubSecrets(logs.slice(-2000))}`
        )
      }

      if (loginFailLine) {
        const logs = await getLogs().catch(() => '')
        throw new Error(
          `OpenD login failed: ${scrubSecrets(loginFailLine.trim())}\n--- last logs ---\n${scrubSecrets(logs.slice(-1500))}`
        )
      }

      if (interactiveLoginError) {
        const logs = await getLogs().catch(() => '')
        throw new Error(
          `${scrubSecrets(interactiveLoginError.message)}\n--- last logs ---\n${scrubSecrets(logs.slice(-2000))}`
        )
      }

      if (twoFaError) {
        const logs = await getLogs().catch(() => '')
        throw new Error(
          `${twoFaError.message}\n--- last logs ---\n${scrubSecrets(logs.slice(-2000))}`
        )
      }

      // Fallback in case FutuOpenD emits the interactive prompt without a trailing newline.
      if (!interactiveLoginStarted && !readyMarkerSeen) {
        const logs = await getLogs().catch(() => '')
        if (ACCOUNT_PROMPT_RE.test(logs.replace(/\r/g, ''))) {
          triggerInteractiveLoginOnce()
        }
      }

      const health = await inspectHealth(CONTAINER_NAME)
      if (health === 'missing') {
        throw new Error(`container ${CONTAINER_NAME} disappeared`)
      }

      const apiUp = await tcpProbe(API_PORT)
      const wsUp = apiUp && (await tcpProbe(WS_PORT))

      if (readyMarkerSeen && apiUp && wsUp) {
        if (interactiveLoginP) await interactiveLoginP
        if (interactiveLoginError) throw interactiveLoginError
        if (smsHandlerP) await smsHandlerP
        if (twoFaError) throw twoFaError
        return { health, twoFaSent }
      }

      if (!twoFaPending) {
        output.write(`[e2e]   health=${health} api=${apiUp} ws=${wsUp} ws-marker=${readyMarkerSeen}\n`)
      }
      await new Promise((r) => setTimeout(r, 2000))
    }
    const logs = await getLogs().catch(() => '')
    throw new Error(
      `container did not become ready within ${timeoutMs}ms\n--- last logs ---\n${scrubSecrets(logs.slice(-2000))}`
    )
  } finally {
    stopTail()
  }
}

// HTTP/WS upgrade handshake — proves the WS protocol layer is up without
// pulling in the npm SDK's quirky protobuf Init dance (which currently
// times out against this image; tracked for follow-up).
function wsHandshake (host, port, { timeoutMs = TIMEOUTS.wsHandshake } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host)
    let buf = ''
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error(`WS handshake timeout after ${timeoutMs}ms`))
    }, timeoutMs)
    sock.once('connect', () => {
      sock.write([
        'GET / HTTP/1.1',
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        '',
        ''
      ].join('\r\n'))
    })
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (buf.includes('\r\n\r\n')) {
        clearTimeout(timer)
        sock.destroy()
        resolve(buf)
      }
    })
    sock.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

const ctx = {
  finalHealth: 'unknown',
  twoFaSent: false,
  envFileWasPreExisting: false,
  loginByRemember: false,
  secretValues: [],
  interactiveCreds: { accountId: '', password: '' },
  openApi: null
}

// Build (or reuse) the .env.e2e the compose files reference.
function prepareInputs () {
  const useExistingEnvFile = existsSync(ENV_FILE)
  ctx.envFileWasPreExisting = useExistingEnvFile
  preflight({ skipEnvCredCheck: useExistingEnvFile })

  if (useExistingEnvFile) {
    const map = parseEnvFile(readFileSync(ENV_FILE, 'utf8'))
    ctx.interactiveCreds = {
      accountId: map.FUTU_ACCOUNT_ID ?? process.env.FUTU_ACCOUNT_ID ?? '',
      password: map.FUTU_ACCOUNT_PWD ?? process.env.FUTU_ACCOUNT_PWD ?? ''
    }
    ctx.secretValues = [
      map.FUTU_ACCOUNT_ID,
      map.FUTU_ACCOUNT_PWD_MD5,
      map.FUTU_ACCOUNT_PWD,
      ctx.interactiveCreds.accountId,
      ctx.interactiveCreds.password
    ].filter(Boolean)
    ctx.loginByRemember = parseBoolFlag(
      map.FUTU_OPEND_LOGIN_BY_REMEMBER ?? process.env.FUTU_OPEND_LOGIN_BY_REMEMBER,
      'FUTU_OPEND_LOGIN_BY_REMEMBER'
    )
    output.write(
      `[e2e] using pre-populated ${ENV_FILE} (skipping env-var read, loginByRemember=${ctx.loginByRemember})\n`
    )
  } else {
    const creds = readEnvCredentials()
    ctx.interactiveCreds = {
      accountId: creds.accountId ?? '',
      password: creds.accountPwd ?? ''
    }
    ctx.secretValues = [creds.accountId, creds.accountPwdMd5, creds.accountPwd].filter(Boolean)
    ctx.loginByRemember = creds.loginByRemember
    const authSource = creds.loginByRemember
      ? 'FUTU_OPEND_LOGIN_BY_REMEMBER'
      : (creds.accountPwdMd5 ? 'FUTU_ACCOUNT_PWD_MD5' : 'FUTU_ACCOUNT_PWD')
    output.write(
      `[e2e] credentials from env: id length=${creds.accountId.length}, ` +
      `auth source=${authSource}, baseImg=${BASE_IMG}\n`
    )
    writeEnvFile(creds)
  }
}

// Bring the container up and block until OpenD has logged the post-login
// WS-listener marker. Throws on container-exit / login-failure / timeout.
async function setupContainer () {
  output.write(`[e2e] docker compose up -d --build (BASE_IMG=${BASE_IMG})…\n`)
  await composeUp({
    composeFile: COMPOSE_FILE,
    envFile: ENV_FILE,
    projectDir: PROJECT_DIR
  })

  output.write('[e2e] waiting for OpenD to become ready…\n')
  const ready = await waitForReady(TIMEOUTS.ready)
  ctx.finalHealth = ready.health
  ctx.twoFaSent = ready.twoFaSent
  output.write(`[e2e] ready (health=${ctx.finalHealth}, 2FA handled=${ctx.twoFaSent})\n`)
}

async function fullCleanup () {
  try {
    await composeDown({
      composeFile: COMPOSE_FILE,
      envFile: ENV_FILE,
      projectDir: PROJECT_DIR,
      removeVolumes: !ctx.loginByRemember
    })
  } catch (err) {
    debugLog(`composeDown failed: ${err.message}`)
  }
  // Only remove the env file if we generated it. Don't blow away a
  // pre-populated one the user pasted credentials into.
  if (!ctx.envFileWasPreExisting) {
    try { unlinkSync(ENV_FILE) } catch (err) { debugLog(`unlink ${ENV_FILE} failed: ${err.message}`) }
  }
}

// Best-effort cleanup if the user Ctrl+Cs mid-run.
let signalCleanupArmed = false
function armSignalCleanup () {
  if (signalCleanupArmed) return
  signalCleanupArmed = true
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      fullCleanup().finally(() => process.exit(130))
    })
  }
}

describe('FutuOpenD container e2e', () => {
  before(async () => {
    armSignalCleanup()
    prepareInputs()
    await setupContainer()
  })

  after(async () => {
    await fullCleanup()
  })

  it('container is up and not in a failed state', () => {
    // Compose's in-container healthcheck (TCP to 127.0.0.1:11111) doesn't
    // match how OpenD binds. Accept anything except 'unhealthy'/'missing'.
    assert.notEqual(ctx.finalHealth, 'unhealthy')
    assert.notEqual(ctx.finalHealth, 'missing')
  })

  it('FutuOpenD process is running inside the container', async () => {
    assert.equal(await pgrepFutuOpend(), true)
  })

  it('TCP API port is reachable from the host', async () => {
    // NOTE: a successful connect here proves only that docker has the port
    // mapping wired up — docker-proxy answers SYN even before the inner
    // service binds. The authoritative "OpenD is really listening" signal
    // comes from waitForReady's >>>WebSocket监听地址 log marker, gated in
    // before(). This test catches the simpler regression: someone removing
    // the 11111 port mapping or breaking the compose merge.
    await new Promise((resolveOk, reject) => {
      const sock = net.connect(API_PORT, '127.0.0.1')
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error(`TCP connect to 127.0.0.1:${API_PORT} timed out`))
      }, 5000)
      sock.once('connect', () => {
        clearTimeout(timer)
        sock.end()
        resolveOk()
      })
      sock.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
  })

  it('logs do not contain a login-failure marker and confirm RSA is enabled', async () => {
    const logs = await getLogs()
    const failurePatterns = [
      /login\s*fail/i,
      /password\s*error/i,
      /密码错误/,
      /登录失败/,
      /verify\s*code\s*error/i
    ]
    for (const re of failurePatterns) {
      assert.ok(!re.test(logs), `log matched failure pattern ${re}: ${logs.match(re)?.[0]}`)
    }
    assert.match(
      logs,
      /(?:>>>\s*API启用RSA:\s*是|API RSA Enabled:\s*Yes)/i,
      'expected OpenD logs to confirm RSA encryption is enabled'
    )
  })

  it('WebSocket handshake completes with HTTP 101 Switching Protocols', async () => {
    // The HTTP-101 upgrade is sufficient evidence that OpenD's WebSocket
    // layer is up. A protobuf round-trip via the futu-api SDK is the
    // natural follow-up; that experiment lives in script/lib/_pending/
    // and is not active. See docs/E2E.md "Future work".
    const response = await wsHandshake('127.0.0.1', WS_PORT)
    assert.match(response, /^HTTP\/1\.1 101 /, `expected 101 Switching Protocols, got: ${response.split('\r\n')[0]}`)
    assert.match(response, /Upgrade: WebSocket/i)
    assert.match(response, /Sec-WebSocket-Accept:/i)
  })

  it('OpenAPI InitConnect (RSA) and GetGlobalState (AES-CBC) succeed', async () => {
    ctx.openApi = await probeOpenApi({
      host: '127.0.0.1',
      port: API_PORT,
      rsaKeyPath: PEM_FILE
    })

    assert.equal(ctx.openApi.init.retType, RET_TYPE_SUCCEED)
    assert.ok(ctx.openApi.init.s2c.serverVer > 0, `expected positive serverVer, got ${ctx.openApi.init.s2c.serverVer}`)
    assert.ok(ctx.openApi.init.s2c.loginUserID, 'expected non-empty loginUserID')

    assert.equal(ctx.openApi.globalState.retType, RET_TYPE_SUCCEED)
    assert.equal(ctx.openApi.globalState.s2c?.qotLogined, true, 'expected qotLogined=true')
    assert.equal(ctx.openApi.globalState.s2c?.trdLogined, true, 'expected trdLogined=true')
  })

  it('OpenAPI Trd_GetAccList returns simulated (paper-trade) account(s)', () => {
    assert.ok(ctx.openApi, 'probeOpenApi must succeed before checking Trd_GetAccList')
    assert.ok(Array.isArray(ctx.openApi.accList), 'expected accList array')
    assert.ok(
      ctx.openApi.simulateAccounts.length >= 1,
      `expected at least 1 simulated paper-trade account, got ${ctx.openApi.simulateAccounts.length}`
    )
    for (const acc of ctx.openApi.simulateAccounts) {
      assert.equal(acc.trdEnv ?? 0, TRD_ENV.SIMULATE)
      assert.ok(
        acc.accID !== undefined && acc.accID !== null && String(acc.accID) !== '',
        'expected simulated account to have accID'
      )
    }
  })

  it('Futu Python SDK (OpenQuoteContext + OpenSecTradeContext) connects with RSA and queries paper-trade account', async (t) => {
    const pyBin = process.env.E2E_PYTHON_BIN || 'python3'
    const requirePy = parseBoolFlag(
      process.env.E2E_REQUIRE_PYTHON_SDK,
      'E2E_REQUIRE_PYTHON_SDK'
    )

    try {
      await execFileP(pyBin, ['-c', 'import futu'], { timeout: 15_000 })
    } catch (err) {
      if (!requirePy) {
        t.skip(`futu-api Python package not available under ${pyBin}`)
        return
      }
      throw new Error(
        `futu-api Python SDK is required (E2E_REQUIRE_PYTHON_SDK=true) under ${pyBin}: ${err.message}`
      )
    }

    const { stdout } = await execFileP(
      pyBin,
      [
        resolve(HERE, 'e2e_python_sdk.py'),
        '--host', '127.0.0.1',
        '--port', String(API_PORT),
        '--rsa-key', PEM_FILE
      ],
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }
    )

    const summary = JSON.parse(stdout)
    assert.equal(summary.ok, true)
    assert.equal(summary.global_state?.qot_logined, true)
    assert.equal(summary.global_state?.trd_logined, true)
    assert.ok(summary.simulate_account_count >= 1, 'expected >= 1 simulated account via Python SDK')
    assert.equal(summary.accinfo?.ok, true)
    assert.ok(summary.accinfo?.rows >= 1, 'expected >= 1 accinfo row for simulated account')
    assert.equal(summary.positions?.ok, true)
    assert.equal(summary.orders?.ok, true)
  })

  it('container still up after API exercise', async () => {
    const status = await inspectHealth()
    assert.notEqual(status, 'unhealthy')
    assert.notEqual(status, 'missing')
  })
})
