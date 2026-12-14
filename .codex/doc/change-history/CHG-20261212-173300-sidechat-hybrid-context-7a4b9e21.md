# 变更追溯 CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21

- change_id: `CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21`
- schema: `2`
- mode: `light`
- baseline_sha: `2d8dcfb6c202bededd4472f0d0648b82b4173cd8`

## 本次需求

修复本机定制的 `dsh-plugin-subscriptions`（`vendor/antigravity-bridge`）在 `engineMode: 'hybrid'` / `'native'` 模式下，导致 `@lonejade/dsh-side-chat` 侧边聊天丢失主对话上下文且失去目录/文件检索能力的问题：

1. 现场证据：`C:\Users\honor\.dsh\cache\antigravity-acp\session-index.json` 中侧边会话 `sidechat.session-ac198b59-8f57-426d-ba7a-1ceaf4abfdf6.0 ~ .3` 的 `systemHash` 全部为 `12ae32cb1ec02d01eda3581b`（即 `digest("")` 空串哈希），说明 `@lonejade/dsh-side-chat` 通过 `complete: true` 注入的 `side-chat` 系统提示词（行为规则与主对话最近 12 条 / 6000 字摘录）被 `prepareNativeRequest` / `extractPersonaSuffix` 全部丢弃；
2. 同时，`tool-bridge.js` 在 `hybrid` 模式下将 `glob`、`grep` 从 DSH MCP 桥接中滤除，而侧边聊天只读 preset 不提供 `bash`/`pwsh`，`agy` 又无内置 `glob`/`grep`，导致侧边会话无法列目录或搜文件。

## 目标文件

- file: `vendor/antigravity-bridge/history.js`
- file: `vendor/antigravity-bridge/index.js`
- file: `vendor/antigravity-bridge/tool-bridge.js`
- file: `test/antigravity-handoff-compaction.mjs`
- file: `CHANGELOG.md`
- file: `package.json`（JSON 格式不支持注释入口，豁免文件级注释入口）
- file: `.codex/doc/change-history/CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21.md`

## 当前有效约束

- constraint: `vendor/antigravity-bridge/history.js::extractPersonaSuffix` | `d6fa28c` / `test/antigravity-handoff-compaction.mjs` | 常规 DSH 会话在 `hybrid`/`native` 模式下仍必须丢弃 DSH 内置壳层与工具样板，仅保留 `deployment:persona-suffix`；辅助用途（`compaction`、`session-title`、`title`）必须跳过注入；空 `personaSuffixHint` 在含内置锚点的常规会话上必须继续抑制提取。
- constraint: `vendor/antigravity-bridge/acp-session.js::historyPrefixIntact` | `acp-session.js` | `systemHash` 变化会触发 ACP 会话重建并中断进行中的工具调用回合，因此进入 `systemIdentity` 的文本不能携带每步跳变的毫秒级时间戳。
- constraint: `vendor/antigravity-bridge/tool-bridge.js::filterToolsForEngineMode` | `tool-bridge.js` | 常规带 Shell（`bash`/`pwsh`）会话在 `hybrid`/`native` 模式下保持原有工具过滤集合不变，避免改动常规会话工具集与缓存。

## 相关历史处理

- history: `d6fa28c` | 扩展 | `d6fa28c` 仅在 `system-prompt/assemble` 观察 `deployment:persona-suffix`，并在无内置锚点时返回空串；本次扩展为同时识别 `side-chat` 段与任意无内置锚点的 `complete: true` 自定义完整系统提示词，且不破坏原有全部 `persona.suffix` 回归用例。

## 最终方案理由

1. **`vendor/antigravity-bridge/history.js`**：新增 `SIDE_CHAT_SECTION = 'side-chat'` 与 `stripVolatilePromptTime()`，剥离侧边聊天每步变动的 `当前时间：<ISO>` 行，保持 `systemHash` 在同上下文多步工具调用与多轮对话间稳定；`extractPersonaSuffix()` 在命中非空 hint 时直接返回，在无任何 DSH 内置段落锚点（`lastAnchor < 0`）或命中侧边聊天首段标识时保留完整规范化文本，含内置锚点的常规会话完全沿用原有 Tier-1/Tier-2 逻辑。
2. **`vendor/antigravity-bridge/index.js`**：在 `system-prompt/assemble` 只读观察回调中，若 `result.sections` 存在 `side-chat` 段，记录其去时间戳渲染文本供 Tier-1 精确匹配（即使主对话摘录正文引用了 DSH 样板句也不会被锚点误切）。
3. **`vendor/antigravity-bridge/tool-bridge.js`**：在 `filterToolsForEngineMode` 中判断 `tools` 是否包含 `bash` 或 `pwsh`；当无 Shell 工具时保留 `glob` 与 `grep` 暴露在 DSH MCP 桥接上，恢复只读侧边会话的目录与代码搜索能力。
4. **`package.json` / `CHANGELOG.md`**：递增本地版本至 `0.9.14-local.26` 并记录变更，打包后通过 `apply-and-hmr.cjs` 热更新至本机桌面端 `C:\Users\honor\.dsh\profiles\desktop`。

## 已否决方案

1. **直接把侧边聊天 `buildPrompt()` 原文（含毫秒级 `当前时间`）写入 `systemIdentity`**：已否决，原因是在同一回合工具调用返回后的下一步 `buildPrompt()` 会生成新时间戳，导致 `historyPrefixIntact` 判定 `systemHash` 变化并触发 `dropTurn` 反复重建 ACP 会话、击穿缓存。
2. **对所有 `hybrid` 会话无条件把 `glob`/`grep` 从 `NATIVE_OVERLAPPING_DSH_TOOLS` 移除**：已否决，原因是常规带 Shell 会话已有 `run_command`/`pwsh`，无条件改动会影响全部现有常规会话的 `knownTools`；仅在无 Shell 工具的只读会话中保留 `glob`/`grep` 影响面最小。

## 真实验证

- validation: passed

1. `node --test test/antigravity-handoff-compaction.mjs`（2026-12-12 17:34，退出码 0）：21/21 通过，覆盖原有 19 项 + 新增 2 项侧边聊天上下文保留、时间戳稳定缓存复用、主对话推进刷新及只读工具过滤回归测试。
2. `node --test test/bridge-bundle.mjs`（2026-12-12 17:35，退出码 0）：3/3 通过。
3. `pnpm build`（2026-12-12 17:34，退出码 0）：`tsc && tsdown` 构建通过。
4. `pnpm pack --pack-destination D:\personal\deepseek-harness\.tmp\subscriptions-local26-20261212`（2026-12-12 17:36，退出码 0）：生成 `dsh-plugin-subscriptions-0.9.14-local.26.tgz`（205 文件，`tgzSha256=bf63266129d30baba17c0671f5ac2a5072737a37bd4d0683be36c61057fbab15`，`treeHash=67fd45af0453e1bb9e6550fa9e00aebc550fffb23d54b3c50bf815a7cb3ef5fc`）。
5. 附注：`pnpm test` 在仓库既有未改动文件 `test/codex-websocket.spec.ts` 上存在既有 TS 类型报错（本次未触及该文件）。
6. 三端热更新实机部署与验证（2026-12-12 17:37–22:22，均退出码 0，汇总回执 `D:\personal\deepseek-harness\.tmp\subscriptions-local26-20261212\RESULT.json`）：
   - **本机 Laptop（`LAPTOP-95JL95Q4`，`C:\Users\honor\.dsh\profiles\desktop`）**：`version: 0.9.14-local.26`、`auditedFiles: 205`、`treeHash: 67fd45af...ef5fc`、PID `15448` 零重启保持、`hmrReceipt.application: "applied"`、`warnings: []`、`activePlugins: 15`、`hasAntigravity: true`，回滚备份 `C:\Users\honor\.dsh\updates\subscriptions-local26-20261212\rollback`。
   - **Ubuntu（`OptiPlex`，`/home/catcatchcatast/.dsh/profiles/web-rc1-20260908`）**：`version: 0.9.14-local.26`、`auditedFiles: 205`、`treeHash: 67fd45af...ef5fc`、PID `451304`（端口 `3080`）零重启保持、`hmrReceipt.application: "applied"`、`warnings: []`、`activePlugins: 13`、`hasAntigravity: true`，回滚备份 `/home/catcatchcatast/.dsh/plugin-updates/subscriptions-local26-20261212/rollback`。
   - **Home（`WIN-2BBJHIRQPGG`，`C:\Users\Administrator\.dsh\profiles\desktop`）**：`version: 0.9.14-local.26`、`auditedFiles: 205`、`treeHash: 67fd45af...ef5fc`、PID `24680`（端口 `49600`）零重启保持、`hmrReceipt.application: "applied"`、`warnings: []`、`activePlugins: 15`、`hasAntigravity: true`，回滚备份 `C:\Users\Administrator\.dsh\updates\subscriptions-local26-20261212\rollback`。

## 前序记录

- previous: none

## 最小补丁复核

- 状态：已完成
