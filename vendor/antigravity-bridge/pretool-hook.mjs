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

let rawInput = ''

async function main() {
  rawInput = await readStdin()
  const postInv = isPostInvocation(rawInput)
  const cfgPath = process.env.DSH_HOOK_BRIDGE_CONFIG || join(process.cwd(), 'hook-bridge.json')
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.token}`,
    },
    body: rawInput,
  })
  const text = await res.text()
  if (!res.ok) {
    process.stdout.write(postInv
      ? '{}'
      : JSON.stringify({
          decision: 'deny',
          reason: `DSH hook bridge HTTP ${res.status}: ${text.slice(0, 300)}`,
        }))
    return
  }
  process.stdout.write(text)
}

main().catch((err) => {
  process.stdout.write(isPostInvocation(rawInput)
    ? '{}'
    : JSON.stringify({
        decision: 'deny',
        reason: `DSH hook error: ${err instanceof Error ? err.message : String(err)}`,
      }))
})
