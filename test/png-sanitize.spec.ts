import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { MessageId, type Message } from '@deepseek-ai/dsh-llm'
import { resolveImages, sanitizeImageBytes, sanitizePngBytes } from '../src/translate/resolved.js'
import { CodexWebSocketPool, mapCodexWebSocketErrorEvent } from '../src/providers/codex-websocket.js'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function makeChunk(type: string, payload: Buffer, corruptCrc = false): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(payload.length, 0)
  const crcBuf = Buffer.alloc(4)
  const sum = crc32(Buffer.concat([typeBuf, payload]))
  crcBuf.writeUInt32BE(corruptCrc ? ((sum ^ 0xdeadbeef) >>> 0) : sum, 0)
  return Buffer.concat([lenBuf, typeBuf, payload, crcBuf])
}

function buildValid1x1Png(): { ihdr: Buffer; idat: Buffer; iend: Buffer; full: Buffer } {
  // 1x1 RGB 8-bit PNG: width=1, height=1, bitDepth=8, colorType=2
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(1, 0)
  ihdrData.writeUInt32BE(1, 4)
  ihdrData[8] = 8
  ihdrData[9] = 2
  const ihdr = makeChunk('IHDR', ihdrData)
  // 1 scanline: filter byte 0 + RGB (255, 0, 0)
  const idat = makeChunk('IDAT', deflateSync(Buffer.from([0x00, 0xff, 0x00, 0x00])))
  const iend = makeChunk('IEND', Buffer.alloc(0))
  return { ihdr, idat, iend, full: Buffer.concat([PNG_SIG, ihdr, idat, iend]) }
}

test('sanitizePngBytes fast-paths valid PNGs and non-PNG buffers untouched', () => {
  const { full } = buildValid1x1Png()
  const ok = sanitizePngBytes(full)
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.repaired, false)
    assert.equal(ok.data, full)
  }

  const synthetic = Buffer.from('not-a-png')
  const passthrough = sanitizePngBytes(synthetic)
  assert.equal(passthrough.ok, true)
  if (passthrough.ok) {
    assert.equal(passthrough.repaired, false)
    assert.equal(passthrough.data, synthetic)
  }
})

test('sanitizePngBytes repairs draw.io-style PNGs with bad-CRC zTXt and truncated IEND', () => {
  const { ihdr, idat, full } = buildValid1x1Png()
  const badZtxt = makeChunk('zTXt', Buffer.from('mxfile\0\0corrupt-metadata'), true)
  const truncatedIend = Buffer.from([0x00, 0x00, 0x00, 0x00])
  const brokenDrawioPng = Buffer.concat([PNG_SIG, ihdr, badZtxt, idat, truncatedIend])

  const repaired = sanitizePngBytes(brokenDrawioPng)
  assert.equal(repaired.ok, true)
  if (repaired.ok) {
    assert.equal(repaired.repaired, true)
    assert.deepEqual(repaired.data, full)
    // Second pass must fast-path as 100% valid
    const verified = sanitizePngBytes(repaired.data)
    assert.equal(verified.ok, true)
    if (verified.ok) assert.equal(verified.repaired, false)
  }
})

test('resolveImages repairs malformed draw.io PNG in-place and degrades genuinely undecodable PNG without bricking session', async () => {
  const { ihdr, idat, full } = buildValid1x1Png()
  const badZtxt = makeChunk('zTXt', Buffer.from('mxfile\0\0bad'), true)
  const repairable = Buffer.concat([PNG_SIG, ihdr, badZtxt, idat, Buffer.from([0, 0, 0, 0])])
  const truncatedIdat = Buffer.concat([PNG_SIG, ihdr, makeChunk('IDAT', Buffer.from([0x78, 0x9c, 0x01]))])

  const store = {
    readImage: async (ref: { attachmentId: string }) => ({
      ref,
      data: ref.attachmentId === 'repairable' ? repairable : truncatedIdat,
    }),
  }

  const messages: Message[] = [
    {
      id: MessageId('m1'),
      role: 'tool',
      toolCallId: 'call-1',
      source: { kind: 'tool', callId: 'call-1' },
      content: [
        { type: 'image', attachment: { attachmentId: AttachmentId('repairable'), mediaType: 'image/png', bytes: repairable.length, width: 1, height: 1, name: 'diagram.drawio.png' } },
        { type: 'image', attachment: { attachmentId: AttachmentId('corrupt'), mediaType: 'image/png', bytes: truncatedIdat.length, width: 1, height: 1, name: 'broken.png' } },
      ],
    },
  ]

  const resolved = await resolveImages(messages, store as never)
  const parts = resolved[0]!.content
  assert.equal(parts[0]?.type, 'image')
  if (parts[0]?.type === 'image') {
    assert.equal(parts[0].dataBase64, full.toString('base64'))
  }
  assert.equal(parts[1]?.type, 'text')
  assert.equal(parts[2]?.type, 'text')
  if (parts[2]?.type === 'text') {
    assert.match(parts[2].text, /image omitted: unreadable image \(broken\.png\)/)
  }
})

test('sanitizeImageBytes and resolveImages protect sessions against truncated JPEG/WebP, 0-byte, and ENOENT attachments', async () => {
  assert.equal(sanitizeImageBytes(Buffer.alloc(0)).ok, false)
  // Truncated JPEG missing FF D9 EOI
  assert.equal(sanitizeImageBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1])).ok, false)
  // Valid minimal JPEG with FF D9 EOI
  assert.equal(sanitizeImageBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0xff, 0xd9])).ok, true)
  // Truncated WebP (declared RIFF size 500, actual 16)
  const badWebp = Buffer.alloc(16)
  badWebp.write('RIFF', 0, 'ascii')
  badWebp.writeUInt32LE(500, 4)
  badWebp.write('WEBP', 8, 'ascii')
  assert.equal(sanitizeImageBytes(badWebp).ok, false)

  const missingStore = {
    readImage: async () => { throw new Error('ENOENT: attachment missing on disk') },
  }
  const messages: Message[] = [{
    id: MessageId('m-missing'),
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'image', attachment: { attachmentId: AttachmentId('gone'), mediaType: 'image/png', bytes: 100, width: 10, height: 10, name: 'gone.png' } }],
  }]
  const resolved = await resolveImages(messages, missingStore as never)
  assert.equal(resolved[0]!.content[0]?.type, 'text')
  if (resolved[0]!.content[0]?.type === 'text') {
    assert.match(resolved[0]!.content[0].text, /image omitted: failed to read attachment \(gone\.png\)/)
  }
})

test('CodexWebSocketPool.clearAccount detaches active inUse streams without mid-turn abort and closes on release', async () => {
  const closedReasons: string[] = []
  const pool = new CodexWebSocketPool({
    createSocket: () => {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
      const sock = {
        readyState: 1,
        send: () => {},
        close: (_code?: number, reason?: string) => {
          sock.readyState = 3
          closedReasons.push(reason ?? '')
          for (const fn of listeners.get('close') ?? []) fn({ code: _code ?? 1000, reason: reason ?? '' })
        },
        addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set())
          listeners.get(type)!.add(fn)
          if (type === 'open') queueMicrotask(() => fn({}))
        },
        removeEventListener: (type: string, fn: (...args: unknown[]) => void) => {
          listeners.get(type)?.delete(fn)
        },
      }
      return sock as never
    },
  })

  const lease = await pool.acquire({
    accountKey: 'acct-1',
    sessionId: 'sess-1',
    accountId: 'acc-1',
    accessToken: 'tok-1',
    proxyGeneration: 0,
    url: 'wss://example.invalid',
    headers: {},
  })
  // Catalog refresh / clearAccount while turn is actively streaming
  pool.clearAccount('acct-1')
  assert.equal(lease.socket.readyState, 1, 'active in-flight stream must stay open during clearAccount')
  assert.equal(closedReasons.length, 0)
  // Once turn completes, release closes the detached socket so it is never reused
  lease.release(true)
  assert.equal(lease.socket.readyState, 3, 'detached socket closes immediately on release')
  assert.equal(closedReasons.length, 1)

  const err = mapCodexWebSocketErrorEvent({
    type: 'response.failed',
    response: { error: { code: 'server_error', message: 'input_image image_url could not parse image: unexpected end of file' } },
  } as never, false, false) as { code?: string }
  assert.equal(err.code, 'HTTP_400')
})
