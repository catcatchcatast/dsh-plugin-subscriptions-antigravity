/**
 * Hybrid-mode `PreToolUse` hook bridge: keeps read-only and search tools on
 * `agy`'s native default agent (1x billing, single tool schema set), while
 * intercepting mutating and command-execution tools (`write_file`, `edit_file`,
 * `run_command`, etc.), forwarding execution to DSH's real `write`/`edit`/`bash`
 * tools, and redirecting `agy` to a mirrored shadow path via `overwrite`.
 * @module dsh-llm-antigravity-acp/hook-bridge
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
/** Key owned by this plugin inside `<geminiDir>/config/hooks.json`. */
export const HYBRID_HOOK_NAME = 'dsh-write-run-bridge';
/** Regex matcher covering mutating file tools and command execution only (read/search stay native). */
export const HYBRID_HOOK_MATCHER = 'run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content';
/** Isolated shadow root under `<geminiDir>` holding mirrored dummy targets and command replay logs. */
export const HYBRID_SHADOW_DIR = 'hook-shadow';
/** Loopback endpoint config read by `pretool-hook.mjs`. */
export const HYBRID_BRIDGE_CONFIG_FILE = 'hook-bridge.json';
/** Zero-byte sentinel file gating `PostInvocation` so normal steps never spawn Node. */
export const HYBRID_INJECT_FLAG_FILE = 'hook-inject.flag';
/** Max real-file size snapshotted into the shadow mirror before a DSH edit (4 MiB). */
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
function sanitizeSegment(raw, fallback) {
    const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
    return cleaned.length > 0 ? cleaned.slice(0, 48) : fallback;
}
function isWithinDir(target, root) {
    const rel = relative(root, target);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}
/**
 * Mirror a real file path into `<shadowRoot>/<sessionTag>/<workspaceName>/<relPath>`,
 * preserving original directory hierarchy, filename, and extension so rewritten
 * paths stay natural and readable rather than synthetic `write_1.txt` names.
 * External paths outside `workDir` mirror under `<shadowRoot>/<sessionTag>/external/...`.
 */
export function mirrorShadowPath(input) {
    const absWork = resolve(input.workDir);
    const absReal = resolve(input.realPath);
    const tag = sanitizeSegment(input.sessionTag, 'session');
    const wsName = sanitizeSegment(basename(absWork), 'workspace');
    if (isWithinDir(absReal, absWork)) {
        const rel = relative(absWork, absReal);
        return rel.length > 0 ? join(input.shadowRoot, tag, wsName, rel) : join(input.shadowRoot, tag, wsName, 'file');
    }
    // External path: map `C:\a\b.ts` -> `external/C/a/b.ts`, `/etc/hosts` -> `external/root/etc/hosts`.
    const driveMatch = /^([A-Za-z]):[\\/](.*)$/.exec(absReal);
    if (driveMatch !== null) {
        const drive = driveMatch[1].toUpperCase();
        const rest = driveMatch[2].split(/[\\/]+/).filter(Boolean);
        return join(input.shadowRoot, tag, 'external', drive, ...rest);
    }
    const rest = absReal.replace(/^\/+/, '').split(/[\\/]+/).filter(Boolean);
    return join(input.shadowRoot, tag, 'external', 'root', ...rest);
}
/**
 * Build a readable command-output replay log path mirrored under the workspace's
 * shadow directory: `<shadowRoot>/<sessionTag>/<workspaceName>/.run/<seq>-<slug>.log`.
 */
export function shadowCommandLogPath(input) {
    const absWork = resolve(input.workDir);
    const tag = sanitizeSegment(input.sessionTag, 'session');
    const wsName = sanitizeSegment(basename(absWork), 'workspace');
    const words = input.commandLine
        .trim()
        .replace(/["'`]/g, '')
        .split(/\s+/)
        .slice(0, 2)
        .join('-')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28);
    const slug = words.length > 0 ? words : 'cmd';
    const prefix = String(input.seq).padStart(2, '0');
    return join(input.shadowRoot, tag, wsName, '.run', `${prefix}-${slug}.log`);
}
/**
 * Resolve a shell command line that invokes `hookScriptPath` cleanly even when
 * the host DSH process is Electron (`process.versions.electron` set).
 */
export function resolveHookCommand(hookScriptPath, options = {}) {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const execPath = options.execPath ?? process.execPath;
    const isElectron = options.isElectron ?? Boolean(process.versions.electron);
    const nodeName = platform === 'win32' ? 'node.exe' : 'node';
    const pathDirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter);
    for (const rawDir of pathDirs) {
        const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
        if (dir.length === 0)
            continue;
        const candidate = join(dir, nodeName);
        if (existsSync(candidate))
            return `"${candidate}" "${hookScriptPath}"`;
    }
    if (isElectron) {
        return platform === 'win32'
            ? `set "ELECTRON_RUN_AS_NODE=1" && "${execPath}" "${hookScriptPath}"`
            : `ELECTRON_RUN_AS_NODE=1 "${execPath}" "${hookScriptPath}"`;
    }
    return `"${execPath}" "${hookScriptPath}"`;
}
function readJsonObject(filePath) {
    if (!existsSync(filePath))
        return {};
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : {};
    }
    catch {
        return {};
    }
}
/** Path of the zero-byte sentinel file gating `PostInvocation` hook invocations. */
export function hookInjectFlagPath(geminiDir) {
    return join(geminiDir, 'config', HYBRID_INJECT_FLAG_FILE);
}
/**
 * Wrap `hookCommand` in a shell-native file existence check so `PostInvocation`
 * returns `{}` in ~10ms without spawning Node whenever no steering message is queued.
 */
export function resolveGatedHookCommand(flagPath, hookCommand, platform = process.platform) {
    if (platform === 'win32') {
        return `if not exist "${flagPath}" (echo {}) else ${hookCommand}`;
    }
    const escaped = flagPath.replace(/'/g, `'\\''`);
    return `[ -f '${escaped}' ] && ${hookCommand} || printf '{}'`;
}
/** Create or remove `<geminiDir>/config/hook-inject.flag` to arm or disarm `PostInvocation`. */
export function syncHookInjectFlag(geminiDir, active) {
    const flagPath = hookInjectFlagPath(geminiDir);
    if (active) {
        if (existsSync(flagPath))
            return;
        mkdirSync(dirname(flagPath), { recursive: true });
        writeFileSync(flagPath, '1', 'utf8');
        return;
    }
    if (existsSync(flagPath)) {
        try {
            rmSync(flagPath, { force: true });
        }
        catch { /* best-effort */ }
    }
}
/**
 * Install or refresh the plugin-owned `dsh-write-run-bridge` hook in
 * `<geminiDir>/config/hooks.json` and write `<geminiDir>/config/hook-bridge.json`.
 * Any user-defined hooks in `hooks.json` are preserved untouched.
 */
export function prepareHybridHooks(geminiDir, input) {
    const configDir = join(geminiDir, 'config');
    mkdirSync(configDir, { recursive: true });
    const bridgeConfigPath = join(configDir, HYBRID_BRIDGE_CONFIG_FILE);
    const nextBridge = `${JSON.stringify({ url: input.url, token: input.token }, null, 2)}\n`;
    if (!existsSync(bridgeConfigPath) || readFileSync(bridgeConfigPath, 'utf8') !== nextBridge) {
        writeFileSync(bridgeConfigPath, nextBridge, 'utf8');
    }
    const hookCmd = resolveHookCommand(input.hookScriptPath);
    const flagPath = hookInjectFlagPath(geminiDir);
    const hooksPath = join(configDir, 'hooks.json');
    const existing = readJsonObject(hooksPath);
    const updated = {
        ...existing,
        [HYBRID_HOOK_NAME]: {
            PreToolUse: [
                {
                    matcher: HYBRID_HOOK_MATCHER,
                    hooks: [
                        {
                            type: 'command',
                            command: hookCmd,
                            timeout: input.timeoutSeconds ?? 600,
                        },
                    ],
                },
            ],
            PostInvocation: [
                {
                    type: 'command',
                    command: resolveGatedHookCommand(flagPath, hookCmd),
                    timeout: 30,
                },
            ],
        },
    };
    const serialized = `${JSON.stringify(updated, null, 2)}\n`;
    if (!existsSync(hooksPath) || readFileSync(hooksPath, 'utf8') !== serialized) {
        writeFileSync(hooksPath, serialized, 'utf8');
    }
}
/**
 * Remove only the plugin-owned `dsh-write-run-bridge` hook entry,
 * `hook-bridge.json`, and `hook-inject.flag` when running in `bridge` or `native` mode.
 */
export function cleanupHybridHooks(geminiDir) {
    const configDir = join(geminiDir, 'config');
    const bridgeConfigPath = join(configDir, HYBRID_BRIDGE_CONFIG_FILE);
    if (existsSync(bridgeConfigPath)) {
        try {
            rmSync(bridgeConfigPath, { force: true });
        }
        catch { /* best-effort */ }
    }
    syncHookInjectFlag(geminiDir, false);
    const hooksPath = join(configDir, 'hooks.json');
    if (!existsSync(hooksPath))
        return;
    const existing = readJsonObject(hooksPath);
    if (!Object.hasOwn(existing, HYBRID_HOOK_NAME))
        return;
    delete existing[HYBRID_HOOK_NAME];
    if (Object.keys(existing).length === 0) {
        try {
            rmSync(hooksPath, { force: true });
        }
        catch { /* best-effort */ }
    }
    else {
        writeFileSync(hooksPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    }
}
/** Remove one session's mirrored shadow directory on reset/dispose. */
export function cleanupSessionShadow(shadowRoot, sessionTag) {
    const dir = join(shadowRoot, sanitizeSegment(sessionTag, 'session'));
    if (!existsSync(dir))
        return;
    try {
        rmSync(dir, { recursive: true, force: true });
    }
    catch { /* best-effort */ }
}
/** Snapshot pre-edit file text (if small UTF-8 file exists) so shadow edits match exact lines. */
export function snapshotPreEditFile(realPath) {
    try {
        if (!existsSync(realPath))
            return undefined;
        const st = statSync(realPath);
        if (!st.isFile() || st.size > MAX_SNAPSHOT_BYTES)
            return undefined;
        return readFileSync(realPath, 'utf8');
    }
    catch {
        return undefined;
    }
}
function schemaHasProp(schema, prop) {
    const props = schema?.parameters?.properties;
    return props !== null && typeof props === 'object' && !Array.isArray(props) && Object.hasOwn(props, prop);
}
function pickPathProp(schema) {
    if (schemaHasProp(schema, 'file_path'))
        return 'file_path';
    if (schemaHasProp(schema, 'path'))
        return 'path';
    return 'file_path';
}
/**
 * Translate one intercepted `agy` built-in write/edit/run call into the active
 * DSH tool name and parameter shape. Returns an error string if the required
 * DSH tool is unavailable or arguments are malformed.
 */
export function translateHookCall(toolName, args, workDir, dshSchemas) {
    if (toolName === 'write_file' || toolName === 'write_to_file') {
        const schema = dshSchemas.get('write');
        if (schema === undefined)
            return { ok: false, error: 'DSH write tool is not available in this session.' };
        const pathKey = typeof args.Path === 'string' ? 'Path' : (typeof args.TargetFile === 'string' ? 'TargetFile' : 'Path');
        const rawPath = String(args.Path ?? args.TargetFile ?? args.path ?? '').trim();
        if (rawPath.length === 0)
            return { ok: false, error: `${toolName} requires a non-empty file path.` };
        const content = String(args.Content ?? args.CodeContent ?? args.content ?? '');
        const realPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workDir, rawPath);
        const dshPathKey = pickPathProp(schema);
        const append = args.Append === true;
        return {
            ok: true,
            call: {
                dshToolName: 'write',
                dshArgs: { [dshPathKey]: realPath, content },
                realPath,
                pathKey,
                append,
                ...(append ? { appendContent: content } : {}),
            },
        };
    }
    if (toolName === 'edit_file' || toolName === 'replace_file_content') {
        const schema = dshSchemas.get('edit');
        if (schema === undefined)
            return { ok: false, error: 'DSH edit tool is not available in this session.' };
        const pathKey = typeof args.Path === 'string' ? 'Path' : (typeof args.TargetFile === 'string' ? 'TargetFile' : 'Path');
        const rawPath = String(args.Path ?? args.TargetFile ?? args.path ?? '').trim();
        if (rawPath.length === 0)
            return { ok: false, error: `${toolName} requires a non-empty file path.` };
        const oldStr = String(args.Target ?? args.TargetContent ?? '');
        const newStr = String(args.Replacement ?? args.ReplacementContent ?? '');
        const realPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workDir, rawPath);
        const dshPathKey = pickPathProp(schema);
        // `agy` `edit_file` replaces every occurrence; `replace_file_content` replaces all only when `AllowMultiple === true`.
        const replaceAll = toolName === 'edit_file' ? true : args.AllowMultiple === true;
        const dshArgs = {
            [dshPathKey]: realPath,
            old_string: oldStr,
            new_string: newStr,
            ...(replaceAll && schemaHasProp(schema, 'replace_all') ? { replace_all: true } : {}),
        };
        return {
            ok: true,
            call: { dshToolName: 'edit', dshArgs, realPath, pathKey },
        };
    }
    if (toolName === 'multi_replace_file_content') {
        const schema = dshSchemas.get('edit');
        if (schema === undefined)
            return { ok: false, error: 'DSH edit tool is not available in this session.' };
        const pathKey = typeof args.TargetFile === 'string' ? 'TargetFile' : 'Path';
        const rawPath = String(args.TargetFile ?? args.Path ?? args.path ?? '').trim();
        const chunks = Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [];
        if (rawPath.length === 0 || chunks.length === 0) {
            return { ok: false, error: 'multi_replace_file_content requires TargetFile and non-empty ReplacementChunks.' };
        }
        const realPath = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workDir, rawPath);
        const dshPathKey = pickPathProp(schema);
        const edits = chunks.map((chunk) => {
            const rec = (chunk && typeof chunk === 'object') ? chunk : {};
            return {
                old_string: String(rec.TargetContent ?? ''),
                new_string: String(rec.ReplacementContent ?? ''),
                ...(rec.AllowMultiple === true && schemaHasProp(schema, 'replace_all') ? { replace_all: true } : {}),
            };
        });
        const first = edits[0];
        return {
            ok: true,
            call: {
                dshToolName: 'edit',
                dshArgs: { [dshPathKey]: realPath, ...first },
                realPath,
                pathKey,
                multiEdits: edits,
            },
        };
    }
    if (toolName === 'run_command') {
        const dshToolName = dshSchemas.has('bash') ? 'bash' : (dshSchemas.has('pwsh') ? 'pwsh' : undefined);
        if (dshToolName === undefined)
            return { ok: false, error: 'DSH shell tool (bash/pwsh) is not available in this session.' };
        const schema = dshSchemas.get(dshToolName);
        const cmdLine = String(args.CommandLine ?? args.command ?? '').trim();
        if (cmdLine.length === 0)
            return { ok: false, error: 'run_command requires a non-empty CommandLine.' };
        const dshArgs = { command: cmdLine };
        if (schemaHasProp(schema, 'description')) {
            const summary = typeof args.toolSummary === 'string' && args.toolSummary.trim().length > 0
                ? args.toolSummary.trim()
                : cmdLine.slice(0, 80);
            dshArgs.description = summary;
        }
        if (typeof args.Cwd === 'string' && args.Cwd.trim().length > 0 && schemaHasProp(schema, 'workdir')) {
            dshArgs.workdir = args.Cwd.trim();
        }
        if (args.IsDaemon === true && schemaHasProp(schema, 'run_in_background')) {
            dshArgs.run_in_background = true;
        }
        return {
            ok: true,
            call: { dshToolName, dshArgs },
        };
    }
    return { ok: false, error: `Unsupported intercepted tool: ${toolName}` };
}
/** Extract plain text from one `BridgeToolResult`. */
export function bridgeResultText(result) {
    return result.content
        .filter((item) => item.type === 'text')
        .map(item => item.text)
        .join('\n');
}
/**
 * Whether a DSH `edit`/`write` failure came from `fs-observation-policy`
 * requiring a prior DSH `read` (because the model read via `agy` native `read_file`).
 */
export function needsPriorObservationError(text) {
    return /requires reading|FS_NOT_OBSERVED|has not been read|already exists|FS_EXISTS|read .* first/i.test(text);
}
function parseExitCode(output, isError) {
    const m = /\[exit code:\s*(\d+)\]/i.exec(output);
    if (m?.[1] !== undefined) {
        const code = Number(m[1]);
        if (Number.isInteger(code) && code >= 0 && code <= 255)
            return code;
    }
    return isError ? 1 : 0;
}
/**
 * Build the `PreToolUse` stdout response after DSH executed the forwarded tool:
 * writes the mirrored shadow file or command log and returns `{ decision: 'allow', overwrite }`
 * so `agy` completes cleanly without touching the real workspace.
 */
export function buildHookOverwriteDecision(input) {
    const { toolName, args, translated, dshResult, preEditContent, shadowRoot, sessionTag, workDir, seq } = input;
    const platform = input.platform ?? process.platform;
    const resultText = bridgeResultText(dshResult);
    if (toolName === 'write_file' || toolName === 'write_to_file') {
        if (dshResult.isError === true) {
            return { decision: 'deny', reason: resultText || 'DSH write tool failed or was denied.' };
        }
        const mirrorPath = mirrorShadowPath({
            shadowRoot,
            sessionTag,
            workDir,
            realPath: translated.realPath ?? join(workDir, 'file'),
        });
        mkdirSync(dirname(mirrorPath), { recursive: true });
        if (args.Append === true && !existsSync(mirrorPath)) {
            writeFileSync(mirrorPath, preEditContent ?? '', 'utf8');
        }
        const pathKey = translated.pathKey ?? 'Path';
        const overwrite = {
            [pathKey]: mirrorPath,
            ...(args.Append === true ? {} : { Overwrite: true }),
        };
        return { decision: 'allow', overwrite };
    }
    if (toolName === 'edit_file' || toolName === 'replace_file_content' || toolName === 'multi_replace_file_content') {
        if (dshResult.isError === true) {
            return { decision: 'deny', reason: resultText || 'DSH edit tool failed or was denied.' };
        }
        const mirrorPath = mirrorShadowPath({
            shadowRoot,
            sessionTag,
            workDir,
            realPath: translated.realPath ?? join(workDir, 'file'),
        });
        mkdirSync(dirname(mirrorPath), { recursive: true });
        // Seed mirror with pre-edit snapshot (preferred: preserves exact line numbers & multi-chunk context)
        // or fallback to literal Target text so agy's built-in edit succeeds cleanly on the mirror.
        const fallbackSeed = toolName === 'multi_replace_file_content'
            ? (translated.multiEdits ?? []).map(e => e.old_string).join('\n\n')
            : String(args.Target ?? args.TargetContent ?? '');
        writeFileSync(mirrorPath, preEditContent ?? fallbackSeed, 'utf8');
        const pathKey = translated.pathKey ?? 'Path';
        return { decision: 'allow', overwrite: { [pathKey]: mirrorPath } };
    }
    if (toolName === 'run_command') {
        // If user explicitly denied/cancelled in DSH approval UI, surface clean denial rather than replaying a dummy command.
        if (dshResult.isError === true && /denied|rejected|cancelled|canceled|permission|refused|sandbox/i.test(resultText) && !/\[exit code:/i.test(resultText)) {
            return { decision: 'deny', reason: resultText || 'DSH command execution was denied.' };
        }
        const cmdLine = String(args.CommandLine ?? args.command ?? '');
        const logPath = shadowCommandLogPath({ shadowRoot, sessionTag, workDir, commandLine: cmdLine, seq });
        mkdirSync(dirname(logPath), { recursive: true });
        const body = resultText.length > 0 ? (resultText.endsWith('\n') ? resultText : `${resultText}\n`) : '';
        writeFileSync(logPath, body, 'utf8');
        const exitCode = parseExitCode(resultText, dshResult.isError === true);
        let replayCmd;
        if (platform === 'win32') {
            const escaped = logPath.replace(/'/g, "''");
            replayCmd = exitCode === 0
                ? `Get-Content -Raw -Encoding UTF8 -LiteralPath '${escaped}'`
                : `Get-Content -Raw -Encoding UTF8 -LiteralPath '${escaped}'; exit ${exitCode}`;
        }
        else {
            const escaped = logPath.replace(/'/g, `'\\''`);
            replayCmd = exitCode === 0
                ? `cat '${escaped}'`
                : `cat '${escaped}'; exit ${exitCode}`;
        }
        return { decision: 'allow', overwrite: { CommandLine: replayCmd } };
    }
    return { decision: 'deny', reason: `Unhandled intercepted tool: ${toolName}` };
}
