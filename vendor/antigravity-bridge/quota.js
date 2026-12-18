/**
 * Per-account model quota reader using the official `agy /usage` command.
 * @module dsh-llm-antigravity-acp/quota
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
/**
 * Whether one window is the weekly (7-day) bucket. Upstream either names the
 * window `weekly` or encodes it in the bucket id (`gemini-weekly`, `3p-7d`), so
 * both fields are matched. A bucket upstream marked disabled is still the
 * weekly bucket; each caller decides what an inactive window means for it.
 * @param bucket - quota window.
 * @returns true when the bucket is the weekly window.
 */
export function isWeeklyBucket(bucket) {
    return /week|7d/i.test(`${bucket.window} ${bucket.id}`);
}
/**
 * Parse `agy -p /usage --output-format json` output.
 * @param stdout - command stdout.
 * @returns the quota groups.
 */
export function parseUsage(stdout) {
    const parsed = JSON.parse(stdout);
    const groups = parsed.command?.data?.groups;
    if (!Array.isArray(groups))
        throw new Error('agy /usage returned no quota groups');
    return groups.map((raw) => {
        const group = raw;
        const name = String(group.name ?? '');
        const lower = name.toLowerCase();
        const kind = lower.includes('argon')
            ? 'argon'
            : (lower.includes('claude') || lower.includes('gpt') || lower.includes('3p') ? 'claude' : 'gemini');
        return {
            kind,
            name,
            description: String(group.description ?? ''),
            buckets: (Array.isArray(group.buckets) ? group.buckets : []).map((b) => {
                const bucket = b;
                return {
                    id: String(bucket.id ?? ''),
                    name: String(bucket.name ?? ''),
                    window: String(bucket.window ?? ''),
                    remainingFraction: typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : 0,
                    resetTime: String(bucket.reset_time ?? ''),
                    ...(bucket.disabled === true ? { disabled: true } : {}),
                };
            }),
        };
    });
}
/**
 * Pick the quota group that serves one model family.
 * Checks dedicated Argon groups first (`gemini-4-argon` on Pro), then falls
 * back to Gemini (shared pool on Ultra) or Claude/GPT.
 * @param groups - quota groups.
 * @param model - model family id.
 * @returns the matching group.
 */
export function groupForModel(groups, model) {
    const lower = model.toLowerCase();
    if (lower.includes('argon')) {
        const argonGroup = groups.find(g => g.kind === 'argon' || (/\bargon\b/i.test(g.name) && g.kind !== 'gemini'));
        if (argonGroup !== undefined)
            return argonGroup;
        return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && !/claude|gpt|3p/i.test(g.name))) ?? groups[0];
    }
    const gemini = lower.includes('gemini');
    if (gemini) {
        return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && g.kind !== 'argon')) ?? groups[0];
    }
    return groups.find(g => g.kind === 'claude' || /claude|gpt|3p/i.test(g.name)) ?? groups[0];
}
/**
 * Quota family that governs one model id.
 * Argon keeps its own bucket on Pro, so it is not folded into `gemini` here.
 * @param model - model id.
 * @returns the family.
 */
export function quotaFamilyFor(model) {
    if (/argon/i.test(model))
        return 'argon';
    if (/claude|gpt|oss/i.test(model))
        return 'claude';
    return 'gemini';
}
/** Kind of one group, deriving it from the name when upstream omitted it. */
function groupKindOf(group) {
    return group.kind ?? (/argon/i.test(group.name) ? 'argon' : (/claude|gpt|3p/i.test(group.name) ? 'claude' : 'gemini'));
}
/**
 * Whether this account positively cannot serve Argon. Only evidence counts, so
 * a snapshot that reports no entitlements at all keeps the historic behaviour
 * of trusting the group list; a plan that lists its models, disables Argon by
 * name, or is a Pro/Free plan never borrows the Gemini pool for it.
 * @param snapshot - account snapshot.
 * @param model - requested model id.
 * @returns true when Argon is known to be unavailable.
 */
function argonUnavailable(snapshot, model) {
    if ((snapshot.disabledModels ?? []).some(entry => entry === model || /argon/i.test(entry)))
        return true;
    const entitled = snapshot.availableModels;
    if (Array.isArray(entitled) && entitled.length > 0 && !entitled.some(entry => entry.id === model || /argon/i.test(entry.id)))
        return true;
    const tier = snapshot.subscriptionTier;
    return tier === 'PRO' || tier === 'FREE';
}
/**
 * Resolve the windows that govern one model on one account.
 *
 * The families do not fall back into each other: a missing Argon bucket on a
 * Pro plan is reported as `model-not-entitled` instead of borrowing the Gemini
 * pool, which is what made an untouched Pro plan read as 100% Argon capacity.
 * Ultra shares one pool between Argon and Gemini, and upstream flags that with
 * `argonSharedWithGemini`, so only that case reuses the Gemini windows.
 * @param snapshot - account snapshot.
 * @param model - requested model id.
 * @returns the focus, including the group when the account may spend the model.
 */
export function resolveModelQuota(snapshot, model) {
    const groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
    const family = quotaFamilyFor(model);
    const pick = (kind) => groups.find(group => groupKindOf(group) === kind);
    if (family === 'argon') {
        const argon = pick('argon');
        if (argon !== undefined)
            return { model, family, entitled: true, group: argon };
        const gemini = pick('gemini');
        const shared = snapshot.argonSharedWithGemini === true || snapshot.subscriptionTier === 'ULTRA' || snapshot.subscriptionTier === 'ENTERPRISE';
        if (gemini !== undefined && (shared || !argonUnavailable(snapshot, model))) {
            return { model, family, entitled: true, group: gemini };
        }
        return {
            model,
            family,
            entitled: false,
            reason: argonUnavailable(snapshot, model) ? 'model-not-entitled' : 'no-groups',
        };
    }
    if (family === 'claude') {
        const claude = pick('claude');
        return claude !== undefined
            ? { model, family, entitled: true, group: claude }
            : { model, family, entitled: false, reason: 'no-groups' };
    }
    const gemini = pick('gemini') ?? (snapshot.argonSharedWithGemini === true || snapshot.subscriptionTier === 'ULTRA' || snapshot.subscriptionTier === 'ENTERPRISE' ? pick('argon') : undefined);
    return gemini !== undefined
        ? { model, family, entitled: true, group: gemini }
        : { model, family, entitled: false, reason: 'no-groups' };
}
/**
 * Cached quota reader. Every account keeps its own cache entry and in-flight
 * request so one account's windows and entitlements never bleed into another.
 */
export class QuotaReader {
    binary;
    run;
    ttlMs;
    cacheFile;
    onSnapshot;
    retryDelayMs;
    cached = new Map();
    failed = new Map();
    inflight = new Map();
    supportsUsageSubcommand = true;
    /**
     * @param binary - resolves the official agy executable.
     * @param run - helper command runner.
     * @param ttlMs - cache lifetime.
     * @param options - optional disk persistence path and snapshot callback.
     */
    constructor(binary, run, ttlMs, options = {}) {
        this.binary = binary;
        this.run = run;
        this.ttlMs = ttlMs;
        this.cacheFile = options.cacheFile;
        this.onSnapshot = options.onSnapshot;
        this.retryDelayMs = options.retryDelayMs ?? 1_500;
        this.loadDiskCache();
    }
    /** Load last-known non-secret quota snapshots from disk so UI renders immediately after restart/HMR. */
    loadDiskCache() {
        if (!this.cacheFile || !existsSync(this.cacheFile))
            return;
        try {
            const raw = JSON.parse(readFileSync(this.cacheFile, 'utf8'));
            const accounts = raw?.accounts;
            if (!accounts || typeof accounts !== 'object')
                return;
            for (const [accountId, entry] of Object.entries(accounts)) {
                if (!entry || typeof entry !== 'object')
                    continue;
                const snap = entry;
                if (snap.status !== 'ok' || !Array.isArray(snap.groups) || typeof snap.updatedAt !== 'string')
                    continue;
                const at = Date.parse(snap.updatedAt);
                this.cached.set(accountId, {
                    snapshot: {
                        status: 'ok',
                        updatedAt: snap.updatedAt,
                        groups: snap.groups,
                    },
                    at: Number.isFinite(at) ? at : 0,
                });
            }
        }
        catch { /* best-effort cache load */ }
    }
    saveDiskCache() {
        if (!this.cacheFile)
            return;
        try {
            const accounts = {};
            for (const [accountId, entry] of this.cached.entries()) {
                if (entry.snapshot.status === 'ok') {
                    accounts[accountId] = {
                        status: 'ok',
                        updatedAt: entry.snapshot.updatedAt,
                        groups: entry.snapshot.groups,
                    };
                }
            }
            mkdirSync(dirname(this.cacheFile), { recursive: true });
            const tmp = `${this.cacheFile}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmp, JSON.stringify({ version: 1, accounts }, null, 2) + '\n', 'utf8');
            renameSync(tmp, this.cacheFile);
        }
        catch { /* best-effort cache save */ }
    }
    /**
     * Return the cached snapshot of one account without triggering I/O.
     * @param accountId - account key.
     * @returns cached snapshot, if any.
     */
    peekFor(accountId) {
        return this.cached.get(accountId)?.snapshot;
    }
    /**
     * Return the cached snapshot only when it is still within `ttlMs`.
     * @param accountId - account key.
     * @param now - clock injection.
     */
    peekFreshFor(accountId, now = Date.now()) {
        const hit = this.cached.get(accountId);
        if (hit === undefined || now - hit.at >= this.ttlMs)
            return undefined;
        return hit.snapshot;
    }
    /** Start or join a deduplicated fetch for `accountId`. */
    startFetch(accountId, env) {
        const running = this.inflight.get(accountId);
        if (running !== undefined)
            return running;
        const pending = this.fetch(accountId, env).finally(() => {
            if (this.inflight.get(accountId) === pending)
                this.inflight.delete(accountId);
        });
        this.inflight.set(accountId, pending);
        return pending;
    }
    /**
     * Read the quota and entitlement snapshot of one account.
     * Uses stale-while-revalidate when `!force`: returns any cached snapshot
     * immediately and refreshes in the background once past `ttlMs`, so UI
     * never blocks waiting for `agy -p /usage` after initial warm-up.
     * @param accountId - account the snapshot belongs to.
     * @param env - environment that selects that account's credential store.
     * @param force - bypass the cache and wait for a live read.
     * @returns the snapshot; failures resolve as `status: 'error'`.
     */
    async readFor(accountId, env, force = false) {
        const now = Date.now();
        const hit = this.cached.get(accountId);
        if (!force && hit !== undefined && now - hit.at < this.ttlMs)
            return hit.snapshot;
        const failHit = this.failed.get(accountId);
        const failTtlMs = Math.min(30_000, this.ttlMs);
        if (!force && hit !== undefined) {
            if (failHit === undefined || now - failHit.at >= failTtlMs) {
                void this.startFetch(accountId, env).catch(() => undefined);
            }
            return hit.snapshot;
        }
        if (!force && failHit !== undefined && now - failHit.at < failTtlMs)
            return failHit.snapshot;
        if (!force) {
            const running = this.inflight.get(accountId);
            if (running !== undefined)
                return running;
        }
        const pending = this.fetch(accountId, env).finally(() => {
            if (this.inflight.get(accountId) === pending)
                this.inflight.delete(accountId);
        });
        this.inflight.set(accountId, pending);
        return pending;
    }
    /** Forget every cached snapshot, for example after the account list changed. */
    clear() {
        this.cached.clear();
        this.failed.clear();
    }
    async fetch(accountId, env) {
        // Block browser popups without overriding DISPLAY/WAYLAND_DISPLAY/SSH_CONNECTION/CI:
        // setting SSH_CONNECTION switches agy's composite_token_storage away from OS keyring
        // to empty file storage, and clearing DISPLAY stalls GNOME/XFCE keyring access.
        const nonBrowserEnv = {
            ...env,
            NO_BROWSER: '1',
            ...(process.platform === 'win32' ? {} : { BROWSER: '/bin/false' }),
        };
        let lastError;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                let result;
                let usedSubcommand = false;
                if (this.supportsUsageSubcommand) {
                    usedSubcommand = true;
                    result = await this.run([this.binary(), 'usage', '--json'], 25_000, nonBrowserEnv);
                    if (result.code !== 0) {
                        const errText = String(result.stderr || result.stdout || '');
                        if (/unexpected argument\s+["']?usage["']?|unknown\s+(?:sub)?command.*usage|flag provided but not defined/i.test(errText)) {
                            // Older agy (1.5.x) lacks the native `agy usage --json` subcommand; remember and fall back.
                            this.supportsUsageSubcommand = false;
                            usedSubcommand = false;
                            result = await this.run([this.binary(), '-p', '/usage', '--output-format', 'json'], 25_000, nonBrowserEnv);
                        }
                    }
                }
                else {
                    result = await this.run([this.binary(), '-p', '/usage', '--output-format', 'json'], 25_000, nonBrowserEnv);
                }
                if (result.code !== 0) {
                    const firstLine = String(result.stderr || '').trim().split(/\r?\n/).find(l => l.trim().length > 0);
                    const detail = firstLine ? `: ${firstLine.slice(0, 180)}` : '';
                    const err = new Error(`agy ${usedSubcommand ? 'usage' : '/usage'} failed (${result.code === null ? 'no exit code' : `exit ${result.code}`})${detail}`);
                    if (/please sign in|not logged in|authentication required/i.test(String(result.stderr || ''))) {
                        lastError = err;
                        break;
                    }
                    throw err;
                }
                const snapshot = {
                    status: 'ok',
                    updatedAt: new Date().toISOString(),
                    groups: parseUsage(result.stdout),
                };
                this.failed.delete(accountId);
                this.cached.set(accountId, { snapshot, at: Date.now() });
                this.saveDiskCache();
                try {
                    this.onSnapshot?.(accountId, snapshot);
                }
                catch { /* best-effort listener */ }
                return snapshot;
            }
            catch (error) {
                lastError = error;
                if (attempt === 0 && this.retryDelayMs > 0) {
                    await new Promise(resolve => {
                        const t = setTimeout(resolve, this.retryDelayMs);
                        t.unref?.();
                    });
                }
            }
        }
        const prior = this.cached.get(accountId)?.snapshot;
        const snapshot = {
            status: 'error',
            updatedAt: prior?.updatedAt ?? new Date().toISOString(),
            groups: prior?.groups ?? [],
            error: lastError instanceof Error ? lastError.message : String(lastError),
        };
        this.failed.set(accountId, { snapshot, at: Date.now() });
        return snapshot;
    }
}
