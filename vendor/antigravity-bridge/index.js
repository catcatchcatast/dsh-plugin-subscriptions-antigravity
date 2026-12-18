/**
 * DeepSeek Harness primary-model provider for Google Antigravity.
 *
 * The plugin drives the locally installed, signed-in official CLI through its
 * Agent Client Protocol server (`agy acp`), exposes DSH tools to the agent
 * through a loopback MCP bridge, and registers the `antigravity` route with
 * the LLM service so Gemini and Claude models appear in the model picker
 * beside every other provider.
 * @module dsh-llm-antigravity-acp
 */
import { homedir } from 'node:os';
import { crc32, inflateSync } from 'node:zlib';
import { accountVisibleModels } from "./accounts.js";
import { AntigravityAdapter } from "./adapter.js";
import { FALLBACK_MODELS } from "./catalog.js";
import { current } from "./config.js";
import { CONFIG_VERSION, migrateConfig, normalizeAccounts, storedEqual } from "./migrate.js";
// 变更追溯：CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21；记录：.codex/doc/change-history/CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21.md
import { PERSONA_SUFFIX_SECTION, renderPromptSectionText, SIDE_CHAT_SECTION, stripVolatilePromptTime } from "./history.js";
import { agyChildEnv } from "./preflight.js";
import { AntigravityRemote, registerRemote } from "./remote.js";
import { AntigravityRuntime } from "./runtime.js";
export { Config } from "./config.js";
export const name = 'llm-antigravity-acp';
export const inject = ['llm', 'subprocess'];
/**
 * Read a configuration object as plain data, with every volatile field taken at
 * its current value, so the migration sees arrays and numbers instead of live
 * settings references.
 * @param config - validated configuration.
 * @returns a plain snapshot.
 */
function storedConfig(config) {
    const out = {};
    for (const [key, value] of Object.entries(config))
        out[key] = current(value);
    return out;
}
const REQUEST_IMAGE_MAX_BYTES = 7 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const PNG_SAFE_DISPLAY_CHUNKS = new Set(['PLTE', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'pHYs', 'bKGD', 'sBIT']);
function sanitizePngBytes(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE))
        return { ok: true, data: buf, repaired: false };
    let off = 8;
    let hasIhdr = false;
    let hasIend = false;
    let needsRepair = false;
    const kept = [PNG_SIGNATURE];
    const idats = [];
    while (off + 8 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.subarray(off + 4, off + 8).toString('ascii');
        const next = off + 12 + len;
        if (next > buf.length) {
            needsRepair = true;
            break;
        }
        const crcOk = crc32(buf.subarray(off + 4, off + 8 + len)) === buf.readUInt32BE(off + 8 + len);
        if (!crcOk)
            needsRepair = true;
        if (type === 'IHDR') {
            if (!crcOk || len !== 13 || hasIhdr)
                return { ok: false, reason: 'invalid or corrupt PNG IHDR chunk' };
            hasIhdr = true;
            kept.push(buf.subarray(off, next));
        }
        else if (type === 'IDAT') {
            if (!crcOk)
                return { ok: false, reason: 'corrupt PNG IDAT chunk CRC' };
            idats.push(buf.subarray(off + 8, off + 8 + len));
            kept.push(buf.subarray(off, next));
        }
        else if (type === 'IEND') {
            if (crcOk && len === 0)
                hasIend = true;
            else
                needsRepair = true;
            off = next;
            break;
        }
        else if (PNG_SAFE_DISPLAY_CHUNKS.has(type) && crcOk) {
            kept.push(buf.subarray(off, next));
        }
        off = next;
    }
    if (off !== buf.length)
        needsRepair = true;
    if (!hasIhdr || idats.length === 0)
        return { ok: false, reason: !hasIhdr ? 'missing PNG IHDR chunk' : 'missing PNG IDAT image data' };
    if (!needsRepair && hasIend)
        return { ok: true, data: buf, repaired: false };
    try {
        inflateSync(Buffer.concat(idats));
    }
    catch (error) {
        return { ok: false, reason: `truncated or corrupt PNG image stream (${error instanceof Error ? error.message : String(error)})` };
    }
    kept.push(PNG_IEND_CHUNK);
    return { ok: true, data: Buffer.concat(kept), repaired: true };
}
/** @param version - stored `configVersion`. @returns whether the file already declares the merged shape. */
function isCurrentShape(version) {
    return typeof version === 'number' && Number.isFinite(version) && version >= CONFIG_VERSION;
}
/**
 * Store the migrated configuration in the plugin's settings profile.
 *
 * Only the two volatile fields the migration touches are written, and only
 * when they still differ from what the profile holds, so a second start writes
 * nothing. A write that the host refuses stays in memory for this run: the
 * provider keeps working and the next start simply migrates again.
 * @param input.settings - settings service, when the host offers one.
 * @param input.namespace - plugin settings namespace, the one the card uses.
 * @param input.migrated - result of the boot migration.
 * @param input.accounts - account list the profile holds right now.
 * @param input.configVersion - `configVersion` the profile holds right now.
 * @param input.warn - logger for a write that could not be stored.
 * @returns whether the profile was written, skipped, or refused.
 */
export async function writeMigrationBack(input) {
    const { settings, migrated } = input;
    if (!migrated.changed)
        return 'skipped';
    if (settings?.writable !== true || typeof settings.update !== 'function')
        return 'skipped';
    const values = {};
    if (Object.hasOwn(migrated.config, 'accounts') && !storedEqual(migrated.config.accounts, input.accounts)) {
        values.accounts = migrated.config.accounts;
    }
    if (!storedEqual(migrated.config.configVersion, input.configVersion)) {
        values.configVersion = migrated.config.configVersion;
    }
    if (Object.keys(values).length === 0)
        return 'skipped';
    try {
        await settings.update(input.namespace, values);
        return 'written';
    }
    catch (error) {
        input.warn(`antigravity-acp: could not store the migrated configuration: ${error instanceof Error ? error.message : String(error)}`);
        return 'failed';
    }
}
/**
 * The account list as the runtime reads it.
 *
 * The stored setting stays a live reference, and this view normalizes it on
 * every read: a list edited in the settings page carries the merged shape at
 * once, and a file that already declares `configVersion` 2 never gets the
 * machine account it no longer lists.
 * @param config - validated configuration.
 * @param catalogIds - model ids the current catalog advertises.
 * @returns a view whose `get()` yields the normalized accounts.
 */
export function liveAccounts(config, catalogIds) {
    return {
        get: () => normalizeAccounts(current(config.accounts), {
            modern: isCurrentShape(current(config.configVersion)),
            providerVisible: accountVisibleModels(current(config.visibleModels)),
            catalogIds,
        }),
    };
}
/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param config - validated configuration.
 * @param resolveChildEnv - optional host-only proxy policy for new children.
 */
export function apply(ctx, config, resolveChildEnv = env => env) {
    const subprocess = ctx.get('subprocess');
    const attachments = () => ctx.get('attachments');
    // Normalize the stored shape before anything reads it: the account list is
    // the only truth for the machine account, and an older file still carries the
    // retired `useSystemAccount` / `systemProfile` pair and per-account families.
    const catalogIds = FALLBACK_MODELS.map(model => model.id);
    const migrated = migrateConfig(storedConfig(config), catalogIds);
    for (const warning of migrated.warnings)
        ctx.logger.warn(warning);
    const runtimeConfig = {
        ...migrated.config,
        // The account list travels as a live view, so the settings surface keeps
        // editing the same value the scheduler reads.
        accounts: liveAccounts(config, catalogIds),
        // Live settings references must survive the migration: the settings card
        // writes them through the profile patch and the next read sees the change.
        contextWindow: config.contextWindow,
        modelContextWindows: config.modelContextWindows,
        defaultEffort: config.defaultEffort,
        longDecodeContinuations: config.longDecodeContinuations,
        visibleModels: config.visibleModels,
        ...(config.hiddenModels !== undefined ? { hiddenModels: config.hiddenModels } : {}),
        degradeAction: config.degradeAction,
        engineMode: config.engineMode,
        proxy: config.proxy,
        disableHttp2: config.disableHttp2,
        streamIdleTimeoutSec: config.streamIdleTimeoutSec,
        streamMidTimeoutSec: config.streamMidTimeoutSec,
        displayName: config.displayName,
        modelDisplayNames: config.modelDisplayNames,
    };
    // Every account runs the CLI under its own `$HOME`, which is what keeps its
    // credential store separate; callers pass that overlay, and an omitted
    // overlay keeps the legacy behaviour of running under the real home.
    const systemEnv = { HOME: homedir() };
    let runtime;
    const childEnvOpts = () => ({ disableHttp2: runtime?.disableHttp2() ?? (current(runtimeConfig.disableHttp2) === true) });
    const spawnAcp = (argv, cwd, env) => {
        const handle = subprocess.spawn({
            argv,
            cwd,
            stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
            graceMs: 5_000,
            env: agyChildEnv(env ?? systemEnv, childEnvOpts()),
        });
        if (handle.stdin === undefined || handle.stdout === undefined)
            throw new Error('antigravity-acp: ACP process has no stdio pipes');
        return {
            stdin: handle.stdin,
            stdout: handle.stdout,
            exited: handle.done.then(outcome => ({ code: outcome.exitCode, signal: outcome.signal }), (error) => ({ code: null, signal: error instanceof Error ? error.message : String(error) })),
            terminate: () => handle.terminate(),
            stderrTail: () => handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const runCommand = async (argv, timeoutMs, env) => {
        const handle = subprocess.spawn({
            argv,
            cwd: homedir(),
            stdio: { stdin: 'ignore', stdout: { maxBytes: 8 * 1024 * 1024 }, stderr: { maxBytes: 256 * 1024 } },
            graceMs: 3_000,
            signal: AbortSignal.timeout(timeoutMs),
            env: agyChildEnv(resolveChildEnv({ ...(env ?? systemEnv), PYTHONUTF8: '1' }), childEnvOpts()),
        });
        const outcome = await handle.done;
        return {
            code: outcome.exitCode,
            stdout: handle.collected.stdout?.readFrom(0).text ?? '',
            stderr: handle.collected.stderr?.readFrom(0).text ?? '',
        };
    };
    const readImage = async (block) => {
        const store = attachments();
        if (store === undefined)
            return undefined;
        const ref = block.attachment;
        try {
            let data;
            let mimeType;
            try {
                const image = await store.readImageRequest(ref, {
                    width: ref.width,
                    height: ref.height,
                    maxBytes: REQUEST_IMAGE_MAX_BYTES,
                    maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
                    imageTargetBytes: REQUEST_IMAGE_MAX_BYTES,
                });
                data = image.data;
                mimeType = image.mediaType;
            }
            catch (requestError) {
                if (typeof store.readImage !== 'function')
                    throw requestError;
                const stored = await store.readImage(ref);
                if (stored.data.byteLength > REQUEST_IMAGE_MAX_BYTES)
                    throw requestError;
                data = stored.data;
                mimeType = stored.ref.mediaType;
            }
            const sanitized = sanitizePngBytes(data);
            if (!sanitized.ok) {
                ctx.logger.warn(`antigravity-acp: skipping unreadable PNG ${ref.attachmentId}: ${sanitized.reason}`);
                return undefined;
            }
            return { data: sanitized.data.toString('base64'), mimeType };
        }
        catch (error) {
            ctx.logger.warn(`antigravity-acp: could not read image ${ref.attachmentId}: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
    };
    runtime = new AntigravityRuntime({
        config: runtimeConfig,
        spawnAcp,
        runCommand,
        resolveChildEnv,
        readImage,
        canReadImages: () => attachments() !== undefined,
        log: {
            info: message => ctx.logger.info(message),
            warn: message => ctx.logger.warn(message),
        },
        onModelsChanged: () => ctx.emit('llm/models-updated', config.provider),
    });
    const fiberEntry = ctx.fiber.entry;
    const settingsNs = fiberEntry?.options?.id ?? name;
    const adapter = new AntigravityAdapter(runtime, runtime.displayName(), () => attachments() !== undefined);
    ctx.llm.registerConfigurableProviders([
        {
            provider: config.provider,
            displayName: runtime.displayName(),
            settingsNs,
            settingsPath: [],
        },
    ]);
    ctx.llm.registerAdapter([config.provider], adapter);
    if (typeof ctx.on === 'function') {
        // Read-only observation of post-waterfall `deployment:persona-suffix` so
        // `hybrid` / `native` sessions preserve custom mode rules verbatim without
        // mutating DSH's prompt assembly.
        ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
            const result = await next();
            try {
                const sessionId = context?.agent?.session?.id;
                if (typeof sessionId === 'string' && sessionId.length > 0 && Array.isArray(result?.sections)) {
                    const sideChatSection = result.sections.find(section => section?.name === SIDE_CHAT_SECTION);
                    if (sideChatSection !== undefined) {
                        runtime.rememberPersonaSuffix(sessionId, stripVolatilePromptTime(renderPromptSectionText(sideChatSection, result.variables)));
                    }
                    else {
                        const suffixSection = result.sections.find(section => section?.name === PERSONA_SUFFIX_SECTION);
                        runtime.rememberPersonaSuffix(sessionId, renderPromptSectionText(suffixSection, result.variables));
                    }
                }
            }
            catch {
                // Best-effort observation; never disrupt prompt assembly.
            }
            return result;
        });
    }
    ctx.effect(() => () => {
        void runtime.dispose();
    }, 'antigravity-acp: runtime');
    ctx.inject(['settings'], (settingsCtx) => {
        const settings = settingsCtx.get('settings');
        if (typeof settings?.configure === 'function') {
            settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'antigravity-acp: custom settings card');
        }
        // An older file keeps working from this start onwards either way; writing
        // the merged list back means the next start reads the new shape directly.
        void writeMigrationBack({
            settings,
            namespace: settingsNs,
            migrated,
            accounts: current(config.accounts),
            configVersion: current(config.configVersion),
            warn: message => ctx.logger.warn(message),
        });
    });
    registerRemote(ctx);
    ctx.plugin(AntigravityRemote, { runtime, settingsNs });
    if (config.warmup) {
        void runtime.warmup().catch((error) => {
            ctx.logger.warn(`antigravity-acp: warmup failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
}
