/**
 * Read per-step model token usage, timing, and pre-send context estimates
 * written by `agy` into its local SQLite conversation store
 * (`$home/agy/conversations/<sessionId>.db`, tables `steps` and `gen_metadata`),
 * and evaluate the 5-dimensional shadow-degradation fingerprint.
 * @module dsh-llm-antigravity-acp/usage-db
 */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { AGENT_TOOL_PREFIX } from "./history.js";
let cachedDatabaseSync;
function loadDatabaseSync() {
    if (cachedDatabaseSync !== undefined)
        return cachedDatabaseSync ?? undefined;
    try {
        const req = createRequire(import.meta.url);
        const sqlite = req('node:sqlite');
        cachedDatabaseSync = typeof sqlite.DatabaseSync === 'function' ? sqlite.DatabaseSync : null;
    }
    catch {
        cachedDatabaseSync = null;
    }
    return cachedDatabaseSync ?? undefined;
}
/**
 * Resolve the SQLite conversation store directory under one Antigravity home.
 * @param home - isolated Antigravity home directory.
 * @returns absolute path to `agy/conversations`.
 */
export function conversationsDir(home) {
    return join(home, 'agy', 'conversations');
}
/**
 * Resolve the SQLite conversation DB path for one ACP session.
 * @param home - isolated Antigravity home directory.
 * @param sessionId - ACP session id.
 * @returns absolute path to `<sessionId>.db`.
 */
export function sessionDbPath(home, sessionId) {
    return join(conversationsDir(home), `${sessionId}.db`);
}
/**
 * Best-effort removal of one session's SQLite DB and WAL/SHM sidecars.
 * Transient file-lock errors (e.g. Windows handle release lag) are swallowed so
 * cleanup never disrupts callers; a later orphan sweep reaps any leftover file.
 * @param home - isolated Antigravity home directory.
 * @param sessionId - ACP session id.
 * @returns true when the primary `.db` file no longer exists on disk.
 */
export function removeSessionDbFiles(home, sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || /[/\\]/.test(sessionId))
        return false;
    const dbPath = sessionDbPath(home, sessionId);
    for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
            rmSync(candidate, { force: true });
        }
        catch { /* best-effort; Windows may briefly hold handle after closeSession */ }
    }
    return !existsSync(dbPath);
}
function safeStat(filePath) {
    try {
        return statSync(filePath);
    }
    catch {
        return undefined;
    }
}
/**
 * Remove orphan `agy/conversations/*.db` files (and dangling `-wal`/`-shm` sidecars)
 * that are neither in `keepSessionIds` nor modified within `minAgeMs`.
 * Checks both `.db` and `.db-wal` modification times so an active WAL writer is never pruned.
 * @param home - plugin-owned isolated Antigravity home directory.
 * @param keepSessionIds - active and persisted ACP session ids to preserve.
 * @param options - optional `{ minAgeMs, now }` overrides.
 * @returns count of removed DBs and reclaimed bytes.
 */
export function pruneOrphanConversationDbs(home, keepSessionIds, options = {}) {
    const dir = conversationsDir(home);
    if (!existsSync(dir))
        return { removed: 0, freedBytes: 0 };
    const now = options.now ?? Date.now();
    const minAgeMs = options.minAgeMs ?? 30 * 60_000;
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return { removed: 0, freedBytes: 0 };
    }
    let removed = 0;
    let freedBytes = 0;
    const remainingDbNames = new Set();
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.db'))
            continue;
        const sessionId = entry.name.slice(0, -3);
        const fullPath = join(dir, entry.name);
        if (sessionId.length === 0 || keepSessionIds.has(sessionId)) {
            remainingDbNames.add(entry.name);
            continue;
        }
        const st = safeStat(fullPath);
        if (st === undefined)
            continue;
        const walPath = `${fullPath}-wal`;
        const shmPath = `${fullPath}-shm`;
        const walSt = safeStat(walPath);
        const latestMtime = walSt !== undefined ? Math.max(st.mtimeMs, walSt.mtimeMs) : st.mtimeMs;
        if (now - latestMtime < minAgeMs) {
            remainingDbNames.add(entry.name);
            continue;
        }
        const shmSt = safeStat(shmPath);
        const bytesBefore = st.size + (walSt?.size ?? 0) + (shmSt?.size ?? 0);
        for (const candidate of [fullPath, walPath, shmPath]) {
            try {
                rmSync(candidate, { force: true });
            }
            catch { /* best-effort */ }
        }
        if (!existsSync(fullPath)) {
            removed += 1;
            freedBytes += bytesBefore;
        }
        else {
            remainingDbNames.add(entry.name);
        }
    }
    // Sweep dangling `-wal` / `-shm` sidecars whose parent `.db` is already gone.
    for (const entry of entries) {
        if (!entry.isFile())
            continue;
        let parentDbName;
        if (entry.name.endsWith('.db-wal'))
            parentDbName = entry.name.slice(0, -4);
        else if (entry.name.endsWith('.db-shm'))
            parentDbName = entry.name.slice(0, -4);
        if (parentDbName === undefined || remainingDbNames.has(parentDbName))
            continue;
        const fullPath = join(dir, entry.name);
        const st = safeStat(fullPath);
        if (st === undefined || now - st.mtimeMs < minAgeMs)
            continue;
        try {
            rmSync(fullPath, { force: true });
            if (!existsSync(fullPath))
                freedBytes += st.size;
        }
        catch { /* best-effort */ }
    }
    return { removed, freedBytes };
}
function readVarint(buf, offset) {
    let value = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
        const byte = buf[offset + i];
        if (byte === undefined)
            return undefined;
        value |= BigInt(byte & 0x7f) << shift;
        if ((byte & 0x80) === 0)
            return { value, next: offset + i + 1 };
        shift += 7n;
    }
    return undefined;
}
function toNonNegativeCount(raw) {
    const signed = BigInt.asIntN(64, raw);
    if (signed <= 0n)
        return 0;
    if (signed > BigInt(Number.MAX_SAFE_INTEGER))
        return Number.MAX_SAFE_INTEGER;
    return Number(signed);
}
/**
 * Walk the top-level fields of one Protobuf message, validating every tag, wire type and length
 * prefix and skipping fields the visitor does not consume.
 * @param buf - raw message bytes.
 * @param visit - per-field handler; `'stop'` ends the walk successfully, `'invalid'` rejects the blob.
 * @returns `false` when the blob is malformed, `true` when the walk completed or was stopped.
 */
function walkProtoFields(buf, visit) {
    let pos = 0;
    while (pos < buf.length) {
        const tag = readVarint(buf, pos);
        if (tag === undefined)
            return false;
        pos = tag.next;
        const field = Number(tag.value >> 3n);
        const wire = Number(tag.value & 7n);
        if (field <= 0)
            return false;
        let outcome;
        if (wire === 0) {
            const val = readVarint(buf, pos);
            if (val === undefined)
                return false;
            pos = val.next;
            outcome = visit({ field, wire: 0, value: val.value });
        }
        else if (wire === 2) {
            const len = readVarint(buf, pos);
            if (len === undefined)
                return false;
            const byteLen = Number(len.value);
            if (len.value < 0n || !Number.isSafeInteger(byteLen) || len.next + byteLen > buf.length)
                return false;
            const bytes = buf.subarray(len.next, len.next + byteLen);
            pos = len.next + byteLen;
            outcome = visit({ field, wire: 2, bytes });
        }
        else if (wire === 1 || wire === 5) {
            const width = wire === 1 ? 8 : 4;
            if (pos + width > buf.length)
                return false;
            pos += width;
            outcome = visit({ field, wire });
        }
        else {
            return false;
        }
        if (outcome === 'stop')
            return true;
        if (outcome === 'invalid')
            return false;
    }
    return true;
}
function parseModelUsageSubmessage(buf, target) {
    return walkProtoFields(buf, (entry) => {
        if (entry.wire !== 0)
            return 'next';
        const { field, value } = entry;
        const count = toNonNegativeCount(value);
        if (field === 1)
            target.modelEnum = count;
        else if (field === 2)
            target.inputTokens = count;
        else if (field === 3)
            target.outputTokens = count;
        else if (field === 4)
            target.cachedWriteTokens = count;
        else if (field === 5)
            target.cachedReadTokens = count;
        else if (field === 9)
            target.thoughtTokens = count;
        else if (field === 10)
            target.textOutTokens = count;
        return 'next';
    });
}
function parseSecondsAndNanos(buf, requirePositiveSeconds) {
    let seconds = 0;
    let nanos = 0;
    let sawSeconds = false;
    let sawAny = false;
    const ok = walkProtoFields(buf, (entry) => {
        if (entry.wire !== 0)
            return 'next';
        const { field, value } = entry;
        const num = toNonNegativeCount(value);
        if (field === 1) {
            seconds = num;
            sawSeconds = true;
            sawAny = true;
        }
        else if (field === 2) {
            nanos = num;
            sawAny = true;
        }
        return 'next';
    });
    if (!ok)
        return undefined;
    if (requirePositiveSeconds) {
        return sawSeconds && seconds > 0 ? seconds + nanos / 1_000_000_000 : undefined;
    }
    return sawAny ? seconds + nanos / 1_000_000_000 : 0;
}
function parseFirstField1Varint(buf) {
    let found;
    const ok = walkProtoFields(buf, (entry) => {
        if (entry.wire !== 0 || entry.field !== 1)
            return 'next';
        found = toNonNegativeCount(entry.value);
        return 'stop';
    });
    return ok ? found : undefined;
}
function parseChatStartCwmTokens(buf) {
    let cwm;
    const ok = walkProtoFields(buf, (entry) => {
        if (entry.wire !== 2 || entry.field !== 10)
            return 'next';
        const first = parseFirstField1Varint(entry.bytes);
        if (first === undefined)
            return 'next';
        cwm = first;
        return 'stop';
    });
    return ok ? cwm : undefined;
}
function parseGenChatSubmessage(buf) {
    let sawUsage = false;
    let chatModelEnum;
    let cwmEstTokens;
    let declaredToolCount = 0;
    let hasBridgeTool = false;
    let hasLazyMcpTool = false;
    let ttftSeconds = 0;
    let streamSeconds = 0;
    const stats = {
        inputTokens: 0,
        outputTokens: 0,
        cachedWriteTokens: 0,
        cachedReadTokens: 0,
        thoughtTokens: 0,
        textOutTokens: 0,
    };
    const ok = walkProtoFields(buf, (entry) => {
        if (entry.wire === 0) {
            if (entry.field === 3)
                chatModelEnum = toNonNegativeCount(entry.value);
            return 'next';
        }
        if (entry.wire !== 2)
            return 'next';
        const { field, bytes } = entry;
        if (field === 4) {
            if (!parseModelUsageSubmessage(bytes, stats))
                return 'invalid';
            sawUsage = true;
        }
        else if (field === 8) {
            const nameBytes = bytesField(bytes, 1);
            if (nameBytes !== undefined && nameBytes.length > 0) {
                const name = Buffer.from(nameBytes).toString('utf8');
                declaredToolCount++;
                if (name.startsWith(AGENT_TOOL_PREFIX))
                    hasBridgeTool = true;
                else if (name === 'call_mcp_tool')
                    hasLazyMcpTool = true;
            }
        }
        else if (field === 9) {
            const est = parseChatStartCwmTokens(bytes);
            if (est !== undefined && est > 0)
                cwmEstTokens = est;
        }
        else if (field === 11) {
            const dur = parseSecondsAndNanos(bytes, false);
            if (dur !== undefined)
                ttftSeconds = dur;
        }
        else if (field === 12) {
            const dur = parseSecondsAndNanos(bytes, false);
            if (dur !== undefined)
                streamSeconds = dur;
        }
        return 'next';
    });
    if (!ok)
        return undefined;
    if (!sawUsage && cwmEstTokens === undefined)
        return undefined;
    const modelEnum = stats.modelEnum ?? chatModelEnum;
    return {
        inputTokens: stats.inputTokens,
        outputTokens: stats.outputTokens,
        cachedWriteTokens: stats.cachedWriteTokens,
        cachedReadTokens: stats.cachedReadTokens,
        thoughtTokens: stats.thoughtTokens,
        textOutTokens: stats.textOutTokens,
        ...(modelEnum !== undefined ? { modelEnum } : {}),
        ...(cwmEstTokens !== undefined ? { cwmEstTokens } : {}),
        ...(declaredToolCount > 0 ? { declaredToolCount, hasBridgeTool, ...(hasLazyMcpTool ? { hasLazyMcpTool } : {}) } : {}),
        ttftSeconds,
        streamSeconds,
        wallSeconds: ttftSeconds + streamSeconds,
    };
}
/**
 * Decode full per-step token counts and timing (`f1`, `f6`, `f7`, `f9`) from `steps.metadata`.
 * @param metadata - raw Protobuf bytes from `steps.metadata`.
 * @returns decoded step metrics, or `undefined` if field `9` is absent or malformed.
 */
export function decodeStepMetadata(metadata) {
    let found = false;
    let startSec;
    let firstSec;
    let endSec;
    const stats = {
        inputTokens: 0,
        outputTokens: 0,
        cachedWriteTokens: 0,
        cachedReadTokens: 0,
        thoughtTokens: 0,
        textOutTokens: 0,
    };
    const ok = walkProtoFields(metadata, (entry) => {
        if (entry.wire !== 2)
            return 'next';
        const { field, bytes } = entry;
        if (field === 1)
            startSec = parseSecondsAndNanos(bytes, true);
        else if (field === 6)
            firstSec = parseSecondsAndNanos(bytes, true);
        else if (field === 7)
            endSec = parseSecondsAndNanos(bytes, true);
        else if (field === 9) {
            if (!parseModelUsageSubmessage(bytes, stats))
                return 'invalid';
            found = true;
        }
        return 'next';
    });
    if (!ok || !found)
        return undefined;
    const ttftSeconds = startSec !== undefined && firstSec !== undefined && firstSec >= startSec ? firstSec - startSec : 0;
    const streamSeconds = firstSec !== undefined && endSec !== undefined && endSec >= firstSec ? endSec - firstSec : 0;
    const wallSeconds = startSec !== undefined && endSec !== undefined && endSec >= startSec ? endSec - startSec : 0;
    return {
        inputTokens: stats.inputTokens,
        outputTokens: stats.outputTokens,
        cachedWriteTokens: stats.cachedWriteTokens,
        cachedReadTokens: stats.cachedReadTokens,
        thoughtTokens: stats.thoughtTokens,
        textOutTokens: stats.textOutTokens,
        ...(stats.modelEnum !== undefined ? { modelEnum: stats.modelEnum } : {}),
        ttftSeconds,
        streamSeconds,
        wallSeconds,
    };
}
/**
 * Decode real-time generation billing (`f1.4`), pre-send context estimate (`f1.9.10.1`),
 * and streaming durations (`f1.11`, `f1.12`) from a `gen_metadata.data` Protobuf blob.
 * Committed by `agy` immediately when model generation finishes, before MCP tool execution.
 * @param data - raw Protobuf bytes from `gen_metadata.data`.
 * @returns decoded generation record, or `undefined` when `f1` is absent or malformed.
 */
export function decodeGenMetadata(data) {
    let decoded;
    const ok = walkProtoFields(data, (entry) => {
        if (entry.wire !== 2 || entry.field !== 1)
            return 'next';
        decoded = parseGenChatSubmessage(entry.bytes);
        return 'next';
    });
    return ok ? decoded : undefined;
}
// 超时诊断只读当前会话的生成错误。CHG-20261126-204000-agy-idle-cause-92b178e0
function bytesField(buf, field) {
    if (!(buf instanceof Uint8Array))
        return undefined;
    let found;
    walkProtoFields(buf, entry => {
        if (entry.field !== field || entry.wire !== 2)
            return 'next';
        found = entry.bytes;
        return 'stop';
    });
    return found;
}
export function lastGenerationError(dbPath, sinceMs) {
    const Database = loadDatabaseSync();
    if (!Database || !existsSync(dbPath))
        return undefined;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const sql = [
                'SELECT step_type, metadata, error_details, CASE WHEN step_type = 17 THEN step_payload END AS notice',
                'FROM steps WHERE step_type = 17 OR (step_type = 15 AND status = 7) ORDER BY idx DESC',
            ].join(' ');
            const rows = db.prepare(sql).iterate();
            for (const row of rows) {
                const timestamp = bytesField(row.metadata, 1);
                const seconds = timestamp && parseSecondsAndNanos(timestamp, true);
                if (seconds === undefined)
                    continue;
                if (seconds * 1000 < sinceMs)
                    break;
                // agy 的 API 通知正文在 24.3.2，失败的模型步骤详情在 error_details.2。
                const isNotice = row.step_type === 17;
                const detail = isNotice
                    ? bytesField(bytesField(bytesField(row.notice, 24), 3), 2)
                    : bytesField(row.error_details, 2);
                if (!detail)
                    continue;
                const message = Buffer.from(detail).toString('utf8');
                if (isNotice && !/^API error \(attempt \d+\):/i.test(message))
                    continue;
                return message;
            }
        }
        finally {
            db.close();
        }
    }
    catch { /* Older agy versions may lack these diagnostic fields. */ }
    return undefined;
}
/**
 * Parse sanitized Google `VALIDATION_REQUIRED` (HTTP 403 PERMISSION_DENIED) metadata
 * from an `agy` `step_type = 17` `step_payload` buffer. Never returns sensitive `plt=`
 * sign-in tokens or raw `validation_url` strings.
 * @param payload - raw `step_payload` bytes from `steps`.
 * @returns structured non-secret diagnostic details, or undefined if unrelated.
 */
export function parseVerificationPayload(payload) {
    if (!(payload instanceof Uint8Array) || payload.length === 0)
        return undefined;
    const text = Buffer.from(payload).toString('utf8');
    const isValidation = /\bVALIDATION_REQUIRED\b/.test(text)
        || (/Verification Required/i.test(text) && /\b(?:PERMISSION_DENIED|403|Verify your account)\b/i.test(text));
    if (!isValidation)
        return undefined;
    const reason = /\bVALIDATION_REQUIRED\b/.test(text) ? 'VALIDATION_REQUIRED' : 'PERMISSION_DENIED';
    const domain = /"domain"\s*:\s*"([A-Za-z0-9.-]{3,120})"/.exec(text)?.[1] ?? 'cloudcode-pa.googleapis.com';
    const rawMsg = /"validation_error_message"\s*:\s*"([^"\r\n]{1,200})"/.exec(text)?.[1]
        ?? /(PERMISSION_DENIED\s*\(code\s*403\):\s*[^\r\n"\\]{1,200})/.exec(text)?.[1];
    const upstreamMessage = rawMsg !== undefined
        ? rawMsg.replace(/https?:\/\/\S+/gi, '').replace(/plt=[^\s&"\\]+/gi, 'plt=[REDACTED]').trim()
        : undefined;
    const learnMoreUrl = /"validation_learn_more_url"\s*:\s*"(https:\/\/support\.google\.com\/[^"\s\\]{1,200})"/.exec(text)?.[1];
    const traceId = /X-Cloudaicompanion-Trace-Id["']?\s*:\s*\[\s*["']([0-9a-fA-F_-]{6,64})["']/i.exec(text)?.[1]
        ?? /\bTraceID:\s*(0x[0-9a-fA-F]{6,64}|[0-9a-fA-F_-]{6,64})/i.exec(text)?.[1];
    return {
        status: 403,
        reason,
        domain,
        ...(upstreamMessage ? { upstreamMessage } : {}),
        ...(learnMoreUrl ? { learnMoreUrl } : {}),
        ...(traceId ? { traceId } : {}),
    };
}
/**
 * Inspect recent `step_type = 17` rows in `<sessionId>.db` after `afterStepIdx` for
 * an upstream `403 VALIDATION_REQUIRED` notice written during the current turn.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterStepIdx - step index cursor pinned at turn start.
 * @param sinceMs - turn start timestamp in epoch milliseconds (optional).
 * @returns sanitized verification notice details, or undefined when absent.
 */
export function readVerificationNotice(dbPath, afterStepIdx = -1, sinceMs = 0) {
    const Database = loadDatabaseSync();
    if (!Database || !existsSync(dbPath))
        return undefined;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const rows = db.prepare('SELECT idx, metadata, step_payload FROM steps WHERE step_type = 17 AND idx > ? ORDER BY idx DESC LIMIT 6').all(afterStepIdx);
            for (const row of rows) {
                if (sinceMs > 0) {
                    const timestamp = bytesField(row.metadata, 1);
                    const seconds = timestamp && parseSecondsAndNanos(timestamp, true);
                    if (seconds !== undefined && seconds * 1000 < sinceMs - 2_000)
                        break;
                }
                const parsed = parseVerificationPayload(row.step_payload);
                if (parsed !== undefined) {
                    return { idx: Number(row.idx), ...parsed };
                }
            }
        }
        finally {
            db.close();
        }
    }
    catch { /* Older agy versions or busy DB: fall back to stream-only notice. */ }
    return undefined;
}
/**
 * Read the current maximum completed model-step index (`step_type = 15, status = 3`).
 * @param dbPath - path to `<sessionId>.db`.
 * @returns maximum step `idx`, or `-1` when absent or empty.
 */
export function peekMaxModelStepIdx(dbPath) {
    if (!existsSync(dbPath))
        return -1;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return -1;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM steps WHERE step_type = 15 AND status = 3').get();
            const raw = row?.['maxIdx'];
            if (typeof raw === 'number' && Number.isFinite(raw))
                return raw;
            if (typeof raw === 'bigint')
                return Number(raw);
            return -1;
        }
        finally {
            db.close();
        }
    }
    catch {
        return -1;
    }
}
/**
 * Read the current maximum `gen_metadata` row index.
 * @param dbPath - path to `<sessionId>.db`.
 * @returns maximum `gen_metadata.idx`, or `-1` when absent or empty.
 */
export function peekMaxGenMetadataIdx(dbPath) {
    if (!existsSync(dbPath))
        return -1;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return -1;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata').get();
            const raw = row?.['maxIdx'];
            if (typeof raw === 'number' && Number.isFinite(raw))
                return raw;
            if (typeof raw === 'bigint')
                return Number(raw);
            return -1;
        }
        finally {
            db.close();
        }
    }
    catch {
        return -1;
    }
}
/** Read the current maximum `steps.idx` across all step types so per-turn checks skip prior turns. */
export function peekMaxStepIdx(dbPath) {
    if (!existsSync(dbPath))
        return -1;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return -1;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM steps').get();
            const raw = row?.['maxIdx'];
            if (typeof raw === 'number' && Number.isFinite(raw))
                return raw;
            if (typeof raw === 'bigint')
                return Number(raw);
            return -1;
        }
        finally {
            db.close();
        }
    }
    catch {
        return -1;
    }
}
/** Whether any unstripped `gen_metadata` step declared tools yet omitted all `mcp_dsh_*` bridge tools (and lacks `call_mcp_tool` lazy dispatch). */
export function hasMissingBridgeToolDeclaration(steps) {
    return steps.some((step) => {
        const rec = step;
        return typeof rec.declaredToolCount === 'number'
            && rec.declaredToolCount > 0
            && rec.hasBridgeTool === false
            && rec.hasLazyMcpTool !== true;
    });
}
const UNKNOWN_BRIDGE_TOOL = /unknown tool:\s*"mcp_dsh_/i;
/** Whether this turn recorded an `agy` tool-call rejection for an unknown `mcp_dsh_*` bridge tool. */
export function hasUnknownBridgeToolStep(dbPath, afterStepIdx) {
    if (!existsSync(dbPath))
        return false;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return false;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const rows = db.prepare('SELECT error_details FROM steps WHERE step_type = 132 AND status = 4 AND idx > ? ORDER BY idx DESC LIMIT 8').all(afterStepIdx);
            for (const row of rows) {
                const detail = bytesField(row['error_details'], 2);
                if (detail !== undefined && UNKNOWN_BRIDGE_TOOL.test(Buffer.from(detail).toString('utf8')))
                    return true;
            }
            return false;
        }
        finally {
            db.close();
        }
    }
    catch {
        return false;
    }
}
/** Whether `agy` recorded a completed native compaction/checkpoint step (`step_type = 23, status = 3`) after `afterStepIdx`. */
export function hasCompactionStepAfter(dbPath, afterStepIdx) {
    if (!existsSync(dbPath))
        return false;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return false;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const row = db.prepare('SELECT 1 AS hit FROM steps WHERE step_type = 23 AND status = 3 AND idx > ? LIMIT 1').get(afterStepIdx);
            return row !== undefined;
        }
        finally {
            db.close();
        }
    }
    catch {
        return false;
    }
}
/**
 * Read `steps` and `gen_metadata` high-water cursors in one SQLite open.
 * Tolerates legacy DBs without a `gen_metadata` table via an inner try/catch.
 */
export function peekUsageCursors(dbPath) {
    const empty = { maxStepIdx: -1, maxModelStepIdx: -1, maxGenIdx: -1 };
    if (!existsSync(dbPath))
        return empty;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return empty;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            let maxStepIdx = -1;
            let maxModelStepIdx = -1;
            let maxGenIdx = -1;
            try {
                const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxStepIdx, COALESCE(MAX(CASE WHEN step_type = 15 AND status = 3 THEN idx END), -1) AS maxModelStepIdx FROM steps').get();
                maxStepIdx = asIndex(row?.['maxStepIdx']) ?? -1;
                maxModelStepIdx = asIndex(row?.['maxModelStepIdx']) ?? -1;
            }
            catch { /* steps table not yet initialized */ }
            try {
                const genRow = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxGenIdx FROM gen_metadata').get();
                maxGenIdx = asIndex(genRow?.['maxGenIdx']) ?? -1;
            }
            catch { /* legacy agy DB without gen_metadata */ }
            return { maxStepIdx, maxModelStepIdx, maxGenIdx };
        }
        finally {
            db.close();
        }
    }
    catch {
        return empty;
    }
}
/**
 * Detect whether a session DB has the `gen_metadata` table (`'gen'`) or only `steps` (`'steps'`),
 * returning `undefined` while the DB is uninitialized or transiently locked so callers do not
 * prematurely latch `'steps'` on an empty new DB.
 */
export function detectUsageSource(dbPath) {
    if (!existsSync(dbPath))
        return undefined;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return undefined;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps')").all();
            const names = new Set(rows.map(r => r?.['name']));
            if (names.has('gen_metadata'))
                return 'gen';
            if (names.has('steps'))
                return 'steps';
            return undefined;
        }
        finally {
            db.close();
        }
    }
    catch {
        return undefined;
    }
}
function readTailUtf8(path, maxBytes) {
    if (!existsSync(path))
        return undefined;
    let fd;
    try {
        fd = openSync(path, 'r');
        const size = fstatSync(fd).size;
        if (size <= 0)
            return '';
        const len = Math.min(size, maxBytes);
        const buf = Buffer.allocUnsafe(len);
        const read = readSync(fd, buf, 0, len, size - len);
        return buf.subarray(0, read).toString('utf8');
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* ignore */ }
        }
    }
}
/**
 * Whether the `--process-per-session` worker serving `sessionId` failed `ListExperiments`
 * after OAuth and booted without Mendel flags (which disables `CASCADE_ENABLE_MCP_TOOLS`).
 */
export function workerMissedExperiments(logFile, sessionId) {
    const frontTail = readTailUtf8(logFile, 65_536);
    if (!frontTail)
        return false;
    const escaped = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const servedMatches = [...frontTail.matchAll(new RegExp(`front: session ${escaped} served by worker (\\d+)`, 'g'))];
    const workerNum = servedMatches.at(-1)?.[1];
    if (workerNum === undefined)
        return false;
    const startedMatches = [...frontTail.matchAll(new RegExp(`front: started worker ${workerNum} \\(pid (\\d+)\\)`, 'g'))];
    const workerPid = startedMatches.at(-1)?.[1];
    if (workerPid === undefined)
        return false;
    const workerTail = readTailUtf8(`${logFile}.${workerPid}`, 131_072);
    if (!workerTail)
        return false;
    const authMarker = 'OAuth: authenticated successfully';
    const authIdx = workerTail.lastIndexOf(authMarker);
    if (authIdx < 0)
        return false;
    const postAuth = workerTail.slice(authIdx + authMarker.length);
    const missedInit = postAuth.includes('Failed to poll ListExperiments')
        || postAuth.includes('Failed to refresh experiments after sign-in')
        || postAuth.includes('Failed to poll FetchAvailableModels');
    const recoveredInit = postAuth.includes('UseAICodeMendel routing switch changed: false -> true')
        || postAuth.includes('Experiments refreshed after login');
    return missedInit && !recoveredInit;
}
function asBytes(raw) {
    if (raw instanceof Uint8Array)
        return raw;
    if (ArrayBuffer.isView(raw))
        return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return undefined;
}
function asIndex(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw))
        return raw;
    if (typeof raw === 'bigint')
        return Number(raw);
    return undefined;
}
/**
 * Read all `gen_metadata` rows after `afterIdx` and decode their real-time billing records.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterIdx - exclusive lower-bound `gen_metadata.idx`.
 * @returns batch of generation records, or `undefined` when none exist.
 */
export function readGenMetadataAfter(dbPath, afterIdx) {
    if (!existsSync(dbPath))
        return undefined;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return undefined;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const rows = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC').all(afterIdx);
            let maxIdx = afterIdx;
            const records = [];
            for (const row of rows) {
                const idx = asIndex(row['idx']);
                const bytes = asBytes(row['data']);
                if (idx === undefined || bytes === undefined)
                    continue;
                if (idx > maxIdx)
                    maxIdx = idx;
                const decoded = decodeGenMetadata(bytes);
                if (decoded !== undefined)
                    records.push({ idx, ...decoded });
            }
            return records.length > 0 ? { maxIdx, records } : undefined;
        }
        finally {
            db.close();
        }
    }
    catch {
        return undefined;
    }
}
/** Five counters `agy` bills for one generation. */
function billedTokenTotal(step) {
    return step.inputTokens + step.outputTokens + step.cachedReadTokens + step.cachedWriteTokens + step.thoughtTokens;
}
/** Sum decoded model steps into the usage reported for one DSH step. */
function sumDecodedUsage(steps) {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedReadTokens = 0;
    let cachedWriteTokens = 0;
    let thoughtTokens = 0;
    for (const step of steps) {
        inputTokens += step.inputTokens;
        outputTokens += step.outputTokens;
        cachedReadTokens += step.cachedReadTokens;
        cachedWriteTokens += step.cachedWriteTokens;
        thoughtTokens += step.thoughtTokens;
    }
    return {
        inputTokens,
        outputTokens,
        cachedReadTokens,
        cachedWriteTokens,
        thoughtTokens,
        totalTokens: inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens,
    };
}
/** Completed model steps in one session DB, the only rows that carry billing. */
const MODEL_STEP_ROWS = 'SELECT idx, metadata FROM steps WHERE step_type = 15 AND status = 3';
/** Decode and aggregate raw `steps` rows; undecodable rows are skipped, not counted. */
function stepBatchFrom(rows, afterIdx) {
    let maxIdx = afterIdx;
    const steps = [];
    for (const row of rows) {
        const idx = asIndex(row['idx']);
        const bytes = asBytes(row['metadata']);
        if (idx === undefined || bytes === undefined)
            continue;
        const decoded = decodeStepMetadata(bytes);
        if (decoded === undefined)
            continue;
        if (idx > maxIdx)
            maxIdx = idx;
        steps.push({ idx, ...decoded });
    }
    if (steps.length === 0)
        return undefined;
    return { maxIdx, calls: steps.length, usage: sumDecodedUsage(steps), steps };
}
/**
 * Whether one session DB carries real-time generation billing rows.
 * An old `agy` has no `gen_metadata` table at all, so its steps stay the only usage source.
 * @param dbPath - path to `<sessionId>.db`.
 * @returns true only when the table exists and holds at least one row.
 */
export function hasGenMetadata(dbPath) {
    if (!existsSync(dbPath))
        return false;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return false;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            return db.prepare('SELECT 1 AS present FROM gen_metadata LIMIT 1').get() !== undefined;
        }
        finally {
            db.close();
        }
    }
    catch {
        return false;
    }
}
/**
 * Read per-step usage from `gen_metadata` after `afterIdx`, dropping the rows whose five
 * token counters are all zero: they belong to failed or refused requests that never
 * produced a model step. The cursor still advances past them, so a zero row is read once.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterIdx - exclusive lower-bound `gen_metadata.idx`.
 * @returns the billed rows with their aggregate and the cursor to resume from, or
 * `undefined` when the table is absent or holds no row after the cursor.
 */
export function readGenUsageAfter(dbPath, afterIdx) {
    const batch = readGenMetadataAfter(dbPath, afterIdx);
    if (batch === undefined)
        return undefined;
    const steps = batch.records.filter(record => billedTokenTotal(record) > 0);
    return {
        maxIdx: batch.maxIdx,
        rows: batch.records.length,
        calls: steps.length,
        usage: sumDecodedUsage(steps),
        steps,
    };
}
/**
 * Read and sum all completed model steps (`step_type = 15, status = 3`) after `afterIdx`.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterIdx - exclusive lower-bound step `idx`.
 * @returns aggregated batch with individual step records, or `undefined` when none exist.
 */
export function readModelStepsAfter(dbPath, afterIdx) {
    if (!existsSync(dbPath))
        return undefined;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return undefined;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const rows = db.prepare(`${MODEL_STEP_ROWS} AND idx > ? ORDER BY idx ASC`).all(afterIdx);
            return stepBatchFrom(rows, afterIdx);
        }
        finally {
            db.close();
        }
    }
    catch {
        return undefined;
    }
}
/**
 * Read the highest-`idx` completed model steps, oldest first: the tail a session DB
 * can end with steps `gen_metadata` never billed.
 * @param dbPath - path to `<sessionId>.db`.
 * @param limit - how many steps of the tail to read.
 * @returns the tail batch, or `undefined` when no step exists.
 */
export function readModelStepTail(dbPath, limit) {
    if (limit <= 0)
        return undefined;
    if (!existsSync(dbPath))
        return undefined;
    const Database = loadDatabaseSync();
    if (Database === undefined)
        return undefined;
    try {
        const db = new Database(dbPath, { readOnly: true, timeout: 100 });
        try {
            const rows = db.prepare(`${MODEL_STEP_ROWS} ORDER BY idx DESC LIMIT ?`).all(limit);
            return stepBatchFrom(rows.reverse(), -1);
        }
        finally {
            db.close();
        }
    }
    catch {
        return undefined;
    }
}
/**
 * Whether one model id belongs to the Gemini 4 flagship families (`gemini-4-argon`,
 * `gemini-4-carbon`) that share the fallback-routing pool the route-health fingerprint judges.
 * @param model - model id or display name.
 * @returns true for every Argon or Carbon variant.
 */
export function isGemini4Flagship(model) {
    return /argon|carbon/i.test(model);
}
/**
 * Evaluate the 5-dimensional physical shadow-degradation fingerprint on one model step.
 * Only Gemini 4 flagship (`gemini-4-argon`, `gemini-4-carbon`) requests with non-zero billing are evaluated; a total score `>= 3`
 * diagnoses upstream fallback routing while keeping single borderline metrics below threshold.
 * `block_cache` is only corroborating evidence, so signals consisting solely of it never degrade
 * on their own.
 * @param input - step metrics, pre-send context estimate, and prior same-session cache state.
 * @returns scored fingerprint verdict and matched signals.
 */
export function evaluateDegradeFingerprint(input) {
    const { step } = input;
    const contextTokens = Math.max(0, step.inputTokens) + Math.max(0, step.cachedReadTokens);
    const rawStreamTps = step.streamSeconds > 0.05 && step.textOutTokens > 0 ? step.textOutTokens / step.streamSeconds : 0;
    const rawWallTps = step.wallSeconds > 0.05 && step.outputTokens > 0 ? step.outputTokens / step.wallSeconds : 0;
    const streamTps = Math.round(rawStreamTps * 10) / 10;
    const wallTps = Math.round(rawWallTps * 10) / 10;
    const ttftSeconds = Math.round(Math.max(0, step.ttftSeconds) * 100) / 100;
    const blockAlignedCache = step.cachedReadTokens >= 4_096 && step.cachedReadTokens % 2048 === 0;
    const exactPrefixCache = step.cachedReadTokens > 0 && step.cachedReadTokens % 2048 !== 0;
    if (!isGemini4Flagship(input.model) || (contextTokens === 0 && step.outputTokens === 0)) {
        return {
            evaluated: false,
            degraded: false,
            score: 0,
            signals: [],
            streamTps,
            wallTps,
            ttftSeconds,
            thoughtTokens: step.thoughtTokens,
            contextTokens,
            blockAlignedCache: false,
            exactPrefixCache: false,
        };
    }
    let score = 0;
    const signals = [];
    // F1: Hard 128K head-slice truncation (`127,997` ceiling on the fallback pool, +5).
    const near128kCap = contextTokens >= 127_950 && contextTokens <= 128_000 && !exactPrefixCache;
    if (near128kCap
        && ((input.cwmEstTokens !== undefined && input.cwmEstTokens >= 140_000)
            || (input.prevTotalInput !== undefined && input.prevTotalInput >= 140_000)
            || blockAlignedCache)) {
        score += 5;
        const origin = input.cwmEstTokens ?? input.prevTotalInput ?? contextTokens;
        signals.push({
            kind: 'context_truncated',
            points: 5,
            detail: `${Math.round(origin / 1000)}K→128K`,
            ...(input.cwmEstTokens !== undefined ? { cwmEstTokens: input.cwmEstTokens } : {}),
        });
    }
    // F2: Same-session KV cache cliff + stripped Argon thoughtSignature shrinkage (+4),
    // excluding legitimate client-side trajectory compaction where `cwmEstTokens` also drops.
    const uncompactedSession = input.cwmEstTokens !== undefined
        ? (input.prevTotalInput !== undefined && input.cwmEstTokens >= input.prevTotalInput)
        : (input.prevTotalInput !== undefined && contextTokens >= input.prevTotalInput * 0.65);
    if (contextTokens > 0
        && input.prevCacheRead !== undefined
        && input.prevCacheRead >= 16_000
        && step.cachedReadTokens === 0
        && input.prevTotalInput !== undefined
        && input.prevTotalInput - contextTokens >= 2_000
        && uncompactedSession) {
        const dropped = input.prevTotalInput - contextTokens;
        score += 4;
        signals.push({
            kind: 'cache_cliff',
            points: 4,
            detail: `-${(dropped / 1000).toFixed(1)}K`,
            droppedTokens: dropped,
        });
    }
    // F3: Fallback-tier decode velocity ceiling (+2, +3 on a cold-prefix burst).
    const fastStream = step.textOutTokens >= 200 && rawStreamTps >= 220;
    const fastWall = step.outputTokens >= 350 && rawWallTps >= 180;
    if (fastStream || fastWall) {
        // No prefix cache read plus a sub-5.5s TTFT and a fast decode: only the fallback pool
        // answers a cold 2048-block prompt that fast, so the cold burst corroborates by itself.
        const coldBurst = step.cachedReadTokens === 0 && fastWall && step.ttftSeconds > 0 && step.ttftSeconds < 5.5;
        const pts = coldBurst ? 3 : 2;
        score += pts;
        signals.push({
            kind: 'fast_decode',
            points: pts,
            detail: fastStream ? `${Math.round(rawStreamTps)} tok/s` : `${Math.round(rawWallTps)} tok/s`,
            streamTps,
            wallTps,
        });
    }
    // F4: 2048-token block-quantized KV cache granularity (+2 single, +3 consecutive).
    if (blockAlignedCache) {
        const consecutiveBlocks = (input.priorBlockAlignedCount ?? 0) + 1;
        const pts = consecutiveBlocks >= 2 ? 3 : 2;
        score += pts;
        signals.push({
            kind: 'block_cache',
            points: pts,
            detail: String(step.cachedReadTokens),
            cachedReadTokens: step.cachedReadTokens,
            consecutiveBlocks,
        });
    }
    // F5: Zero or shallow thinking under High effort.
    if (input.effort === 'high') {
        const nonTrivialZeroThought = step.thoughtTokens === 0
            && (step.outputTokens >= 60 || (input.isToolStep === true && step.outputTokens > 0));
        if (nonTrivialZeroThought) {
            const pts = (step.ttftSeconds > 0 && step.ttftSeconds < 15) || blockAlignedCache ? 3 : 2;
            score += pts;
            signals.push({
                kind: 'shallow_thought',
                points: pts,
                detail: '0 tok',
                thoughtTokens: 0,
                ttftSeconds,
            });
        }
        else if (step.outputTokens >= 400 && step.ttftSeconds > 0 && step.ttftSeconds < 4.5 && step.thoughtTokens < 650) {
            score += 1;
            signals.push({
                kind: 'shallow_thought',
                points: 1,
                detail: `${step.ttftSeconds.toFixed(1)}s`,
                thoughtTokens: step.thoughtTokens,
                ttftSeconds,
            });
        }
    }
    // `block_cache` is a granularity artifact rather than proof of fallback routing: on its own it
    // may raise the displayed score, but a non-`block_cache` signal must corroborate the verdict.
    const hadCorroboratingSignal = signals.some(signal => signal.kind !== 'block_cache');
    return {
        evaluated: true,
        degraded: score >= 3 && hadCorroboratingSignal,
        score,
        signals,
        streamTps,
        wallTps,
        ttftSeconds,
        thoughtTokens: step.thoughtTokens,
        contextTokens,
        blockAlignedCache,
        exactPrefixCache,
    };
}
