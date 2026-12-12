const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')

let clientMod

function makeTempKeyPair (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futu-client-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const keyPath = path.join(dir, 'futu.pem')
  execFileSync('openssl', ['genrsa', '-out', keyPath, '1024'], { stdio: 'ignore' })
  const privatePem = fs.readFileSync(keyPath, 'utf8')
  const publicKey = crypto.createPublicKey(privatePem)
  return { dir, keyPath, privatePem, publicKey }
}

describe('futu-client — binary packet framing & crypto primitives', () => {
  before(async () => {
    clientMod = await import('./lib/futu-client.mjs')
  })

  it('packs and unpacks 44-byte APIProtoHeader with SHA-1 of plaintext body', () => {
    const plaintext = Buffer.from('{"c2s":{"userID":123}}', 'utf8')
    const wire = Buffer.from('encrypted-wire-payload', 'utf8')
    const pkt = clientMod.packPacket({
      protoId: clientMod.PROTO_ID.GET_GLOBAL_STATE,
      serialNo: 42,
      plaintextBody: plaintext,
      wireBody: wire,
      protoFmt: clientMod.PROTO_FMT.JSON,
      protoVer: 1
    })

    assert.equal(pkt.length, clientMod.HEADER_SIZE + wire.length)
    const header = clientMod.unpackHeader(pkt)
    assert.equal(header.magic, 'FT')
    assert.equal(header.protoId, 1002)
    assert.equal(header.protoFmt, 1)
    assert.equal(header.protoVer, 1)
    assert.equal(header.serialNo, 42)
    assert.equal(header.bodyLen, wire.length)
    assert.equal(header.reserved.equals(Buffer.alloc(8)), true)

    clientMod.verifyBodySha1(plaintext, header.bodySha1)
    assert.throws(
      () => clientMod.verifyBodySha1(Buffer.from('tampered', 'utf8'), header.bodySha1),
      /SHA-1 mismatch/
    )
  })

  it('rejects short headers or invalid magic bytes', () => {
    assert.throws(() => clientMod.unpackHeader(Buffer.alloc(10)), /Expected buffer >= 44/)
    const bad = Buffer.alloc(44)
    bad.write('XX', 0, 2, 'ascii')
    assert.throws(() => clientMod.unpackHeader(bad), /Invalid APIProtoHeader magic/)
  })

  it('round-trips multi-chunk (>100 bytes) RSA PKCS#1 v1.5 via native crypto and openssl fallback', (t) => {
    const { keyPath, privatePem, publicKey } = makeTempKeyPair(t)
    const payload = Buffer.from('A'.repeat(235), 'utf8')

    const encrypted = clientMod.rsaEncrypt(payload, publicKey)
    assert.equal(encrypted.length, 128 * 3)

    const nativeDecrypted = clientMod.rsaDecrypt(encrypted, privatePem, { rsaKeyPath: keyPath })
    assert.equal(nativeDecrypted.equals(payload), true)

    const opensslDecrypted = clientMod.rsaDecrypt(encrypted, privatePem, {
      rsaKeyPath: keyPath,
      forceOpensslFallback: true
    })
    assert.equal(opensslDecrypted.equals(payload), true)
  })

  it('round-trips AES-128-CBC encryption and validates 16-byte key/iv', () => {
    const key = '0123456789abcdef'
    const iv = 'fedcba9876543210'
    const plaintext = Buffer.from(JSON.stringify({ hello: 'world', n: 12345 }), 'utf8')

    const cipher = clientMod.aesCbcEncrypt(plaintext, key, iv)
    const restored = clientMod.aesCbcDecrypt(cipher, key, iv)
    assert.equal(restored.equals(plaintext), true)

    assert.throws(() => clientMod.aesCbcEncrypt(plaintext, 'short', iv), /Invalid connAESKey length/)
    assert.throws(() => clientMod.aesCbcEncrypt(plaintext, key, 'short'), /Invalid aesCBCiv length/)
  })
})

describe('futu-client — probeOpenApi against mock TCP OpenD server', () => {
  before(async () => {
    if (!clientMod) clientMod = await import('./lib/futu-client.mjs')
  })

  function startMockServer (t, { keyPath, privatePem, publicKey, handler }) {
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => {
        let buf = Buffer.alloc(0)
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk])
          while (buf.length >= clientMod.HEADER_SIZE) {
            const header = clientMod.unpackHeader(buf)
            const total = clientMod.HEADER_SIZE + header.bodyLen
            if (buf.length < total) break
            const body = Buffer.from(buf.subarray(clientMod.HEADER_SIZE, total))
            buf = Buffer.from(buf.subarray(total))
            handler({ sock, header, body, keyPath, privatePem, publicKey })
          }
        })
      })
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        t.after(() => server.close())
        resolve({ server, port: server.address().port })
      })
    })
  }

  function writeFragmented (sock, buf) {
    // Split into small chunks to verify client TCP reassembly.
    for (let i = 0; i < buf.length; i += 17) {
      sock.write(buf.subarray(i, i + 17))
    }
  }

  it('completes InitConnect (RSA) -> GetGlobalState -> Trd_GetAccList with fragmented reads and push isolation', async (t) => {
    const { keyPath, privatePem, publicKey } = makeTempKeyPair(t)
    const sessionKey = 'abcdef0123456789'
    const sessionIv = '9876543210fedcba'

    const { port } = await startMockServer(t, {
      keyPath,
      privatePem,
      publicKey,
      handler: ({ sock, header, body }) => {
        if (header.protoId === clientMod.PROTO_ID.INIT_CONNECT) {
          const reqPlain = clientMod.rsaDecrypt(body, privatePem, {
            rsaKeyPath: keyPath,
            forceOpensslFallback: true
          })
          clientMod.verifyBodySha1(reqPlain, header.bodySha1)
          const req = JSON.parse(reqPlain.toString('utf8'))
          assert.equal(req.c2s.packetEncAlgo, clientMod.PACKET_ENC_ALGO.AES_CBC)
          assert.equal(req.c2s.pushProtoFmt, clientMod.PROTO_FMT.JSON)

          // Inject an unrelated async push notification first; client must ignore it.
          const pushPlain = Buffer.from(JSON.stringify({ retType: 0, s2c: { push: true } }), 'utf8')
          const pushPkt = clientMod.packPacket({
            protoId: 3005,
            serialNo: 9999,
            plaintextBody: pushPlain,
            wireBody: clientMod.aesCbcEncrypt(pushPlain, sessionKey, sessionIv)
          })
          writeFragmented(sock, pushPkt)

          const rspPlain = Buffer.from(JSON.stringify({
            retType: 0,
            s2c: {
              serverVer: 1012,
              loginUserID: '123456789',
              connID: '777',
              connAESKey: sessionKey,
              aesCBCiv: sessionIv,
              keepAliveInterval: 10
            }
          }), 'utf8')
          const rspPkt = clientMod.packPacket({
            protoId: header.protoId,
            serialNo: header.serialNo,
            plaintextBody: rspPlain,
            wireBody: clientMod.rsaEncrypt(rspPlain, publicKey)
          })
          writeFragmented(sock, rspPkt)
          return
        }

        const reqPlain = clientMod.aesCbcDecrypt(body, sessionKey, sessionIv)
        clientMod.verifyBodySha1(reqPlain, header.bodySha1)
        const req = JSON.parse(reqPlain.toString('utf8'))
        assert.equal(req.c2s.userID, '123456789')

        let rspObj
        if (header.protoId === clientMod.PROTO_ID.GET_GLOBAL_STATE) {
          rspObj = {
            retType: 0,
            s2c: { qotLogined: true, trdLogined: true, serverVer: 1012 }
          }
        } else if (header.protoId === clientMod.PROTO_ID.TRD_GET_ACC_LIST) {
          assert.equal(req.c2s.needGeneralSecAccount, true)
          rspObj = {
            retType: 0,
            s2c: {
              accList: [
                { trdEnv: 0, accID: '900001', accType: 1, simAccType: 1 }
              ]
            }
          }
        }
        const rspPlain = Buffer.from(JSON.stringify(rspObj), 'utf8')
        const rspPkt = clientMod.packPacket({
          protoId: header.protoId,
          serialNo: header.serialNo,
          plaintextBody: rspPlain,
          wireBody: clientMod.aesCbcEncrypt(rspPlain, sessionKey, sessionIv)
        })
        writeFragmented(sock, rspPkt)
      }
    })

    const res = await clientMod.probeOpenApi({
      host: '127.0.0.1',
      port,
      rsaKeyPath: keyPath,
      timeoutMs: 5000
    })

    assert.equal(res.init.retType, 0)
    assert.equal(res.init.s2c.serverVer, 1012)
    assert.equal(res.init.s2c.loginUserID, '123456789')
    assert.equal(res.init.s2c.connAESKey, undefined)
    assert.equal(res.init.s2c.aesCBCiv, undefined)
    assert.equal(res.globalState.s2c.qotLogined, true)
    assert.equal(res.globalState.s2c.trdLogined, true)
    assert.equal(res.accList.length, 1)
    assert.equal(res.simulateAccounts.length, 1)
    assert.equal(res.simulateAccounts[0].accID, '900001')
  })

  it('propagates non-zero retType errors cleanly', async (t) => {
    const { keyPath, privatePem, publicKey } = makeTempKeyPair(t)
    const { port } = await startMockServer(t, {
      keyPath,
      privatePem,
      publicKey,
      handler: ({ sock, header }) => {
        const rspPlain = Buffer.from(JSON.stringify({
          retType: -1,
          errCode: 100,
          retMsg: 'RSA handshake rejected'
        }), 'utf8')
        sock.write(clientMod.packPacket({
          protoId: header.protoId,
          serialNo: header.serialNo,
          plaintextBody: rspPlain,
          wireBody: clientMod.rsaEncrypt(rspPlain, publicKey)
        }))
      }
    })

    await assert.rejects(
      () => clientMod.probeOpenApi({ host: '127.0.0.1', port, rsaKeyPath: keyPath, timeoutMs: 3000 }),
      /InitConnect failed: retType=-1.*RSA handshake rejected/
    )
  })

  it('rejects on request timeout and cleans up socket', async (t) => {
    const { keyPath, privatePem, publicKey } = makeTempKeyPair(t)
    const { port } = await startMockServer(t, {
      keyPath,
      privatePem,
      publicKey,
      handler: () => {
        // Deliberately never respond.
      }
    })

    await assert.rejects(
      () => clientMod.probeOpenApi({ host: '127.0.0.1', port, rsaKeyPath: keyPath, timeoutMs: 150 }),
      /timed out after 150ms/
    )
  })
})
