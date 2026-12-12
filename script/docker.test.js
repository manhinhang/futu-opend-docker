const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')

let dockerMod

function startMockTelnetServer (t, handler) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(handler)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      t.after(() => server.close())
      resolve({ server, port: server.address().port })
    })
  })
}

describe('docker.mjs — driveInteractiveTelnetLogin', () => {
  before(async () => {
    dockerMod = await import('./lib/docker.mjs')
  })

  it('completes English interactive telnet login with remember=false (N)', async (t) => {
    const receivedLines = []
    let lineBuf = ''

    const { port } = await startMockTelnetServer(t, (sock) => {
      sock.write('Futu OpenD version info: 10.12.7208, Type "help" for more information.\r\n')
      sock.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8')
        let idx
        while ((idx = lineBuf.indexOf('\r\n')) !== -1) {
          const line = lineBuf.slice(0, idx)
          lineBuf = lineBuf.slice(idx + 2)
          receivedLines.push(line)
          if (receivedLines.length === 1) {
            sock.write('Please enter password\r\n')
          } else if (receivedLines.length === 2) {
            sock.write('Please choose whether to remember the password (Y to remember, N not to remember)\r\n')
          } else if (receivedLines.length === 3) {
            sock.write('Login Method: Log in with Account and Password\r\nLogging in\r\n')
          }
        }
      })
    })

    const res = await dockerMod.driveInteractiveTelnetLogin({
      accountId: '100012345',
      password: 'secret-password-value',
      remember: false,
      host: '127.0.0.1',
      port,
      timeoutMs: 3000,
      bannerDelayMs: 30,
      finishDelayMs: 50
    })

    assert.deepEqual(res, { completed: true })
    assert.deepEqual(receivedLines, ['100012345', 'secret-password-value', 'N'])
  })

  it('completes Simplified Chinese interactive telnet login with remember=true (Y)', async (t) => {
    const receivedLines = []
    let lineBuf = ''

    const { port } = await startMockTelnetServer(t, (sock) => {
      sock.write('Futu OpenD版本信息: 10.12.7208\r\n请输入账号\r\n')
      sock.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8')
        let idx
        while ((idx = lineBuf.indexOf('\r\n')) !== -1) {
          const line = lineBuf.slice(0, idx)
          lineBuf = lineBuf.slice(idx + 2)
          receivedLines.push(line)
          if (receivedLines.length === 1) {
            sock.write('请输入密码\r\n')
          } else if (receivedLines.length === 2) {
            sock.write('请选择是否记住密码（Y代表记住，N代表不记住）\r\n')
          } else if (receivedLines.length === 3) {
            sock.write('正在登录\r\n')
          }
        }
      })
    })

    const res = await dockerMod.driveInteractiveTelnetLogin({
      accountId: '100012345',
      password: 'secret-password-value',
      remember: true,
      host: '127.0.0.1',
      port,
      timeoutMs: 3000,
      bannerDelayMs: 30,
      finishDelayMs: 50
    })

    assert.deepEqual(res, { completed: true })
    assert.deepEqual(receivedLines, ['100012345', 'secret-password-value', 'Y'])
  })

  it('rejects clearly when password is missing without leaking accountId', async () => {
    await assert.rejects(
      () => dockerMod.driveInteractiveTelnetLogin({ accountId: '100012345', password: '' }),
      (err) => {
        assert.match(err.message, /FUTU_ACCOUNT_PWD is not set/)
        assert.doesNotMatch(err.message, /100012345/)
        return true
      }
    )
  })

  it('rejects on timeout without leaking accountId or password', async (t) => {
    const { port } = await startMockTelnetServer(t, (sock) => {
      sock.write('Futu OpenD version info: 10.12.7208\r\n')
      // Deliberately never emit password prompt.
    })

    await assert.rejects(
      () => dockerMod.driveInteractiveTelnetLogin({
        accountId: '100012345',
        password: 'super-secret-password',
        host: '127.0.0.1',
        port,
        timeoutMs: 180,
        bannerDelayMs: 20
      }),
      (err) => {
        assert.match(err.message, /timed out in state "wait_password"/)
        assert.doesNotMatch(err.message, /100012345/)
        assert.doesNotMatch(err.message, /super-secret-password/)
        return true
      }
    )
  })
})
