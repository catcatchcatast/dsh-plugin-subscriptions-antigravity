// 变更追溯：CHG-20261126-152200-quota-epoch-92b178e0；零时间戳不表示额度到期。
// 变更追溯：CHG-20261124-152158-preview-parity-2fdd82c1；记录：.codex/doc/change-history/CHG-20261124-152158-preview-parity-2fdd82c1.md
// 变更追溯：CHG-20261124-145318-quota-models-47c9e254；记录：.codex/doc/change-history/CHG-20261124-145318-quota-models-47c9e254.md
// 变更追溯：CHG-20261124-113809-agy-shell-c58464c9；记录：.codex/doc/change-history/CHG-20261124-113809-agy-shell-c58464c9.md
import { useCallback, useEffect, useState } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
import type { AntigravityQuota, AntigravityStatus } from '../antigravity-bridge.js'
import { antigravityResetTime, antigravityUsedPercent, antigravityWindowLabel, AntigravityQuotaSummary } from './AntigravityQuotaSummary.js'
import type { SubscriptionsKey } from './locales.js'
import { ProviderRefreshButton } from './ProviderRefreshButton.js'
import { QuotaDetailNote, QuotaDetailRow } from './QuotaDetailTable.js'
import { UsageFreshness } from './quota-display.js'
import { callSubscriptionsAuth, resolveRpcOwnerScope } from './subscriptions-rpc.js'
import type { QuotaDisplayMode } from './usage-badge-preferences.js'

type Translate = (key: SubscriptionsKey, params?: Record<string, unknown>) => string
type Rpc = ConnectionHandle['rpc']
type QuotaGroup = AntigravityQuota['groups'][number]
type QuotaBucket = QuotaGroup['buckets'][number]

function detailPeriod(bucket: QuotaBucket): 'short' | 'weekly' | 'other' {
  const label = `${bucket.window} ${bucket.id} ${bucket.name}`
  if (/week|7d/i.test(label)) return 'weekly'
  if (/5[\s_-]*h|five[\s_-]*hour/i.test(label)) return 'short'
  return 'other'
}

function detailGroupName(group: QuotaGroup): string {
  if (group.kind === 'argon' || /argon/i.test(group.name)) return 'Gemini 4 Argon'
  if (group.kind === 'claude' || /claude|gpt|3p/i.test(group.name)) return 'Claude/GPT'
  if (/gemini/i.test(group.name)) return 'Gemini'
  return group.name
}

export function useAntigravityStatus(rpc: Rpc | undefined) {
  const [status, setStatus] = useState<AntigravityStatus>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!rpc) return
    let current = true
    void callSubscriptionsAuth<AntigravityStatus>(rpc, 'antigravityStatus', {}).then(value => {
      if (current) { setStatus(value); setError(undefined) }
    }, (failure: Error) => { if (current) setError(failure.message) })
    return () => { current = false }
  }, [rpc])
  return { status, error }
}

// 变更追溯：CHG-20261124-154130-quota-prefetch-d570c33d；按属主连接预读，关闭弹层不丢失快照。
export const BRIDGE_QUOTA_INTERVAL = 15 * 60_000
interface AccountSnapshot { quota?: AntigravityQuota; error?: string; loading: boolean }
interface BridgeClientCache {
  status?: AntigravityStatus
  accounts: Map<string, AccountSnapshot>
  byModel: Map<string, AntigravityQuota>
}
const bridgeClientCaches = new WeakMap<Rpc, Map<string, BridgeClientCache>>()
const BRIDGE_STORAGE_PREFIX = 'dsh:subscriptions:antigravity-quota:v1:'
function loadPersistedBridgeCache(host: string): BridgeClientCache | undefined {
  try {
    const storage = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined
    const raw = storage?.getItem(BRIDGE_STORAGE_PREFIX + host)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as {
      status?: AntigravityStatus
      accounts?: [string, AntigravityQuota][]
      byModel?: [string, AntigravityQuota][]
    }
    const accounts = new Map<string, AccountSnapshot>()
    if (Array.isArray(parsed.accounts)) {
      for (const [id, quota] of parsed.accounts) {
        if (typeof id === 'string' && quota && Array.isArray(quota.groups) && quota.groups.length > 0) {
          accounts.set(id, { quota, loading: false })
        }
      }
    }
    const byModel = new Map<string, AntigravityQuota>()
    if (Array.isArray(parsed.byModel)) {
      for (const [model, quota] of parsed.byModel) {
        if (typeof model === 'string' && quota && Array.isArray(quota.groups) && quota.groups.length > 0) {
          byModel.set(model, quota)
        }
      }
    }
    if (!parsed.status && accounts.size === 0 && byModel.size === 0) return undefined
    return { ...(parsed.status && { status: parsed.status }), accounts, byModel }
  } catch {
    return undefined
  }
}
function persistBridgeCache(host: string, cache: BridgeClientCache): void {
  try {
    const storage = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined
    if (!storage) return
    const accounts: [string, AntigravityQuota][] = []
    for (const [id, snap] of cache.accounts.entries()) {
      if (snap.quota && snap.quota.groups.length > 0) accounts.push([id, snap.quota])
    }
    const byModel: [string, AntigravityQuota][] = []
    for (const [model, quota] of cache.byModel.entries()) {
      if (quota.groups.length > 0) byModel.push([model, quota])
    }
    const status = cache.status
      ? {
          ...cache.status,
          error: undefined,
          accounts: cache.status.accounts.map(a => ({ ...a, error: undefined })),
        }
      : undefined
    storage.setItem(BRIDGE_STORAGE_PREFIX + host, JSON.stringify({
      ...(status && { status }),
      accounts,
      byModel,
    }))
  } catch { /* best-effort browser cache */ }
}
function bridgeCacheOf(rpc: Rpc, create: true): BridgeClientCache
function bridgeCacheOf(rpc: Rpc, create?: false): BridgeClientCache | undefined
function bridgeCacheOf(rpc: Rpc, create = false): BridgeClientCache | undefined {
  const { root, host } = resolveRpcOwnerScope(rpc)
  let byHost = bridgeClientCaches.get(root)
  if (!byHost) {
    if (!create) {
      const persisted = loadPersistedBridgeCache(host)
      if (!persisted) return undefined
      byHost = new Map([[host, persisted]])
      bridgeClientCaches.set(root, byHost)
      return persisted
    }
    byHost = new Map()
    bridgeClientCaches.set(root, byHost)
  }
  let entry = byHost.get(host)
  if (!entry) {
    const persisted = loadPersistedBridgeCache(host)
    if (persisted) {
      entry = persisted
      byHost.set(host, entry)
    } else if (create) {
      entry = { accounts: new Map(), byModel: new Map() }
      byHost.set(host, entry)
    }
  }
  return entry
}
export function readBridgeModelQuotaCache(rpc: Rpc | undefined, model: string | undefined): AntigravityQuota | undefined {
  if (!rpc || !model) return undefined
  return bridgeCacheOf(rpc)?.byModel.get(model)
}
export function writeBridgeModelQuotaCache(rpc: Rpc, model: string, quota: AntigravityQuota): void {
  const { host } = resolveRpcOwnerScope(rpc)
  const cache = bridgeCacheOf(rpc, true)
  cache.byModel.set(model, quota)
  persistBridgeCache(host, cache)
}
export function useBridgeQuotaPrefetch(rpc: Rpc | undefined) {
  const [result, setResult] = useState<{ rpc: Rpc; status?: AntigravityStatus; error?: string; accounts: Map<string, AccountSnapshot> } | undefined>(() => {
    if (!rpc) return undefined
    const cached = bridgeCacheOf(rpc)
    if (!cached || (!cached.status && cached.accounts.size === 0)) return undefined
    return { rpc, ...(cached.status && { status: cached.status }), accounts: new Map(cached.accounts) }
  })
  useEffect(() => {
    if (!rpc) return
    const owner = rpc
    const shared = bridgeCacheOf(owner, true)
    const abort = new AbortController()
    const { signal } = abort
    let timer: ReturnType<typeof setTimeout>
    let status: AntigravityStatus | undefined = shared.status
    let accounts = new Map<string, AccountSnapshot>(shared.accounts)
    if (status || accounts.size > 0) {
      setResult({ rpc: owner, ...(status && { status }), accounts: new Map(accounts) })
    }
    async function poll() {
      try {
        const next = await callSubscriptionsAuth<AntigravityStatus>(owner, 'antigravityStatus', {}, signal)
        if (signal.aborted) return
        status = next
        shared.status = next
        accounts = new Map(next.accounts.map(({ id, enabled }) => {
          const prev = accounts.get(id)
          if (!enabled) return [id, { ...prev, loading: false }]
          return [id, prev ?? { loading: true }]
        }))
        shared.accounts = new Map(accounts)
        setResult({ rpc: owner, status: next, accounts: new Map(accounts) })
        await Promise.all(next.accounts.filter(({ enabled }) => enabled).map(async ({ id }) => {
          const prev = accounts.get(id)
          try {
            const quota = await callSubscriptionsAuth<AntigravityQuota>(owner, 'antigravityQuota', { accountId: id }, signal)
            if (quota.status === 'ok') {
              accounts.set(id, { quota, loading: false })
            } else {
              const retained = prev?.quota && prev.quota.groups.length > 0
                ? prev.quota
                : (quota.groups.length > 0 ? quota : undefined)
              accounts.set(id, { ...(retained && { quota: retained }), loading: false, error: quota.error ?? '' })
            }
          } catch (error) {
            accounts.set(id, { ...prev, loading: false, error: (error as Error).message })
          }
          shared.accounts = new Map(accounts)
          persistBridgeCache(resolveRpcOwnerScope(owner).host, shared)
          if (!signal.aborted) setResult({ rpc: owner, status: next, accounts: new Map(accounts) })
        }))
      } catch (error) {
        if (!signal.aborted) setResult({ rpc: owner, ...(status && { status }), error: (error as Error).message, accounts: new Map(accounts) })
      } finally {
        if (!signal.aborted) timer = setTimeout(() => { void poll() }, BRIDGE_QUOTA_INTERVAL)
      }
    }
    void poll()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [rpc])
  return result?.rpc === rpc ? result : undefined
}

export function antigravityStatusText(t: Translate, status: AntigravityStatus | undefined, error: string | undefined): string {
  if (error || status?.state === 'error') return t('antigravityStatusUnavailable')
  if (!status || status.state === 'starting') return t('checking')
  return status.accounts.length > 0
    ? t('antigravityStatusAccounts', { count: status.accounts.length })
    : t('antigravityStatusNoAccounts')
}

export function AntigravityUsage({ rpc, status, error, t, mode, refreshable, detailNow, snapshots }: {
  rpc: Rpc; status: AntigravityStatus | undefined; error: string | undefined; t: Translate; mode: QuotaDisplayMode; refreshable?: boolean; detailNow?: number; snapshots?: Map<string, AccountSnapshot> | undefined
}) {
  const failure = error || status?.error
  const hasAnyQuota = status?.accounts.some(a => (snapshots?.get(a.id)?.quota?.groups.length ?? 0) > 0) === true
  const showTopFailure = Boolean(failure) && (detailNow === undefined || !hasAnyQuota)
  return <>
    {showTopFailure && (detailNow === undefined ? <p role="status">{t('usageError', { message: failure })}</p>
      : <QuotaDetailNote><p role="status">{t('usageError', { message: failure })}</p></QuotaDetailNote>)}
    {status?.accounts.map(account => {
      const label = account.label.trim()
      const placeholder = !label || label === 'This Mac'
      const duplicate = status.accounts.some(other => other.id !== account.id && other.label.trim() === label)
      const detail = detailNow === undefined ? undefined : { now: detailNow,
        label: placeholder ? (status.accounts.length === 1 ? undefined : account.id) : duplicate ? `${label} · ${account.id}` : label,
        topFailure: showTopFailure ? failure : undefined,
      }
      return <AntigravityAccountUsage key={account.id} rpc={rpc} account={account} t={t} mode={mode} refreshable={refreshable === true} detail={detail} snapshot={snapshots?.get(account.id)} />
    })}
  </>
}

function AntigravityAccountUsage({ rpc, account, t, mode, refreshable, detail, snapshot }: {
  rpc: Rpc; account: AntigravityStatus['accounts'][number]; t: Translate; mode: QuotaDisplayMode; refreshable: boolean; snapshot: AccountSnapshot | undefined; detail: { now: number; label: string | undefined; topFailure?: string | undefined } | undefined
}) {
  const cachedAccount = bridgeCacheOf(rpc)?.accounts.get(account.id)
  const [settingsQuota, setQuota] = useState<AntigravityQuota | undefined>(() => cachedAccount?.quota)
  const [settingsError, setError] = useState<string>()
  const [settingsLoading, setLoading] = useState(() => cachedAccount?.quota === undefined)
  const load = useCallback(async (force: boolean, isCurrent: () => boolean) => {
    setLoading(true)
    try {
      const result = await callSubscriptionsAuth<AntigravityQuota>(rpc, 'antigravityQuota', { accountId: account.id, ...(force ? { force } : {}) })
      if (!isCurrent()) return
      if (result.status === 'ok') {
        const cache = bridgeCacheOf(rpc, true)
        cache.accounts.set(account.id, { quota: result, loading: false })
        persistBridgeCache(resolveRpcOwnerScope(rpc).host, cache)
        setQuota(result)
        setError(undefined)
      } else {
        if (result.groups.length > 0) {
          setQuota(prev => (prev && prev.groups.length > 0 ? prev : result))
        }
        setError(result.error ?? '')
      }
    } catch (failure) {
      if (isCurrent()) setError((failure as Error).message)
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [rpc, account.id])
  const isDetail = detail !== undefined
  useEffect(() => {
    let current = true
    if (!isDetail) void load(false, () => current)
    return () => { current = false }
  }, [load, isDetail])
  const quota = isDetail ? snapshot?.quota : settingsQuota
  const error = isDetail ? snapshot?.error : settingsError
  const loading = isDetail ? snapshot?.loading ?? true : settingsLoading
  const plan = quota?.subscriptionName ?? quota?.subscriptionTier ?? account.subscriptionName ?? account.subscriptionTier
  const fetchedAt = quota === undefined ? undefined : Date.parse(quota.updatedAt)
  const freshness = (!loading || quota) && <UsageFreshness t={t} compact={detail !== undefined} failed={error !== undefined} usage={quota && {
    supported: true, ...(fetchedAt === undefined ? {} : { fetchedAt }),
    windows: quota.groups.flatMap(group => group.buckets.filter(bucket => !bucket.disabled)
      .map(bucket => ({ kind: 'other' as const, usedPercent: antigravityUsedPercent(bucket) }))),
  }} />
  const hasQuotaRows = Boolean(quota?.groups.some(group => group.buckets.length > 0))
  const accountFailure = error || (!hasQuotaRows ? account.error : undefined)
  const showDetailError = Boolean(accountFailure) && accountFailure !== detail?.topFailure && !hasQuotaRows
  if (detail) return <>
    {detail.label ? <tr className="dsh-quota-account"><td colSpan={3}>
      {detail.label}{!account.enabled && <small>{` · ${t('antigravityAccountDisabled')}`}</small>}
    </td></tr> : !account.enabled && <QuotaDetailNote>{t('antigravityAccountDisabled')}</QuotaDetailNote>}
    {loading && !hasQuotaRows && <QuotaDetailNote>{t('usageLoading')}</QuotaDetailNote>}
    {showDetailError && <QuotaDetailNote><p role="status">{t('usageError', { message: accountFailure })}</p></QuotaDetailNote>}
    {quota?.groups.flatMap((group, groupIndex) => {
      const order = { short: 0, weekly: 1, other: 2 }
      return [...group.buckets].sort((a, b) => order[detailPeriod(a)] - order[detailPeriod(b)]).map(bucket => {
        const period = detailPeriod(bucket)
        const label = period === 'short' ? t('quotaDetailFiveHours') : period === 'weekly' ? t('usageWeekly') : antigravityWindowLabel(bucket, t)
        return <QuotaDetailRow key={`${groupIndex}:${bucket.id}`} label={`${detailGroupName(group)} · ${label}`}
          used={antigravityUsedPercent(bucket)} resetsAt={antigravityResetTime(bucket.resetTime)} inactive={bucket.disabled} mode={mode} now={detail.now} t={t} />
      })
    })}
    {(error !== undefined || (!loading && !hasQuotaRows && (account.enabled || quota !== undefined))) && freshness
      && <QuotaDetailNote>{freshness}</QuotaDetailNote>}
  </>
  return <div style={{ marginTop: 12, borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: 8 }}>
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <strong>{account.label || account.id}</strong>
      {plan && <span>{t('usagePlan', { plan })}</span>}
      {!account.enabled && <span>{t('antigravityAccountDisabled')}</span>}
      {refreshable && <ProviderRefreshButton label={t('usageRefresh')} disabled={loading}
        onClick={() => { void load(true, () => true) }} />}
    </div>
    {loading && !quota && <p>{t('usageLoading')}</p>}
    {error !== undefined && error !== '' && <p role="status">{t('usageError', { message: error })}</p>}
    {freshness}
    {quota && <AntigravityQuotaSummary groups={quota.groups} t={t} mode={mode} />}
  </div>
}
