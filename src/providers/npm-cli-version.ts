import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { proxiedFetch } from '../http.js'
import type { FetchFn } from './common.js'

/** Stable `major.minor.patch` only: prerelease and platform tags are not client versions. */
const STABLE_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/
/** Default timeout for public npm registry lookups (tolerates slow proxy handshakes). */
export const DEFAULT_NPM_VERSION_TIMEOUT_MS = 15_000
/** Retry cooldown after a failed npm lookup so transient startup blips recover quickly. */
const FAILED_LOOKUP_COOLDOWN_MS = 60_000

/**
 * Compare two stable `major.minor.patch` versions numerically.
 * @returns negative when `a` is older, positive when newer, 0 when equal.
 */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  const different = left.findIndex((part, index) => part !== right[index])
  return different === -1 ? 0 : left[different]! - right[different]!
}

/** Where a presented CLI version came from; shown in Settings so a stale one is visible. */
export type CliVersionSource = 'npm' | 'local' | 'fallback' | 'config'

/** The CLI version a route presents, and where it came from. */
export interface CliVersion {
  version: string
  source: CliVersionSource
}

export interface NpmCliVersionOptions {
  /** Registry metadata of the package's `latest` dist-tag; public, so never send credentials. */
  url: string
  /** Names the CLI in lookup errors. */
  label: string
  /**
   * The version served until a lookup succeeds, and the floor a looked-up
   * version may never go below. Read once, on first use, so a costly probe
   * (a local CLI's `--version`) never runs for an unused provider.
   */
  floor: () => CliVersion
  fetchFn?: FetchFn
  now?: () => number
  timeoutMs?: number
  /** Optional on-disk cache path persisting the highest resolved stable version across restarts. */
  cacheFile?: string
}

function readPersistedVersion(cacheFile: string | undefined, label: string): string | undefined {
  if (cacheFile === undefined || !existsSync(cacheFile)) return undefined
  try {
    const raw = JSON.parse(readFileSync(cacheFile, 'utf8')) as { versions?: Record<string, unknown> } | null
    const candidate = raw?.versions?.[label]
    return typeof candidate === 'string' && STABLE_VERSION.test(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

function writePersistedVersion(cacheFile: string | undefined, label: string, version: string): void {
  if (cacheFile === undefined) return
  try {
    let existing: Record<string, string> = {}
    if (existsSync(cacheFile)) {
      try {
        const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as { versions?: Record<string, unknown> } | null
        if (parsed?.versions && typeof parsed.versions === 'object') {
          for (const [k, v] of Object.entries(parsed.versions)) {
            if (typeof v === 'string' && STABLE_VERSION.test(v)) existing[k] = v
          }
        }
      } catch { /* overwrite malformed cache */ }
    }
    if (existing[label] !== undefined && compareVersions(existing[label]!, version) >= 0) return
    existing[label] = version
    mkdirSync(dirname(cacheFile), { recursive: true })
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, versions: existing }, null, 2) + '\n', 'utf8')
    renameSync(tmp, cacheFile)
  } catch { /* best-effort cache persistence */ }
}

/**
 * Lazy, shared-per-plugin lookup of an official CLI's newest stable version
 * on npm. Subscription endpoints gate new models on the client version they
 * see, so presenting the released CLI's version keeps new models usable
 * without a plugin release for every CLI bump.
 */
export class NpmCliVersionCache {
  private presented: CliVersion | undefined
  /** Whether a lookup has finished yet, successfully or not. */
  private settled = false
  private expiresAt = 0
  private pending: Promise<string> | undefined
  private readonly fetchFn: FetchFn
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(private readonly options: NpmCliVersionOptions) {
    this.fetchFn = options.fetchFn ?? proxiedFetch
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? DEFAULT_NPM_VERSION_TIMEOUT_MS
  }

  /** A manual catalog refresh also checks for a newly released CLI. */
  invalidate(): void { this.expiresAt = 0 }

  resolve(): Promise<string> {
    if (this.pending !== undefined) return this.pending
    if (this.presented !== undefined && this.now() < this.expiresAt) return Promise.resolve(this.presented.version)
    this.pending = this.refresh().finally(() => { this.pending = undefined })
    return this.pending
  }

  /**
   * The version presented right now, without waiting on the registry;
   * undefined until the first lookup finishes, so a lookup still in flight
   * is never reported as a failed one.
   */
  current(): CliVersion | undefined {
    return this.settled ? this.presented : undefined
  }

  private initialFloor(): CliVersion {
    const base = this.options.floor()
    const persisted = readPersistedVersion(this.options.cacheFile, this.options.label)
    if (persisted !== undefined && compareVersions(persisted, base.version) > 0) {
      return { version: persisted, source: 'npm' }
    }
    return base
  }

  private async refresh(): Promise<string> {
    const current = (this.presented ??= this.initialFloor()).version
    const { url, label } = this.options
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const lookup = async (): Promise<string> => {
        const response = await this.fetchFn(url, {
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`${label} version lookup failed`)
        const payload: unknown = await response.json()
        const version = (payload as { version?: unknown } | null)?.version
        // Ignore prerelease/platform tags and malformed or regressed metadata.
        if (typeof version !== 'string' || !STABLE_VERSION.test(version)) {
          throw new Error(`Invalid stable ${label} version`)
        }
        if (compareVersions(version, current) < 0) throw new Error(`Older ${label} version`)
        return version
      }
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(`${label} version lookup timed out`))
        }, this.timeoutMs)
      })
      // Also bounded when an injected transport ignores cancellation.
      const resolved = await Promise.race([lookup(), timeout])
      this.presented = { version: resolved, source: 'npm' }
      writePersistedVersion(this.options.cacheFile, label, resolved)
      this.expiresAt = this.now() + 6 * 60 * 60_000
    } catch {
      // Retain last-known good (including disk-persisted high-water mark); on first use this is the floor.
      this.expiresAt = this.now() + FAILED_LOOKUP_COOLDOWN_MS
    } finally {
      clearTimeout(timer)
      this.settled = true
    }
    return this.presented.version
  }
}
