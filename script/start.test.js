const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const START_SH = path.resolve(__dirname, 'start.sh')
const XML_TEMPLATE = path.resolve(__dirname, '../FutuOpenD.xml')

function runStart (envOverrides, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-sh-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const xmlPath = path.join(dir, 'FutuOpenD.xml')
  const argvFile = path.join(dir, 'argv.txt')
  const mockBin = path.join(dir, 'mock-opend.sh')
  fs.writeFileSync(
    mockBin,
    '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$MOCK_ARGV_FILE"\n',
    { mode: 0o755 }
  )

  const env = {
    PATH: process.env.PATH,
    FUTU_OPEND_XML_SRC: XML_TEMPLATE,
    FUTU_OPEND_XML_PATH: xmlPath,
    FUTU_OPEND_BIN: mockBin,
    MOCK_ARGV_FILE: argvFile,
    FUTU_OPEND_IP: '127.0.0.1',
    FUTU_OPEND_PORT: '11111',
    FUTU_OPEND_TELNET_PORT: '22222',
    ...envOverrides
  }

  const res = spawnSync('bash', [START_SH], { env, encoding: 'utf8' })
  const invoked = fs.existsSync(argvFile)
  const argv = invoked
    ? fs.readFileSync(argvFile, 'utf8').replace(/\n$/, '').split('\n')
    : []
  const xml = fs.existsSync(xmlPath) ? fs.readFileSync(xmlPath, 'utf8') : ''

  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    argv,
    xml,
    xmlPath,
    invoked
  }
}

describe('start.sh — password and RSA defaults', () => {
  it('writes FUTU_ACCOUNT_PWD_MD5 to XML with only -cfg_file in argv by default', (t) => {
    const md5 = 'e10adc3949ba59abbe56e057f20f883e'
    const res = runStart({ FUTU_ACCOUNT_ID: '10001', FUTU_ACCOUNT_PWD_MD5: md5 }, t)

    assert.equal(res.status, 0)
    assert.equal(res.invoked, true)
    assert.deepEqual(res.argv, [`-cfg_file=${res.xmlPath}`])
    assert.equal(res.stderr, '')
    assert.match(res.stdout, /FUTU_OPEND_LOGIN_BY_REMEMBER: 0/)
    assert.match(res.xml, /<login_account>10001<\/login_account>/)
    assert.match(res.xml, new RegExp(`<login_pwd_md5>${md5}</login_pwd_md5>`))
    assert.match(res.xml, /<rsa_private_key>\/\.futu\/futu\.pem<\/rsa_private_key>/)
  })

  it('hashes legacy plaintext FUTU_ACCOUNT_PWD and emits deprecation warning', (t) => {
    const plaintext = 'legacy-secret-pw'
    const expectedMd5 = crypto.createHash('md5').update(plaintext).digest('hex')
    const res = runStart({ FUTU_ACCOUNT_ID: '10002', FUTU_ACCOUNT_PWD: plaintext }, t)

    assert.equal(res.status, 0)
    assert.equal(res.invoked, true)
    assert.deepEqual(res.argv, [`-cfg_file=${res.xmlPath}`])
    assert.match(res.stderr, /WARNING: FUTU_ACCOUNT_PWD is deprecated/)
    assert.doesNotMatch(res.stdout, new RegExp(plaintext))
    assert.doesNotMatch(res.stderr, new RegExp(plaintext))
    assert.match(res.xml, new RegExp(`<login_pwd_md5>${expectedMd5}</login_pwd_md5>`))
  })

  it('comments out <login_pwd_md5> when both password env vars are empty', (t) => {
    const res = runStart({ FUTU_ACCOUNT_ID: '' }, t)

    assert.equal(res.status, 0)
    assert.equal(res.invoked, true)
    assert.deepEqual(res.argv, [`-cfg_file=${res.xmlPath}`])
    assert.match(res.xml, /<!-- <login_pwd_md5><\/login_pwd_md5> -->/)
    assert.doesNotMatch(res.xml, /d41d8cd98f00b204e9800998ecf8427e/)
  })

  it('honors custom FUTU_OPEND_RSA_FILE_PATH override', (t) => {
    const res = runStart({
      FUTU_ACCOUNT_ID: '10001',
      FUTU_OPEND_RSA_FILE_PATH: '/custom/keys/my.pem'
    }, t)

    assert.equal(res.status, 0)
    assert.match(res.stdout, /FUTU_OPEND_RSA_FILE_PATH: \/custom\/keys\/my\.pem/)
    assert.match(res.xml, /<rsa_private_key>\/custom\/keys\/my\.pem<\/rsa_private_key>/)
  })
})

describe('start.sh — FUTU_OPEND_LOGIN_BY_REMEMBER', () => {
  for (const val of ['1', 'true', 'TRUE', 'yes', 'on']) {
    it(`accepts truthy "${val}", passes -login_account and -login_by_remember=1, comments password`, (t) => {
      const res = runStart({
        FUTU_ACCOUNT_ID: '10001',
        FUTU_OPEND_LOGIN_BY_REMEMBER: val
      }, t)

      assert.equal(res.status, 0)
      assert.equal(res.invoked, true)
      assert.deepEqual(res.argv, [
        `-cfg_file=${res.xmlPath}`,
        '-login_account=10001',
        '-login_by_remember=1'
      ])
      assert.match(res.stdout, /FUTU_OPEND_LOGIN_BY_REMEMBER: 1/)
      assert.match(res.xml, /<!-- <login_pwd_md5><\/login_pwd_md5> -->/)
    })
  }

  for (const val of ['', '0', 'false', 'FALSE', 'no', 'off']) {
    it(`treats falsy "${val}" as disabled and omits login CLI flags`, (t) => {
      const res = runStart({
        FUTU_ACCOUNT_ID: '10001',
        FUTU_OPEND_LOGIN_BY_REMEMBER: val
      }, t)

      assert.equal(res.status, 0)
      assert.deepEqual(res.argv, [`-cfg_file=${res.xmlPath}`])
      assert.match(res.stdout, /FUTU_OPEND_LOGIN_BY_REMEMBER: 0/)
    })
  }

  it('ignores password env vars with INFO note and no deprecation warning or secret leak', (t) => {
    const res = runStart({
      FUTU_ACCOUNT_ID: '10001',
      FUTU_ACCOUNT_PWD: 'should-not-leak',
      FUTU_ACCOUNT_PWD_MD5: '0123456789abcdef0123456789abcdef',
      FUTU_OPEND_LOGIN_BY_REMEMBER: '1'
    }, t)

    assert.equal(res.status, 0)
    assert.deepEqual(res.argv, [
      `-cfg_file=${res.xmlPath}`,
      '-login_account=10001',
      '-login_by_remember=1'
    ])
    assert.match(res.stderr, /INFO: FUTU_OPEND_LOGIN_BY_REMEMBER is enabled; ignoring password env vars\./)
    assert.doesNotMatch(res.stderr, /WARNING: FUTU_ACCOUNT_PWD is deprecated/)
    assert.doesNotMatch(res.stdout, /should-not-leak|0123456789abcdef0123456789abcdef/)
    assert.doesNotMatch(res.stderr, /should-not-leak|0123456789abcdef0123456789abcdef/)
    assert.match(res.xml, /<!-- <login_pwd_md5><\/login_pwd_md5> -->/)
  })

  it('fails fast when enabled without FUTU_ACCOUNT_ID', (t) => {
    const res = runStart({
      FUTU_ACCOUNT_ID: '',
      FUTU_OPEND_LOGIN_BY_REMEMBER: '1'
    }, t)

    assert.equal(res.status, 1)
    assert.equal(res.invoked, false)
    assert.match(res.stderr, /FUTU_ACCOUNT_ID must be set when FUTU_OPEND_LOGIN_BY_REMEMBER is enabled/)
  })

  for (const bad of ['maybe', '2']) {
    it(`rejects invalid FUTU_OPEND_LOGIN_BY_REMEMBER="${bad}"`, (t) => {
      const res = runStart({
        FUTU_ACCOUNT_ID: '10001',
        FUTU_OPEND_LOGIN_BY_REMEMBER: bad
      }, t)

      assert.equal(res.status, 1)
      assert.equal(res.invoked, false)
      assert.match(res.stderr, /invalid FUTU_OPEND_LOGIN_BY_REMEMBER/)
    })
  }
})

describe('start.sh — additional FutuOpenD CLI flags and XML options', () => {
  it('passes all 17 additional flags with normalization and keeps websocket_key_md5 out of argv', (t) => {
    const wsKeyMd5 = '0123456789abcdef0123456789abcdef'
    const res = runStart({
      FUTU_ACCOUNT_ID: '10001',
      FUTU_OPEND_LOGIN_BY_REMEMBER: 'true',
      FUTU_OPEND_LOGIN_REGION: 'HK',
      FUTU_OPEND_AREA_CODE: '852',
      FUTU_OPEND_LANG: 'EN',
      FUTU_OPEND_LOG_LEVEL: 'DEBUG',
      FUTU_OPEND_LOG_PATH: '/tmp/logs',
      FUTU_OPEND_NO_MONITOR: 'true',
      FUTU_OPEND_SIMULATE_TRADE: 'DISABLE',
      FUTU_OPEND_PUSH_PROTO_TYPE: '1',
      FUTU_OPEND_QOT_PUSH_FREQUENCY: '500',
      FUTU_OPEND_PRICE_REMINDER_PUSH: 'false',
      FUTU_OPEND_AUTO_HOLD_QUOTE_RIGHT: 'off',
      FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE: 'utc-5',
      FUTU_OPEND_PDT_PROTECTION: 'no',
      FUTU_OPEND_DTCALL_CONFIRMATION: '0',
      FUTU_OPEND_WEBSOCKET_PORT: '33333',
      FUTU_OPEND_WEBSOCKET_IP: '0.0.0.0',
      FUTU_OPEND_WEBSOCKET_KEY_MD5: wsKeyMd5,
      FUTU_OPEND_WEBSOCKET_PRIVATE_KEY: '/.futu/ws.key',
      FUTU_OPEND_WEBSOCKET_CERT: '/.futu/ws.crt'
    }, t)

    assert.equal(res.status, 0)
    assert.equal(res.invoked, true)
    assert.equal(res.stderr, '')
    assert.deepEqual(res.argv, [
      `-cfg_file=${res.xmlPath}`,
      '-login_account=10001',
      '-login_by_remember=1',
      '-login_region=hk',
      '-area_code=852',
      '-lang=en',
      '-log_level=debug',
      '-log_path=/tmp/logs',
      '-no_monitor=1',
      '-simulate_trade=disable',
      '-push_proto_type=1',
      '-qot_push_frequency=500',
      '-price_reminder_push=0',
      '-auto_hold_quote_right=0',
      '-future_trade_api_time_zone=UTC-5',
      '-pdt_protection=0',
      '-dtcall_confirmation=0',
      '-websocket_private_key=/.futu/ws.key',
      '-websocket_cert=/.futu/ws.crt'
    ])
    assert.ok(!res.argv.some((a) => a.includes('websocket_key_md5') || a.includes(wsKeyMd5)))
    assert.match(res.xml, /<telnet_port>22222<\/telnet_port>/)
    assert.match(res.xml, /<websocket_ip>0\.0\.0\.0<\/websocket_ip>/)
    assert.match(res.xml, /<websocket_port>33333<\/websocket_port>/)
    assert.match(res.xml, new RegExp(`<websocket_key_md5>${wsKeyMd5}</websocket_key_md5>`))
  })

  for (const tz of ['UTC', 'utc', 'UTC+12', 'UTC-11']) {
    it(`accepts valid future_trade_api_time_zone "${tz}"`, (t) => {
      const res = runStart({
        FUTU_ACCOUNT_ID: '10001',
        FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE: tz
      }, t)

      assert.equal(res.status, 0)
      assert.ok(res.argv.includes(`-future_trade_api_time_zone=${tz.toUpperCase()}`))
    })
  }

  it('warns when websocket TLS or key MD5 is set without FUTU_OPEND_WEBSOCKET_PORT', (t) => {
    const res = runStart({
      FUTU_ACCOUNT_ID: '10001',
      FUTU_OPEND_WEBSOCKET_KEY_MD5: '0123456789abcdef0123456789abcdef',
      FUTU_OPEND_WEBSOCKET_PRIVATE_KEY: '/.futu/ws.key',
      FUTU_OPEND_WEBSOCKET_CERT: '/.futu/ws.crt'
    }, t)

    assert.equal(res.status, 0)
    assert.match(res.stderr, /WARNING: WebSocket TLS cert\/key set without FUTU_OPEND_WEBSOCKET_PORT/)
    assert.match(res.stderr, /WARNING: FUTU_OPEND_WEBSOCKET_KEY_MD5 set without FUTU_OPEND_WEBSOCKET_PORT/)
  })
})

describe('start.sh — strict validation errors', () => {
  const invalidCases = [
    ['FUTU_OPEND_LOGIN_REGION', 'ca'],
    ['FUTU_OPEND_LOGIN_REGION', 'jp'],
    ['FUTU_OPEND_AREA_CODE', '+852'],
    ['FUTU_OPEND_AREA_CODE', 'abc'],
    ['FUTU_OPEND_LANG', 'zh'],
    ['FUTU_OPEND_LOG_LEVEL', 'trace'],
    ['FUTU_OPEND_LOG_PATH', '/tmp/bad\npath'],
    ['FUTU_OPEND_NO_MONITOR', 'invalid'],
    ['FUTU_OPEND_PRICE_REMINDER_PUSH', '2'],
    ['FUTU_OPEND_AUTO_HOLD_QUOTE_RIGHT', 'yep'],
    ['FUTU_OPEND_PDT_PROTECTION', 'y'],
    ['FUTU_OPEND_DTCALL_CONFIRMATION', 'n'],
    ['FUTU_OPEND_SIMULATE_TRADE', '1'],
    ['FUTU_OPEND_SIMULATE_TRADE', 'true'],
    ['FUTU_OPEND_PUSH_PROTO_TYPE', '2'],
    ['FUTU_OPEND_PUSH_PROTO_TYPE', 'json'],
    ['FUTU_OPEND_QOT_PUSH_FREQUENCY', '0'],
    ['FUTU_OPEND_QOT_PUSH_FREQUENCY', '-5'],
    ['FUTU_OPEND_QOT_PUSH_FREQUENCY', 'abc'],
    ['FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE', 'UTC+13'],
    ['FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE', 'UTC-12'],
    ['FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE', 'UTC+0'],
    ['FUTU_OPEND_FUTURE_TRADE_API_TIME_ZONE', 'GMT+8']
  ]

  for (const [envName, badVal] of invalidCases) {
    it(`rejects ${envName}=${JSON.stringify(badVal)} before invoking FutuOpenD`, (t) => {
      const res = runStart({
        FUTU_ACCOUNT_ID: '10001',
        [envName]: badVal
      }, t)

      assert.equal(res.status, 1)
      assert.equal(res.invoked, false)
      assert.match(res.stderr, new RegExp(envName))
    })
  }

  it('rejects invalid FUTU_OPEND_WEBSOCKET_KEY_MD5 without echoing raw secret', (t) => {
    const res = runStart({
      FUTU_ACCOUNT_ID: '10001',
      FUTU_OPEND_WEBSOCKET_KEY_MD5: 'shortsecret123'
    }, t)

    assert.equal(res.status, 1)
    assert.equal(res.invoked, false)
    assert.match(res.stderr, /invalid FUTU_OPEND_WEBSOCKET_KEY_MD5/)
    assert.doesNotMatch(res.stderr, /shortsecret123/)
  })

  it('rejects unpaired FUTU_OPEND_WEBSOCKET_PRIVATE_KEY', (t) => {
    const res = runStart({
      FUTU_ACCOUNT_ID: '10001',
      FUTU_OPEND_WEBSOCKET_PRIVATE_KEY: '/.futu/ws.key'
    }, t)

    assert.equal(res.status, 1)
    assert.equal(res.invoked, false)
    assert.match(res.stderr, /must both be set together/)
  })

  it('rejects unpaired FUTU_OPEND_WEBSOCKET_CERT', (t) => {
    const res = runStart({
      FUTU_ACCOUNT_ID: '10001',
      FUTU_OPEND_WEBSOCKET_CERT: '/.futu/ws.crt'
    }, t)

    assert.equal(res.status, 1)
    assert.equal(res.invoked, false)
    assert.match(res.stderr, /must both be set together/)
  })
})
