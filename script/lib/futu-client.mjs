// Zero-dependency Futu OpenAPI TCP client for E2E verification.
// Implements the 44-byte little-endian APIProtoHeader, JSON framing
// (nProtoFmtType = 1), RSA PKCS#1 v1.5 chunked InitConnect handshake,
// and AES-128-CBC session encryption.

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import net from 'node:net'

export const HEADER_SIZE = 44
export const MAGIC = 'FT'

export const PROTO_ID = {
  INIT_CONNECT: 1001,
  GET_GLOBAL_STATE: 1002,
  TRD_GET_ACC_LIST: 2001
}

export const PROTO_FMT = {
  PROTOBUF: 0,
  JSON: 1
}

export const PACKET_ENC_ALGO = {
  NONE: -1,
  FTAES_ECB: 0,
  AES_ECB: 1,
  AES_CBC: 2
}

export const TRD_ENV = {
  SIMULATE: 0,
  REAL: 1
}

export const RET_TYPE_SUCCEED = 0

/**
 * Pack a Futu API packet with the 44-byte little-endian APIProtoHeader.
 * arrBodySHA1 is always computed over the unencrypted plaintextBody.
 */
export function packPacket ({
  protoId,
  serialNo,
  plaintextBody,
  wireBody = plaintextBody,
  protoFmt = PROTO_FMT.JSON,
  protoVer = 0
}) {
  const plaintextBuf = Buffer.isBuffer(plaintextBody)
    ? plaintextBody
    : Buffer.from(plaintextBody, 'utf8')
  const wireBuf = Buffer.isBuffer(wireBody)
    ? wireBody
    : Buffer.from(wireBody, 'utf8')

  const header = Buffer.alloc(HEADER_SIZE)
  header.write(MAGIC, 0, 2, 'ascii')
  header.writeUInt32LE(protoId >>> 0, 2)
  header.writeUInt8(protoFmt & 0xff, 6)
  header.writeUInt8(protoVer & 0xff, 7)
  header.writeUInt32LE(serialNo >>> 0, 8)
  header.writeUInt32LE(wireBuf.length >>> 0, 12)

  const sha1 = crypto.createHash('sha1').update(plaintextBuf).digest()
  sha1.copy(header, 16, 0, 20)
  // bytes 36..43 remain zero-filled reserved padding

  return Buffer.concat([header, wireBuf])
}

/**
 * Parse and validate the 44-byte APIProtoHeader from a buffer prefix.
 */
export function unpackHeader (buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_SIZE) {
    throw new Error(`Expected buffer >= ${HEADER_SIZE} bytes, got ${buf?.length ?? 0}`)
  }
  if (buf[0] !== 0x46 || buf[1] !== 0x54) {
    throw new Error(`Invalid APIProtoHeader magic: 0x${buf.subarray(0, 2).toString('hex')}`)
  }
  return {
    magic: MAGIC,
    protoId: buf.readUInt32LE(2),
    protoFmt: buf.readUInt8(6),
    protoVer: buf.readUInt8(7),
    serialNo: buf.readUInt32LE(8),
    bodyLen: buf.readUInt32LE(12),
    bodySha1: Buffer.from(buf.subarray(16, 36)),
    reserved: Buffer.from(buf.subarray(36, 44))
  }
}

/**
 * Verify that the SHA-1 digest of decrypted plaintext matches header.bodySha1.
 */
export function verifyBodySha1 (plaintextBuf, expectedSha1) {
  const actual = crypto.createHash('sha1').update(plaintextBuf).digest()
  if (!Buffer.isBuffer(expectedSha1) || expectedSha1.length !== 20 || !actual.equals(expectedSha1)) {
    throw new Error(
      `Body SHA-1 mismatch: expected ${expectedSha1?.toString('hex') ?? 'none'}, got ${actual.toString('hex')}`
    )
  }
}

function getRsaKeyByteLength (keyObj) {
  const modulusBits = keyObj.asymmetricKeyDetails?.modulusLength
  if (!modulusBits || modulusBits < 128) {
    throw new Error('Unable to determine RSA key modulus length')
  }
  return Math.floor(modulusBits / 8)
}

/**
 * Encrypt plaintext in <= 100-byte chunks using RSA PKCS#1 v1.5 padding.
 */
export function rsaEncrypt (plaintextBuf, publicKeyOrPem) {
  const buf = Buffer.isBuffer(plaintextBuf) ? plaintextBuf : Buffer.from(plaintextBuf, 'utf8')
  const publicKey = (typeof publicKeyOrPem === 'object' && publicKeyOrPem?.type === 'public')
    ? publicKeyOrPem
    : crypto.createPublicKey(publicKeyOrPem)
  const keyByteLen = getRsaKeyByteLength(publicKey)
  const chunkSize = Math.min(100, keyByteLen - 11)
  if (chunkSize <= 0) {
    throw new Error(`RSA key too small (${keyByteLen} bytes)`)
  }

  if (buf.length === 0) {
    return crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      buf
    )
  }

  const out = []
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    const chunk = buf.subarray(offset, offset + chunkSize)
    out.push(
      crypto.publicEncrypt(
        { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        chunk
      )
    )
  }
  return Buffer.concat(out)
}

function isPkcs1DecryptUnsupportedError (err) {
  if (!err) return false
  const text = `${err.code ?? ''} ${err.message ?? ''}`
  return err instanceof TypeError ||
    /RSA_PKCS1_PADDING|ERR_OSSL_RSA_PKCS1_PADDING_NOT_SUPPORTED/i.test(text)
}

/**
 * Decrypt RSA PKCS#1 v1.5 chunked ciphertext, falling back to `openssl pkeyutl`
 * on Node builds that disallow RSA_PKCS1_PADDING in crypto.privateDecrypt (CVE-2023-46809).
 */
export function rsaDecrypt (cipherBuf, privateKeyPem, { rsaKeyPath, forceOpensslFallback = false } = {}) {
  const buf = Buffer.isBuffer(cipherBuf) ? cipherBuf : Buffer.from(cipherBuf)
  const pubKey = crypto.createPublicKey(privateKeyPem)
  const keyByteLen = getRsaKeyByteLength(pubKey)

  if (buf.length === 0 || buf.length % keyByteLen !== 0) {
    throw new Error(
      `Invalid RSA ciphertext length ${buf.length} (expected non-zero multiple of ${keyByteLen})`
    )
  }

  const out = []
  let useOpenssl = Boolean(forceOpensslFallback)
  for (let offset = 0; offset < buf.length; offset += keyByteLen) {
    const chunk = buf.subarray(offset, offset + keyByteLen)
    if (!useOpenssl) {
      try {
        out.push(
          crypto.privateDecrypt(
            { key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING },
            chunk
          )
        )
        continue
      } catch (err) {
        if (!isPkcs1DecryptUnsupportedError(err)) throw err
        useOpenssl = true
      }
    }
    if (!rsaKeyPath) {
      throw new Error(
        'Node crypto rejected RSA_PKCS1_PADDING privateDecrypt and no rsaKeyPath was provided for openssl fallback'
      )
    }
    const decrypted = execFileSync(
      'openssl',
      ['pkeyutl', '-decrypt', '-inkey', rsaKeyPath, '-pkeyopt', 'rsa_padding_mode:pkcs1'],
      { input: chunk }
    )
    out.push(decrypted)
  }
  return Buffer.concat(out)
}

function parseAesKeyAndIv (keyStr, ivStr) {
  const keyBuf = Buffer.isBuffer(keyStr) ? keyStr : Buffer.from(String(keyStr ?? ''), 'utf8')
  const ivBuf = Buffer.isBuffer(ivStr) ? ivStr : Buffer.from(String(ivStr ?? ''), 'utf8')
  if (keyBuf.length !== 16) {
    throw new Error(`Invalid connAESKey length ${keyBuf.length} (expected 16 bytes)`)
  }
  if (ivBuf.length !== 16) {
    throw new Error(`Invalid aesCBCiv length ${ivBuf.length} (expected 16 bytes)`)
  }
  return { keyBuf, ivBuf }
}

/**
 * Encrypt plaintext buffer with AES-128-CBC (PKCS#7 padding).
 */
export function aesCbcEncrypt (plaintextBuf, keyStr, ivStr) {
  const { keyBuf, ivBuf } = parseAesKeyAndIv(keyStr, ivStr)
  const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, ivBuf)
  return Buffer.concat([cipher.update(plaintextBuf), cipher.final()])
}

/**
 * Decrypt ciphertext buffer with AES-128-CBC (PKCS#7 padding).
 */
export function aesCbcDecrypt (cipherBuf, keyStr, ivStr) {
  const { keyBuf, ivBuf } = parseAesKeyAndIv(keyStr, ivStr)
  const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, ivBuf)
  return Buffer.concat([decipher.update(cipherBuf), decipher.final()])
}

/**
 * Stateful TCP client supporting fragmented framing, push isolation, and hybrid crypto.
 */
export class FutuTcpClient {
  #host
  #port
  #timeoutMs
  #socket = null
  #recvBuf = Buffer.alloc(0)
  #nextSerial = 1
  #frameWaiter = null

  constructor ({ host = '127.0.0.1', port = 11111, timeoutMs = 15_000 } = {}) {
    this.#host = host
    this.#port = port
    this.#timeoutMs = timeoutMs
  }

  connect () {
    if (this.#socket) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.#port, this.#host)
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error(`TCP connect to ${this.#host}:${this.#port} timed out after ${this.#timeoutMs}ms`))
      }, this.#timeoutMs)

      sock.once('connect', () => {
        clearTimeout(timer)
        this.#socket = sock
        this.#attachListeners(sock)
        resolve()
      })
      sock.once('error', (err) => {
        clearTimeout(timer)
        sock.destroy()
        reject(err)
      })
    })
  }

  #attachListeners (sock) {
    sock.on('data', (chunk) => {
      this.#recvBuf = Buffer.concat([this.#recvBuf, chunk])
      this.#drainFrames()
    })
    sock.on('error', (err) => {
      this.#rejectWaiter(err)
    })
    sock.on('close', () => {
      this.#socket = null
      this.#rejectWaiter(new Error('FutuOpenD TCP socket closed unexpectedly'))
    })
  }

  #rejectWaiter (err) {
    if (!this.#frameWaiter) return
    const waiter = this.#frameWaiter
    this.#frameWaiter = null
    clearTimeout(waiter.timer)
    waiter.reject(err)
  }

  #drainFrames () {
    try {
      while (this.#recvBuf.length >= HEADER_SIZE) {
        const header = unpackHeader(this.#recvBuf)
        const totalLen = HEADER_SIZE + header.bodyLen
        if (this.#recvBuf.length < totalLen) break
        const body = Buffer.from(this.#recvBuf.subarray(HEADER_SIZE, totalLen))
        this.#recvBuf = Buffer.from(this.#recvBuf.subarray(totalLen))

        if (
          this.#frameWaiter &&
          header.protoId === this.#frameWaiter.protoId &&
          header.serialNo === this.#frameWaiter.serialNo
        ) {
          const waiter = this.#frameWaiter
          this.#frameWaiter = null
          clearTimeout(waiter.timer)
          waiter.resolve({ header, body })
        }
        // Unmatched frames (e.g., async server push notifications) are ignored.
      }
    } catch (err) {
      this.#rejectWaiter(err)
      this.close()
    }
  }

  async request ({
    protoId,
    payload,
    encryptMode = 'none',
    rsaPrivateKeyPem = null,
    rsaKeyPath = null,
    aesKey = null,
    aesIv = null,
    timeoutMs = this.#timeoutMs
  }) {
    if (!this.#socket) {
      throw new Error('FutuTcpClient is not connected')
    }
    if (this.#frameWaiter) {
      throw new Error('Concurrent requests on single FutuTcpClient are not supported')
    }

    const serialNo = this.#nextSerial++
    const plaintextBuf = Buffer.from(JSON.stringify(payload), 'utf8')

    let wireBody
    if (encryptMode === 'rsa') {
      wireBody = rsaEncrypt(plaintextBuf, crypto.createPublicKey(rsaPrivateKeyPem))
    } else if (encryptMode === 'aes-cbc') {
      wireBody = aesCbcEncrypt(plaintextBuf, aesKey, aesIv)
    } else if (encryptMode === 'none') {
      wireBody = plaintextBuf
    } else {
      throw new Error(`Unsupported encryptMode: ${encryptMode}`)
    }

    const packet = packPacket({
      protoId,
      serialNo,
      plaintextBody: plaintextBuf,
      wireBody,
      protoFmt: PROTO_FMT.JSON
    })

    const frame = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#frameWaiter?.serialNo === serialNo) {
          this.#frameWaiter = null
        }
        reject(new Error(`Proto ${protoId} (serial=${serialNo}) timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.#frameWaiter = { protoId, serialNo, resolve, reject, timer }
      this.#socket.write(packet, (err) => {
        if (err) this.#rejectWaiter(err)
      })
      // In case data already buffered before waiter registration
      this.#drainFrames()
    })

    let decryptedBuf
    if (encryptMode === 'rsa') {
      decryptedBuf = rsaDecrypt(frame.body, rsaPrivateKeyPem, { rsaKeyPath })
    } else if (encryptMode === 'aes-cbc') {
      decryptedBuf = aesCbcDecrypt(frame.body, aesKey, aesIv)
    } else {
      decryptedBuf = frame.body
    }

    verifyBodySha1(decryptedBuf, frame.header.bodySha1)
    const response = JSON.parse(decryptedBuf.toString('utf8'))
    return { header: frame.header, response }
  }

  close () {
    this.#rejectWaiter(new Error('FutuTcpClient closed'))
    if (this.#socket) {
      try { this.#socket.destroy() } catch { /* ignore */ }
      this.#socket = null
    }
  }
}

function assertRetSuccess (protoName, resp) {
  if (!resp || resp.retType !== RET_TYPE_SUCCEED) {
    throw new Error(
      `${protoName} failed: retType=${resp?.retType} errCode=${resp?.errCode} retMsg=${resp?.retMsg ?? 'unknown'}`
    )
  }
}

/**
 * Run InitConnect (RSA) -> GetGlobalState (AES-CBC) -> Trd_GetAccList (AES-CBC)
 * against a live FutuOpenD TCP endpoint and return sanitized summary data.
 */
export async function probeOpenApi ({
  host = '127.0.0.1',
  port = 11111,
  rsaKeyPath,
  timeoutMs = 15_000
} = {}) {
  if (!rsaKeyPath) {
    throw new Error('rsaKeyPath is required for probeOpenApi')
  }
  const rsaPrivateKeyPem = readFileSync(rsaKeyPath, 'utf8')
  const client = new FutuTcpClient({ host, port, timeoutMs })

  try {
    await client.connect()

    const { response: initResp } = await client.request({
      protoId: PROTO_ID.INIT_CONNECT,
      payload: {
        c2s: {
          clientVer: 100,
          clientID: 'futu-opend-docker-e2e',
          recvNotify: false,
          packetEncAlgo: PACKET_ENC_ALGO.AES_CBC,
          pushProtoFmt: PROTO_FMT.JSON,
          programmingLanguage: 'JavaScript'
        }
      },
      encryptMode: 'rsa',
      rsaPrivateKeyPem,
      rsaKeyPath,
      timeoutMs
    })
    assertRetSuccess('InitConnect', initResp)

    const initS2c = initResp.s2c ?? {}
    if (!(initS2c.serverVer > 0)) {
      throw new Error(`InitConnect returned invalid serverVer: ${initS2c.serverVer}`)
    }
    if (initS2c.loginUserID === undefined || initS2c.loginUserID === null ||
        String(initS2c.loginUserID) === '' || String(initS2c.loginUserID) === '0') {
      throw new Error(`InitConnect returned invalid loginUserID: ${initS2c.loginUserID}`)
    }
    if (initS2c.connID === undefined || initS2c.connID === null || String(initS2c.connID) === '') {
      throw new Error(`InitConnect returned invalid connID: ${initS2c.connID}`)
    }

    const aesKey = initS2c.connAESKey
    const aesIv = initS2c.aesCBCiv
    parseAesKeyAndIv(aesKey, aesIv)

    const { response: globalStateResp } = await client.request({
      protoId: PROTO_ID.GET_GLOBAL_STATE,
      payload: {
        c2s: {
          userID: initS2c.loginUserID
        }
      },
      encryptMode: 'aes-cbc',
      aesKey,
      aesIv,
      timeoutMs
    })
    assertRetSuccess('GetGlobalState', globalStateResp)

    const { response: accListResp } = await client.request({
      protoId: PROTO_ID.TRD_GET_ACC_LIST,
      payload: {
        c2s: {
          userID: initS2c.loginUserID,
          needGeneralSecAccount: true
        }
      },
      encryptMode: 'aes-cbc',
      aesKey,
      aesIv,
      timeoutMs
    })
    assertRetSuccess('Trd_GetAccList', accListResp)

    const accList = accListResp.s2c?.accList
    if (!Array.isArray(accList)) {
      throw new Error('Trd_GetAccList response s2c.accList is not an array')
    }
    const simulateAccounts = accList.filter((acc) => (acc.trdEnv ?? 0) === TRD_ENV.SIMULATE)

    // Strip connAESKey / aesCBCiv before returning to callers.
    return {
      init: {
        retType: initResp.retType,
        s2c: {
          serverVer: initS2c.serverVer,
          loginUserID: initS2c.loginUserID,
          connID: initS2c.connID,
          keepAliveInterval: initS2c.keepAliveInterval
        }
      },
      globalState: globalStateResp,
      accList,
      simulateAccounts
    }
  } finally {
    client.close()
  }
}
