/**
 * Standalone `PreToolUse` command hook executed by `agy` in `engineMode: 'hybrid'`.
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

async function main() {
  const raw = await readStdin()
  const cfgPath = process.env.DSH_HOOK_BRIDGE_CONFIG || join(process.cwd(), 'hook-bridge.json')
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.token}`,
    },
    body: raw,
  })
  const text = await res.text()
  if (!res.ok) {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: `DSH hook bridge HTTP ${res.status}: ${text.slice(0, 300)}`,
    }))
    return
  }
  process.stdout.write(text)
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({
    decision: 'deny',
    reason: `DSH hook error: ${err instanceof Error ? err.message : String(err)}`,
  }))
})
