import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
    AcpTurn,
    classifyAgentNotice,
    isVerificationRequiredFailure,
    pumpStep,
    verificationRequiredError,
} from '../vendor/antigravity-bridge/conversation.js';
import {
    buildHookOverwriteDecision,
    readExistingForAppend,
    translateHookCall,
} from '../vendor/antigravity-bridge/hook-bridge.js';
import { AntigravityRuntime } from '../vendor/antigravity-bridge/runtime.js';
import {
    parseVerificationPayload,
    readVerificationNotice,
} from '../vendor/antigravity-bridge/usage-db.js';

function makeSchemas() {
    return new Map([
        ['write', { name: 'write', parameters: { properties: { file_path: { type: 'string' }, content: { type: 'string' } } } }],
        ['edit', { name: 'edit', parameters: { properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } } } }],
        ['read', { name: 'read', parameters: { properties: { file_path: { type: 'string' } } } }],
    ]);
}

function encodeVarint(n) {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
    }
    out.push(Number(v));
    return Buffer.from(out);
}

function encodeFieldBytes(field, buf) {
    const tag = encodeVarint((field << 3) | 2);
    return Buffer.concat([tag, encodeVarint(buf.length), buf]);
}

function encodeFieldVarint(field, val) {
    return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}

function makeMetadataWithTimestamp(sec) {
    const ts = Buffer.concat([encodeFieldVarint(1, sec), encodeFieldVarint(2, 0)]);
    return encodeFieldBytes(1, ts);
}

describe('P0-2: write_file(Append=true) safe raw-byte append', () => {
    it('creates new file on ENOENT, appends UTF-8 >4MiB without truncation/line numbers, and rejects >maxBytes/binary/non-UTF-8/sandbox escape', () => {
        const root = mkdtempSync(join(tmpdir(), 'agy-append-test-'));
        const ws = join(root, 'workspace');
        const outside = join(root, 'outside');
        mkdirSync(ws, { recursive: true });
        mkdirSync(outside, { recursive: true });
        try {
            // 1. ENOENT -> safe empty existing
            const missing = join(ws, 'new.log');
            const rMissing = readExistingForAppend(missing, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws });
            assert.equal(rMissing.ok, true);
            assert.equal(rMissing.existing, '');
            assert.equal(rMissing.existed, false);

            // 2. Existing > 4 MiB UTF-8 file (larger than snapshotPreEditFile 4MiB cap) read verbatim
            const bigFile = join(ws, 'big.txt');
            const bigContent = 'line-αβγ-0123456789\n'.repeat(230_000); // > 4.6 MiB
            writeFileSync(bigFile, bigContent, 'utf8');
            const rBig = readExistingForAppend(bigFile, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws });
            assert.equal(rBig.ok, true);
            assert.equal(rBig.existed, true);
            assert.equal(rBig.existing, bigContent);

            // 3. Exceeds maxBytes -> fails closed without truncation
            const rTooBig = readExistingForAppend(bigFile, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws, maxBytes: 1024 });
            assert.equal(rTooBig.ok, false);
            assert.match(rTooBig.error, /exceeding the 1024-byte safe append limit/);

            // 4. Non-UTF-8 bytes -> fails closed (no U+FFFD corruption)
            const gbkFile = join(ws, 'gbk.txt');
            writeFileSync(gbkFile, Buffer.from([0xbd, 0xf1, 0xcc, 0xec, 0xff, 0xfe]));
            const rGbk = readExistingForAppend(gbkFile, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws });
            assert.equal(rGbk.ok, false);
            assert.match(rGbk.error, /not valid UTF-8/);

            // 5. Binary NUL bytes -> fails closed
            const binFile = join(ws, 'bin.dat');
            writeFileSync(binFile, Buffer.from([0x41, 0x42, 0x00, 0x43]));
            const rBin = readExistingForAppend(binFile, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws });
            assert.equal(rBin.ok, false);
            assert.match(rBin.error, /binary NUL bytes/);

            // 6. Directory -> fails closed
            const subDir = join(ws, 'subdir');
            mkdirSync(subDir);
            const rDir = readExistingForAppend(subDir, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws });
            assert.equal(rDir.ok, false);
            assert.match(rDir.error, /not a regular file/);

            // 7. Sandbox boundaries: read-only & outside writableRoots
            const outsideFile = join(outside, 'secret.txt');
            writeFileSync(outsideFile, 'secret', 'utf8');
            const rOut = readExistingForAppend(outsideFile, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws });
            assert.equal(rOut.ok, false);
            assert.match(rOut.error, /outside allowed writable roots/);

            const rRo = readExistingForAppend(bigFile, { sandboxMode: 'read-only', writableRoots: [ws], workDir: ws });
            assert.equal(rRo.ok, false);
            assert.match(rRo.error, /read-only sandbox mode/);

            // 8. danger-full-access allows outside
            const rFull = readExistingForAppend(outsideFile, { sandboxMode: 'danger-full-access', writableRoots: [ws], workDir: ws });
            assert.equal(rFull.ok, true);
            assert.equal(rFull.existing, 'secret');

            // 9. Symlink escaping workspace is rejected in workspace-write
            const escapeLink = join(ws, 'escape-link.txt');
            try {
                symlinkSync(outsideFile, escapeLink, 'file');
                const rLink = readExistingForAppend(escapeLink, { sandboxMode: 'workspace-write', writableRoots: [ws], workDir: ws });
                assert.equal(rLink.ok, false);
                assert.match(rLink.error, /outside allowed writable roots/);
            }
            catch {
                // Skip symlink sub-check on Windows environments without symlink privilege.
            }
        }
        finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('handleHook write_file(Append=true) never calls DSH write when raw read fails and never merges formatted read output', async () => {
        const root = mkdtempSync(join(tmpdir(), 'agy-hook-append-'));
        const ws = join(root, 'ws');
        const geminiDir = join(root, 'gemini');
        mkdirSync(ws, { recursive: true });
        mkdirSync(geminiDir, { recursive: true });
        try {
            const gbkFile = join(ws, 'legacy.txt');
            writeFileSync(gbkFile, Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xff]));
            const utf8File = join(ws, 'notes.txt');
            writeFileSync(utf8File, 'first line\n', 'utf8');

            const dshCalls = [];
            const runtime = Object.create(AntigravityRuntime.prototype);
            const turn = new AcpTurn('t1', true);
            const conv = {
                sessionId: 'agy-s1',
                tag: 'conv1',
                accountId: 'default',
                sessionCwd: ws,
                sandboxMode: 'workspace-write',
                writableRoots: [ws],
                hookDshSchemas: makeSchemas(),
                hookSeq: 0,
                turn,
            };
            runtime.slots = new Map([['default', { layout: { geminiDir, workspace: ws } }]]);
            runtime.findHybridConversation = () => conv;
            let writeAttempts = 0;
            runtime.parkAndAwaitDshTool = async (_conv, _turn, name, args) => {
                dshCalls.push({ name, args });
                if (name === 'read') {
                    // Formatted DSH read output with line numbers (must NEVER end up in written content!)
                    return { content: [{ type: 'text', text: '1: first line\n[truncated]' }], isError: false };
                }
                if (name === 'write') {
                    writeAttempts++;
                    if (writeAttempts === 1) {
                        return { content: [{ type: 'text', text: 'FS_NOT_OBSERVED: file has not been read first' }], isError: true };
                    }
                    return { content: [{ type: 'text', text: 'OK' }], isError: false };
                }
                return { content: [{ type: 'text', text: 'OK' }], isError: false };
            };

            // Case A: non-UTF-8 existing file -> denied BEFORE any DSH write call, original bytes untouched
            const denyRes = await runtime.handleHook({
                conversationId: 'agy-s1',
                toolName: 'write_file',
                args: { Path: gbkFile, Content: 'append', Append: true },
                cwd: ws,
            });
            assert.equal(denyRes.decision, 'deny');
            assert.match(denyRes.reason, /not valid UTF-8/);
            assert.equal(dshCalls.length, 0);
            assert.deepEqual(readFileSync(gbkFile), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xff]));

            // Case B: valid UTF-8 existing file + FS_NOT_OBSERVED retry -> read only satisfies observation, content stays pure raw bytes + append
            const allowRes = await runtime.handleHook({
                conversationId: 'agy-s1',
                toolName: 'write_file',
                args: { file_path: utf8File, Content: 'second line\n', Append: true },
                cwd: ws,
            });
            assert.equal(allowRes.decision, 'allow');
            assert.equal(dshCalls.length, 3); // write (FS_NOT_OBSERVED) -> read (observe) -> write (retry)
            assert.equal(dshCalls[0].name, 'write');
            assert.equal(dshCalls[1].name, 'read');
            assert.equal(dshCalls[2].name, 'write');
            assert.equal(dshCalls[2].args.content, 'first line\nsecond line\n');
            assert.ok(!dshCalls[2].args.content.includes('1: '));
        }
        finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('P0-2: edit_file parameter alias tolerance and Edits rejection', () => {
    it('accepts DSH-style file_path/old_string/new_string and backfills canonical shadow overwrite fields', () => {
        const root = mkdtempSync(join(tmpdir(), 'agy-edit-alias-'));
        const ws = join(root, 'ws');
        const shadowRoot = join(root, 'shadow');
        mkdirSync(ws, { recursive: true });
        try {
            const schemas = makeSchemas();
            const args = { file_path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' };
            const res = translateHookCall('edit_file', args, ws, schemas);
            assert.equal(res.ok, true);
            assert.equal(res.call.dshToolName, 'edit');
            assert.equal(res.call.dshArgs.file_path, join(ws, 'src', 'app.ts'));
            assert.equal(res.call.dshArgs.old_string, 'const a = 1;');
            assert.equal(res.call.dshArgs.new_string, 'const a = 2;');
            assert.equal(res.call.dshArgs.replace_all, true);

            // Shadow overwrite must backfill Target & Replacement so agy's mirror edit succeeds
            const decision = buildHookOverwriteDecision({
                toolName: 'edit_file',
                args,
                translated: res.call,
                dshResult: { content: [{ type: 'text', text: 'OK' }], isError: false },
                preEditContent: undefined,
                shadowRoot,
                sessionTag: 's1',
                workDir: ws,
                seq: 1,
            });
            assert.equal(decision.decision, 'allow');
            assert.equal(decision.overwrite.Target, 'const a = 1;');
            assert.equal(decision.overwrite.Replacement, 'const a = 2;');
            assert.equal(readFileSync(decision.overwrite.Path, 'utf8'), 'const a = 1;');

            // Deletion with empty new_string is allowed
            const delRes = translateHookCall('edit_file', { file_path: 'a.txt', old_string: 'remove me', new_string: '' }, ws, schemas);
            assert.equal(delRes.ok, true);
            assert.equal(delRes.call.dshArgs.new_string, '');

            // Missing/empty Target is rejected cleanly instead of forwarding ""
            const emptyTarget = translateHookCall('edit_file', { file_path: 'a.txt', new_string: 'x' }, ws, schemas);
            assert.equal(emptyTarget.ok, false);
            assert.match(emptyTarget.error, /non-empty Target/);
        }
        finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('rejects batch Edits/edits array on edit_file with clear guidance', () => {
        const schemas = makeSchemas();
        const r1 = translateHookCall('edit_file', {
            Path: 'a.txt',
            Edits: [{ Target: 'foo', Replacement: 'bar' }],
        }, '/tmp', schemas);
        assert.equal(r1.ok, false);
        assert.match(r1.error, /does not support batch Edits array/i);

        const r2 = translateHookCall('edit_file', {
            file_path: 'a.txt',
            edits: [{ old_string: 'foo', new_string: 'bar' }],
        }, '/tmp', schemas);
        assert.equal(r2.ok, false);
        assert.match(r2.error, /does not support batch Edits array/i);
    });
});

describe('Upstream 403 VALIDATION_REQUIRED interception, DB enrichment, and redaction', () => {
    it('classifies standalone ⚠ Verification Required (including split chunks) without false-firing on normal prose', () => {
        assert.deepEqual(classifyAgentNotice('\n⚠ Verification Required\n', false), {
            kind: 'verification-required',
            message: '⚠ Verification Required',
        });
        assert.deepEqual(classifyAgentNotice('\n⚠', false), { kind: 'hold' });
        assert.deepEqual(classifyAgentNotice('\n⚠ Verification', false), { kind: 'hold' });
        assert.deepEqual(classifyAgentNotice('\n⚠ Verification Required', false), { kind: 'hold' });
        assert.deepEqual(classifyAgentNotice('\n⚠ Verification Required', true), {
            kind: 'verification-required',
            message: '⚠ Verification Required',
        });
        // Normal prose mentioning Verification Required without warning mark or followed by regular text must emit
        assert.deepEqual(classifyAgentNotice('Verification Required is a Google error.', false), { kind: 'emit' });
        assert.deepEqual(classifyAgentNotice('Verification Required', true), { kind: 'emit' });
        assert.deepEqual(classifyAgentNotice('⚠ Verification Required for step 2: please check.', false), { kind: 'emit' });
    });

    it('parses step_type=17 VALIDATION_REQUIRED from SQLite DB while redacting sensitive plt= validation_url', () => {
        const root = mkdtempSync(join(tmpdir(), 'agy-val-db-'));
        const dbPath = join(root, 'session.db');
        try {
            const db = new DatabaseSync(dbPath);
            db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB, step_payload BLOB)');
            const nowSec = Math.floor(Date.now() / 1000);
            const rawPayload = Buffer.from(
                'Verification Required\n'
                + 'PERMISSION_DENIED (code 403): Verify your account to continue.\n'
                + 'TraceID: 0xbfbf3f38ee719a2c\n'
                + 'Headers: {"X-Cloudaicompanion-Trace-Id":["bfbf3f38ee719a2c"]}\n'
                + '{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"VALIDATION_REQUIRED","domain":"cloudcode-pa.googleapis.com","metadata":{'
                + '"validation_error_message":"Verify your account to continue.",'
                + '"validation_learn_more_url":"https://support.google.com/accounts?p=al_alert",'
                + '"validation_url":"https://accounts.google.com/v3/signin/continue?plt=SECRET_ONE_TIME_TOKEN_12345&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini"}}',
                'utf8',
            );
            db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
                .run(83, 17, 3, makeMetadataWithTimestamp(nowSec), rawPayload);
            db.close();

            const parsed = parseVerificationPayload(rawPayload);
            assert.equal(parsed?.status, 403);
            assert.equal(parsed?.reason, 'VALIDATION_REQUIRED');
            assert.equal(parsed?.domain, 'cloudcode-pa.googleapis.com');
            assert.equal(parsed?.upstreamMessage, 'Verify your account to continue.');
            assert.equal(parsed?.learnMoreUrl, 'https://support.google.com/accounts?p=al_alert');
            assert.equal(parsed?.traceId, 'bfbf3f38ee719a2c');
            assert.ok(!JSON.stringify(parsed).includes('SECRET_ONE_TIME_TOKEN_12345'));
            assert.ok(!JSON.stringify(parsed).includes('plt='));

            const fromDb = readVerificationNotice(dbPath, 80, (nowSec - 10) * 1000);
            assert.equal(fromDb?.idx, 83);
            assert.equal(fromDb?.traceId, 'bfbf3f38ee719a2c');
            // Cursor already past 83 returns undefined
            assert.equal(readVerificationNotice(dbPath, 83, (nowSec - 10) * 1000), undefined);
        }
        finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('pumpStep suppresses ⚠ Verification Required text and throws enriched AUTH 403 error without leaking plt=', async () => {
        const turn = new AcpTurn('v1', true);
        turn.onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '\n[agy] read_file: r01.png\n' } });
        turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠' } });
        turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' Verification Required' } });
        turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

        const chunks = [];
        let caught;
        try {
            for await (const chunk of pumpStep(turn, {
                parkSettleMs: 10,
                maxContinuations: 0,
                continuePrompt: () => {},
                cancel: () => {},
                recordUsage: () => {},
                enrichAgentFailure: async (err) => {
                    assert.equal(isVerificationRequiredFailure(err), true);
                    return verificationRequiredError({
                        accountId: 'default',
                        reason: 'VALIDATION_REQUIRED',
                        upstreamMessage: 'Verify your account to continue.',
                        learnMoreUrl: 'https://support.google.com/accounts?p=al_alert',
                        traceId: 'bfbf3f38ee719a2c',
                    });
                },
            })) {
                chunks.push(chunk);
            }
        }
        catch (err) {
            caught = err;
        }

        // No visible text chunk containing ⚠ Verification Required leaked to transcript
        const textDeltas = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
        assert.equal(textDeltas, '');
        assert.ok(caught);
        assert.equal(caught.code, 'AUTH');
        assert.equal(caught.failure?.status, 403);
        assert.equal(isVerificationRequiredFailure(caught), true);
        assert.match(caught.message, /HTTP 403 PERMISSION_DENIED \(VALIDATION_REQUIRED\)/);
        assert.match(caught.message, /账号槽位 default/);
        assert.match(caught.message, /https:\/\/support\.google\.com\/accounts\?p=al_alert/);
        assert.match(caught.message, /TraceID: bfbf3f38ee719a2c/);
        assert.ok(!caught.message.includes('plt='));
    });

    it('runtime.pump preserves warm ACP session when upstream returns 403 VALIDATION_REQUIRED while worker is alive', async () => {
        const root = mkdtempSync(join(tmpdir(), 'agy-pump-val-'));
        const geminiDir = join(root, 'gemini');
        const convDir = join(geminiDir, 'agy', 'conversations');
        mkdirSync(convDir, { recursive: true });
        try {
            const dbPath = join(convDir, 'sess-warm.db');
            const db = new DatabaseSync(dbPath);
            db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, error_details BLOB, step_payload BLOB)');
            const nowSec = Math.floor(Date.now() / 1000);
            const rawPayload = Buffer.from(
                'Verification Required\nPERMISSION_DENIED (code 403): Verify your account to continue.\n'
                + 'TraceID: 0xdeadbeef1234\n'
                + '{"reason":"VALIDATION_REQUIRED","domain":"cloudcode-pa.googleapis.com","metadata":{"validation_error_message":"Verify your account to continue.","validation_learn_more_url":"https://support.google.com/accounts?p=al_alert","validation_url":"https://accounts.google.com/v3/signin/continue?plt=TOP_SECRET_PLT"}}',
                'utf8',
            );
            db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
                .run(12, 17, 3, makeMetadataWithTimestamp(nowSec), rawPayload);
            db.close();

            const runtime = Object.create(AntigravityRuntime.prototype);
            const warnings = [];
            let persisted = 0;
            let forgotten = 0;
            runtime.host = {
                config: { parkSettleMs: 10 },
                log: { warn: (m) => warnings.push(m), info: () => {} },
            };
            runtime.longDecodeContinuations = () => 0;
            runtime.degradeAction = () => 'observe';
            runtime.clearPendingHookInjections = () => {};
            runtime.persistConversation = () => { persisted++; };
            runtime.sessions = { forget: () => { forgotten++; } };

            const turn = new AcpTurn('w1', true);
            turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Verification Required\n' } });
            turn.events.push({ kind: 'done', result: { stopReason: 'end_turn' } });

            const conv = {
                key: 'main',
                dshSessionId: 'dsh-1',
                sessionId: 'sess-warm',
                purpose: 'main',
                stepCursor: 10,
                dirty: false,
                promptGen: 1,
                process: { alive: true },
                reportedToolCalls: new Map(),
                pendingHookInjections: [],
                turn,
            };
            const slot = { layout: { id: 'default', geminiDir } };
            const proc = { cancel: () => {} };

            let caught;
            try {
                for await (const _ of runtime.pump(conv, slot, proc, { model: 'gemini-4-neon' }, 'high', { nextKnownIds: [], requestKey: 'k1' })) {
                    // consume
                }
            }
            catch (err) {
                caught = err;
            }

            assert.ok(caught);
            assert.equal(caught.code, 'AUTH');
            assert.equal(caught.failure?.status, 403);
            assert.equal(isVerificationRequiredFailure(caught), true);
            assert.match(caught.message, /0xdeadbeef1234/);
            assert.ok(!caught.message.includes('TOP_SECRET_PLT'));
            assert.equal(conv.dirty, false);
            assert.equal(persisted, 1);
            assert.equal(forgotten, 0);
            assert.equal(warnings.length, 1);
            assert.ok(!warnings[0].includes('TOP_SECRET_PLT'));
        }
        finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
