/**
 * Standalone `PreToolUse` / `PostInvocation` command hook executed by `agy` in `engineMode: 'hybrid'`.
 *
 * Reads the hook payload JSON from stdin, posts it to the local DSH loopback
 * hook endpoint declared in `./hook-bridge.json` (adjacent to `hooks.json`),
 * and writes the returned hook decision JSON to stdout.
 *
 * Zero external dependencies so it runs under any Node 18+ or Electron-as-Node binary.
 */

import { readFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function isPostInvocation(raw) {
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && parsed.hookEventName === 'PostInvocation'
  } catch {
    return false
  }
}

function postJson(url, token, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(body, 'utf8')
    const req = http.request(url, {
      method: 'POST',
      timeout: 0,
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        authorization: `Bearer ${token}`,
      },
    }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const status = res.statusCode ?? 0
        resolve({ ok: status >= 200 && status < 300, status, text: Buffer.concat(chunks).toString('utf8') })
      })
      res.on('error', reject)
    })
    req.setTimeout(0)
    req.on('error', reject)
    req.end(payload)
  })
}

let rawInput = ''

async function main() {
  rawInput = await readStdin()
  const postInv = isPostInvocation(rawInput)
  const cfgPath = process.env.DSH_HOOK_BRIDGE_CONFIG || join(process.cwd(), 'hook-bridge.json')
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  const res = await postJson(cfg.url, cfg.token, rawInput)
  if (!res.ok) {
    process.stdout.write(postInv
      ? '{}'
      : JSON.stringify({
          decision: 'deny',
          reason: `DSH hook bridge HTTP ${res.status}: ${res.text.slice(0, 300)}`,
        }))
    return
  }
  process.stdout.write(res.text)
}

main().catch((err) => {
  process.stdout.write(isPostInvocation(rawInput)
    ? '{}'
    : JSON.stringify({
        decision: 'deny',
        reason: `DSH hook error: ${err instanceof Error ? err.message : String(err)}`,
      }))
})
