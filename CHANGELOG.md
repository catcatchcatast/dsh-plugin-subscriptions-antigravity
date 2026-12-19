# 变更记录

## 0.9.14-local.33

- **流中途断连（`STREAM_CLOSED`，含 Codex WebSocket `code=1012` 服务端重启）启用 DSH 宿主步骤级无感自动重试，并提前轮换长连接**（`src/providers/rate-limit.ts`、`src/providers/codex-websocket.ts`）：
  - 在 `subscriptionRetryPolicy()` 的 `retryableCodes` 中显式纳入官方已支持的 `STREAM_CLOSED`（与 `EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT` 并列）；当上游 WebSocket（如 `code=1012 Service Restart`）或 SSE 在吐字中途断流时，DSH 宿主会自动丢弃残缺的 `assistant/attempt` 并由 `dsh-llm-retry` 退避重建新连接无缝重跑当前步，既不拼重半截文字也不再中断长任务。
  - 将 `CODEX_WS_MAX_AGE_MS` 从 55 分钟收紧至 45 分钟，在步骤间隙提前平滑切换新 WebSocket，减少长任务在接近上游 60 分钟连接上限时撞断流的概率。
- Enable seamless host-level retry on `STREAM_CLOSED` and proactively rotate long-lived Codex WebSockets (`rate-limit.ts`, `codex-websocket.ts`): include `STREAM_CLOSED` in `subscriptionRetryPolicy()` `retryableCodes` so DSH `dsh-llm-retry` cleanly discards partial `assistant/attempt` streams and retries on a fresh socket after upstream `code=1012` / SSE mid-stream drops without duplicating output, and tighten `CODEX_WS_MAX_AGE_MS` from 55m to 45m.

## 0.9.14-local.32

- **彻底防止坏图/缺附件卡死会话（含纯内存 PNG 无损自愈）**（`src/translate/resolved.ts`、`vendor/antigravity-bridge/index.js`、`src/providers/codex-websocket.ts`）：
  - 发送前对 PNG 附件执行零外部依赖的 chunk 与 CRC32 校验（健康 PNG 走快速直通路径，零解压开销）；针对 `draw.io` 导出 `.drawio.png` 等常见异常（`zTXt` 元数据块 CRC 错误或末尾 `IEND` 被截断而 `IHDR`/`IDAT` 像素流完好），自动在内存中剔除坏辅助块、校验 `IDAT` 解压完整并补齐标准 12 字节 `IEND` 后正常发给 Codex / Claude / Grok / Copilot / Antigravity（直接解救卡死的 `session-511fffb2`）；
  - 对真正截断/无法解码的 PNG、截断 JPEG/WebP、0 字节图片或底层 `readImage` 读取报错的缺失附件，仅将该图片块安全降级为文本占位符，绝不阻断或卡死整条会话；同时 Codex WebSocket 将 `400` / `could not parse image` 归类为不可重试的 `HTTP_400`，杜绝 10 次重试死循环。
- **修复 Codex WebSocket 正在流式吐字时被 `account_cleared` 中途强杀（`STREAM_CLOSED`）**（`src/providers/codex-websocket.ts`）：
  - `CodexWebSocketPool.clearAccount()`（由刷新模型目录/设置变更触发）遇到正在流式输出的 `inUse` 连接时，仅将其从连接池摘除（保证后续请求绝不复用），不再向活跃流发送 `code=1000 account_cleared` 强行断连，待本轮完成后由 `release()` 自动关闭（解决 `session-0a1e9ecd` 第 129 轮第 30 步中途断流）。
- Prevent corrupt/missing images from bricking sessions and protect active Codex WebSocket streams from mid-turn `account_cleared` eviction (`resolved.ts`, `vendor/antigravity-bridge/index.js`, `codex-websocket.ts`): repair malformed PNGs (e.g. draw.io bad-CRC `zTXt` / truncated `IEND`) in memory, degrade undecodable PNG/truncated JPEG/WebP/empty/unreadable attachments to single-block text placeholders, classify bad-image WS errors as non-retryable `HTTP_400`, and detach (rather than force-close) in-flight Codex WebSockets on `clearAccount()`.

## 0.9.14-local.31

- **加固 Antigravity `agy` Worker 实验/模型初始化校验，严禁放行无 MCP 的残缺 Worker，且 `session/load` 瞬态失败绝不误毁原会话缓存**（`vendor/antigravity-bridge/usage-db.js` / `runtime.js`）：
  - `workerMissedExperiments()` 同步识别 `Failed to poll FetchAvailableModels` 与 `Failed to refresh experiments after sign-in`（避免代理 TLS 超时仅命中模型轮询失败时漏拦，如 Worker 8 现场）。
  - `session/load` 与 `session/new` 在第 2 次重试后若仍缺失上游实验/模型配置，直接关闭残缺 Worker（`session/new` 同步清理孤儿库）并抛出可重试的 `TRANSPORT` 错误，绝不放行 12 工具无 MCP 的残缺 Worker 污染对话或击穿前缀缓存。
  - `tryResumePersistedSession()` 捕获 `TRANSPORT` / `TIMEOUT` / `AUTH` / `ABORTED` / `429` 时直接透传错误、**不再调用 `sessions.forget(dshId)` 回退 `session/new`**，确保重试继续走 `session/load` 复用原会话与 KV 前缀缓存。
- Harden Antigravity worker init-experiment guard and preserve prompt cache on transient `session/load` failures (`usage-db.js`, `runtime.js`): detect `Failed to poll FetchAvailableModels` / `Failed to refresh experiments after sign-in` in `workerMissedExperiments()`, refuse to run degraded workers without MCP after retry by closing them and throwing retryable `TRANSPORT`, and never `forget` persisted sessions or fall back to `session/new` on transient `TRANSPORT`/`TIMEOUT`/`AUTH`/`ABORTED`/`429` errors.

## 0.9.14-local.30

- **修复 Antigravity 额度查询因 `SSH_CONNECTION` / `DISPLAY` 覆盖导致系统密钥环失效与超时的问题**（`vendor/antigravity-bridge/quota.js`、`src/client/subscriptions-rpc.ts`）：
  - 移除 `quota.js` 中会破坏 `agy` 密钥环读取的 `SSH_CONNECTION`、`DISPLAY: ''`、`WAYLAND_DISPLAY: ''`、`CI: 'true'` 环境变量覆盖（仅保留 `NO_BROWSER=1` 及非 Windows 的 `BROWSER=/bin/false`），彻底解决 Windows 凭据管理器跳过与 Ubuntu XFCE 密钥环卡死导致的 45s 超时及前端 `signal timed out`。
  - 优先调用 `agy 1.6.0+` 原生非交互子命令 `agy usage --json`（未登录时 1 秒快速返回，绝不触发浏览器 OAuth 弹窗）；检测到 `agy 1.5.x`（`unexpected argument "usage"`）时自动记住并无缝回退到 `agy -p /usage --output-format json`。
  - 将前端 `antigravityQuota` 徽章 RPC 超时从 20s 放宽至 35s，单次 CLI 超时收敛至 25s，避免冷启动首查误触发客户端超时。
- Fix Antigravity quota timeout (`signal timed out`) on `agy 1.5.x` and `1.6.0+`: stop injecting `SSH_CONNECTION`/`DISPLAY=''`/`WAYLAND_DISPLAY=''`/`CI='true'` in `quota.js` (which broke OS keyring token storage on Windows and Linux desktop), prefer native non-interactive `agy usage --json` on `agy 1.6+` with remembered fallback to `agy -p /usage --output-format json` on `agy 1.5.x`, and raise `antigravityQuota` client RPC timeout to 35s.

## 0.9.14-local.29

- **Antigravity Bridge 全面兼容 `agy 1.5.x` 与 `1.6.0+`**（`vendor/antigravity-bridge/acp-session.js` / `tool-bridge.js` / `usage-db.js`）：
  - `hybrid` / `native` 模式挂载 `dsh` MCP 服务时同步下发 `eagerMcpServers: ['dsh']`；
  - `tool-bridge.js` 新增 `call_mcp_tool` 懒加载分发器回退识别，严格校验 `dsh` / `dsh_<8hex>` 服务名及会话 `allowedTools` 白名单，同时 `usage-db.js` 将 `call_mcp_tool` 视为有效桥接声明，避免误判淘汰 `agy 1.6+` worker。
- **消除未耗尽额度提前锁冷却**（`vendor/antigravity-bridge/runtime.js`、`src/providers/pool-health.ts` / `pool-usage.ts` / `pool.ts`）：
  - Antigravity 单桥模式彻底取消本地冷却锁，直接透传上游错误并清理残余冷却状态；
  - 合并上游 `#258` 与 `1f99b87`：账号级配额冷却上限封顶 1 小时（保留真实 `retryUntil`），选路时用最新用量对账释放过期窗口并保留单成员池瞬态保护。
- **Antigravity 额度持久缓存、15 分钟 SWR、防弹窗与消除虚假 `ACP process stopped`**（`vendor/antigravity-bridge/quota.js` / `config.js` / `runtime.js`、`src/client/AntigravityUsage.tsx` / `SubscriptionUsageBadge.tsx`、`src/providers/pool-usage.ts`）：
  - 修复 `sweep()` / `applyAccounts()` 回收空闲 worker 时先停进程再清状态导致常驻误报 `ACP process stopped` 的缺陷；
  - 桥接侧落盘原子缓存 `<primaryHome>/quota-cache.json`、强制无头环境变量（阻止 Ubuntu 弹出 Google 登录页）、增加 1 次瞬态自动重试，失败时保留上次分组与 `updatedAt`；前端按宿主维度持久化至 `localStorage` 并在报错时继续展示历史额度、去重报错行，全局用量 SWR 周期统一为 15 分钟。
- **Codex `client_version` 兜底加固与 PTC SDK 前缀优化**（`src/providers/codex.ts` / `npm-cli-version.ts` / `codex-client-version.ts`、`src/index.ts`）：
  - 内置兜底版本从 `0.153.4` 升至 `0.179.0`，npm 查询超时放宽至 15s、失败重试冷却缩至 1m，并将已解析高水位版本持久化到 `cli-versions.json`；
  - 吸收 `NaghtSieger` 修复：对 `gpt-6.3-astra` 自动将 DSH PTC `Program-only SDK bindings:` 代码块移至 `input[0]`（`role: 'developer'`，可通过 `DSH_CODEX_SDK_PREFIX=0` 关闭）。
- **合并上游 `v0.11.1` 稳定补丁**：
  - 兼容 DSH 0.3.0 RC 与 React 19（`package.json` `peerDependencies`、`tsdown.config.ts`、`useRef` 签名），合并 Codex 重置卡资格判断与账号绑定（`#253` / `5f8d919`）。
- Compatibility & stability release `0.9.14-local.29`: support both `agy 1.5.x` and `1.6.0+` (`eagerMcpServers` + `call_mcp_tool` whitelist fallback), remove Antigravity local cooldown locks and port upstream `#258`/`1f99b87` cooldown reconciliation, fix false `ACP process stopped` on idle worker recycle, add headless 15m SWR disk+browser quota caching with fallback display and transient retry, harden Codex `client_version` fallback (`0.179.0`, 15s timeout, persisted high-water mark) + `gpt-6.3-astra` PTC SDK prefix placement, and port upstream `v0.11.1` DSH 0.3.0 RC / React 19 / Codex reset-card patches.

## 0.9.14-local.28

- 适配 DSH `0.3.0-rc.2` 图片读取协议：向 `readImageRequest` 同步传入 `maxImageBytes` 与 `imageTargetBytes`（`src/translate/resolved.ts`、`vendor/antigravity-bridge/index.js`、`test/image-request-limit.spec.ts`）。
- Pass `maxImageBytes` and `imageTargetBytes` to `readImageRequest` for DSH `0.3.0-rc.2` compatibility.

## 0.9.14-local.27

- Antigravity bridge（`vendor/antigravity-bridge/hook-bridge.js` / `runtime.js`）修复 `hybrid` 模式下两处文件工具缺陷（P0-2）：
  - **`write_file(Append=true)` 原字节安全追加**：移除经 DSH `read` 展示文本拼接 `existing` 的旧逻辑，新增 `readExistingForAppend`（上限 `16 MiB`），在读盘前按会话 `sandboxMode` / `writableRoots` 执行符号链接穿透校验；仅真实 `ENOENT` 允许新建空基准，读失败、非普通文件、超限、二进制 NUL 或非 UTF-8 均直接报错中止，绝不降级清空原文件或写脏行号/截断内容；`FS_NOT_OBSERVED` 触发的 `read` 仅用于满足观测门禁。
  - **`edit_file` 参数名串台容错与 `Edits` 拦截**：对 `edit_file` 误传批量 `Edits` / `edits` 数组直接清晰报错拦截；兼容 `file_path` / `filePath` / `old_string` / `new_string`（及 `replace_file_content` 的 `replace_all`），拦截空/缺失 `Target`（保留 `Replacement: ""` 删除语义），并在影子覆写 `buildHookOverwriteDecision` 中同步补齐规范字段与 `fallbackSeed`。
- Antigravity bridge（`vendor/antigravity-bridge/usage-db.js` / `conversation.js` / `runtime.js`）透传上游 `HTTP 403 VALIDATION_REQUIRED`（`⚠ Verification Required`）：
  - `classifyAgentNotice` 拦截独立带 `⚠` 标记的 `Verification Required` 通知（支持跨 chunk 缓冲、不误拦正常正文），读取 `<sessionId>.db` 中对应 `step_type = 17` 诊断信息并严格脱敏（绝不输出含 `plt=` 的一次性登录链接），抛出结构化 `LlmError('AUTH', { status: 403, requestId })` 与中文安全核验指引；在 `worker` 存活时保留热 ACP 会话与缓存。
- Fix `hybrid` file tools (`hook-bridge.js`, `runtime.js`): replace DSH `read` concatenation in `write_file(Append=true)` with sandbox-checked, size-bounded strict UTF-8 raw-byte reading (`readExistingForAppend`) that fails closed on any non-ENOENT error; support DSH-style `file_path`/`old_string`/`new_string` aliases (backfilling canonical shadow overwrite fields) and reject unsupported batch `Edits` arrays on `edit_file`. Surface upstream Google `HTTP 403 VALIDATION_REQUIRED` (`⚠ Verification Required`) as a structured `AUTH (403)` error with sanitized verification guidance (redacting `plt=` tokens) while preserving the warm ACP session.

## 0.9.14-local.26

- Antigravity bridge（`vendor/antigravity-bridge/history.js` / `index.js` / `tool-bridge.js`）修复 `hybrid` / `native` 模式下侧边聊天（`@lonejade/dsh-side-chat`）丢失主对话上下文及无法检索工作区目录的问题：
  - `system-prompt/assemble` 观察回调新增识别 `side-chat` 段，`extractPersonaSuffix` 兼容无 DSH 内置段落锚点的 `complete: true` 自定义完整系统提示词，将侧边聊天规则与主对话最近摘录（`## 主对话参考背景`）完整注入 `<user_rules>`；
  - 新增 `stripVolatilePromptTime` 剥离侧边聊天每步变动的毫秒级 `当前时间：<ISO>` 行，避免工具调用中途或同上下文多轮对话因 `systemHash` 变化反复重建 ACP 会话并击穿缓存，仅在主对话摘录真实推进时刷新；
  - `filterToolsForEngineMode` 在无 Shell 工具（无 `bash`/`pwsh`）的只读会话中保留 DSH MCP 桥接的 `glob` 与 `grep` 工具，恢复目录遍历与代码搜索能力，不影响常规带 Shell 会话的工具集与缓存。
- Preserve standalone `complete: true` custom prompts (such as `@lonejade/dsh-side-chat`) in `hybrid`/`native` Antigravity bridge while stripping volatile per-step `当前时间：<ISO>` lines to keep `systemHash` warm across tool steps, and retain MCP `glob`/`grep` tools on shell-less read-only sessions.

## 0.9.14-local.25

- Antigravity bridge（`vendor/antigravity-bridge/stream-proxy.js` / `conversation.js` / `runtime.js`）将 180s 模型空闲看门狗与 `AiStreamProxy` 的 L4 下行字节活跃度联动，避免长工具调用参数（如大型 `write_file`）在 `agy acp` 静默缓冲期间被误判为 `MODEL_IDLE` 并反复 `session/cancel`：
  - `AiStreamProxy` 在受监视 AI 流隧道上记录最近下行字节时间及 60s 滚动 1 秒分桶，新增 `getDownstreamActivity()`：要求存在活跃隧道、近 30s 有下行字节且窗口内累计 ≥ 3 个活跃秒与 ≥ 512 字节，精准过滤 1–2s 的定时元数据轮询（`fetchAvailableModels` / `loadCodeAssist`）与 TLS 握手。
  - `AcpTurn.watchIdleRecovery` 在 180s 看门狗到期时若 L4 下行流持续活跃，按 30s 步长顺延取消并受 600s（10 分钟）总上限约束；收到真实 ACP 进展即重置计时；`awaitingIdleCancel`（取消确认等待）阶段永不顺延。
- Integrate Antigravity bridge's 180s idle watchdog (`stream-proxy.js`, `conversation.js`, `runtime.js`) with `AiStreamProxy` L4 downstream byte activity: track rolling 1-second buckets on watched AI streaming tunnels (requiring an open tunnel, activity within 30s, ≥ 3 active seconds, and ≥ 512 bytes to reject 1–2s metadata polls) and defer `session/cancel` in 30s increments up to a 600s hard cap while never extending cancel-ack timeouts.

## 0.9.14-local.24

- Antigravity bridge（`vendor/antigravity-bridge/history.js` / `runtime.js` / `index.js`）在 `hybrid` / `native` 模式下保留 DSH `persona.suffix`（自定义模式附加规则，如进度汇报、Matt 工作流与委派约束）：
  - 通过只读监听宿主 `system-prompt/assemble` 精确观测已插值的 `deployment:persona-suffix`（按会话有界缓存），并内置按 DSH 尾部锚点提取的独立回退解析，继续丢弃 DSH 内置壳层与工具样板；辅助用途（`compaction` / `session-title` / `title`）自动跳过；合并进 `<user_rules>` 并参与 `systemHash`，变更时自动干净重建会话，保留下划线工具名与路径不被 `cloakProse` 拆断。
- Antigravity bridge（`vendor/antigravity-bridge/config.js` / `index.js` / `runtime.js`）新增按模型上下文上限配置 `modelContextWindows`（volatile），可单独收紧指定模型（如 `gemini-4-neon: 491520` 即 480K 窗口、80% ≈ 384K 自动压缩）并同步收缩冷回放字节预算 `replayHistoryBudgetBytes`，不影响同路由其他模型。
- 新增隐藏自适应路由 `deepseek-auto`（`src/providers/deepseek-auto.ts` / `src/index.ts`）：不在模型下拉菜单展示，按 `deepseek-account`（账号）优先 → `deepseek-official`（API Key）回退顺序转发 `resolveModel` / `stream` / 图片定价与目标投影；仅在未输出任何正文前发生认证、未注册、限流或传输失败时无感切换，已吐字或中止时不中途拼接。
- Preserve DSH `persona.suffix` custom-mode rules in `hybrid`/`native` Antigravity bridge via read-only `system-prompt/assemble` observation plus deterministic fallback extraction (skipping auxiliary compaction/title calls); add volatile per-model `modelContextWindows` overrides in `antigravity-bridge`; add hidden `deepseek-auto` adaptive route (`deepseek-account` first, falling back to `deepseek-official` before content emission) for compaction and internal calls.

## 0.9.14-local.23

- Codex 订阅接入按账号隔离的 WebSocket 增量续传（`codex-websocket.ts` / `codex.ts` / `http.ts` / `call-audit.ts` / `index.ts`，不触碰任何 AGY 文件）：
  - 连接池严格按 `(accountKey, sessionId)` 双键隔离并绑定 `accountId`、`accessToken` 与代理配置代际；切号、登出、token 刷新、代理变更、空闲超 5 分钟或满 55 分钟自动断连回收，杜绝跨账号串连接；同账号同会话并发请求走独立临时连接。
  - 使用逐项 SHA-256 前缀哈希计算 `previous_response_id` 增量，不常驻缓存历史 base64 图片字节；长图多轮工具调用仅上传本轮新增内容，`/compact` / 改消息 / 参数变化自动全量重建；`previous_response_id` 失效自动重连重发全量；握手失败或吐块前断连自动透明回退到现有 HTTP+Zstd；吐块后断连不重复发请求；限流事件保留 `RATE_LIMIT` 与等待时间；审计日志 `calls.jsonl` 增记 `transport`、`incremental` 与 `fullPlainBytes`。
  - 默认 `codex.transport: 'auto'`（可在配置中设为 `'http'` 关闭）。
- Account-isolated WebSocket incremental continuation for ChatGPT (Codex) (`codex-websocket.ts` / `codex.ts` / `http.ts` / `call-audit.ts` / `index.ts`; zero AGY changes): pool sockets strictly by `(accountKey, sessionId)` bound to `accountId`, `accessToken`, and proxy generation with immediate eviction on logout/refresh/proxy change/5m idle/55m max age; SHA-256 per-item prefix hashing sends `previous_response_id` deltas without retaining base64 image blobs in memory; auto-retries full context on rejected `previous_response_id`, transparently falls back to HTTP+Zstd on pre-output transport failures, preserves `RATE_LIMIT` reset delays, isolates concurrent same-session requests onto ephemeral sockets, and records `transport`, `incremental`, and `fullPlainBytes` in `calls.jsonl` (`codex.transport` defaults to `'auto'`).

## 0.9.14-local.22

- 订阅池冷却修复（`pool.ts` / `pool-health.ts`）：单成员池遇瞬态 `SERVER` / `TIMEOUT` 不再写入全局共享冷却，交由当前失败会话走 DSH 单会话退避，避免单个子智能体过载连坐锁死主会话；多成员池某成员吐出真实内容时调用 `clearTransient()` 清除并发撞出的瞬态 `SERVER` / `TIMEOUT` 冷却（不碰 `QUOTA` / `RATE_LIMIT` / `AUTH`）。
- 插件侧自动清理 `agy/conversations/*.db` 孤儿会话库（`runtime.js` / `usage-db.js` / `session-store.js`）：`warmup` 及 `compaction` 等一次性辅助会话关闭后即时删库；每小时自动清扫插件自有隔离目录下既不在内存活跃会话、又不在 `session-index.json`（≤128 条）且 `.db`/`.db-wal` 均超过 30 分钟未写入的孤儿库，跳过自定义外部 `home`。
- Pool health fix (`pool.ts` / `pool-health.ts`): skip shared cooldown on single-member pools for transient `SERVER`/`TIMEOUT` errors so one overloaded subagent never blocks active main sessions; clear transient `SERVER`/`TIMEOUT` cooldown via `clearTransient()` once a multi-member pool produces real output.
- Automatic `agy/conversations/*.db` cleanup (`runtime.js` / `usage-db.js` / `session-store.js`): immediately remove ephemeral `warmup`/`compaction` DB files on close, and hourly prune orphan DBs under plugin-managed homes that are unreferenced by memory or `session-index.json` with a 30-minute `.db`/`.db-wal` grace period while skipping custom external homes.

## 0.9.14-local.21

- 全面优化内置 Antigravity bridge 的额度效率与稳定性（P0/P1/P2）：
  - 用户中止及上游瞬态错误（429/网络/超时/服务端/空回复）不再销毁热会话，仅 worker/会话致命错误才重建；冷重放按 `agy/settings.json` 实际窗口限流并在 `bridge` 模式扣除系统提示词字节，超大单条消息优雅截断，识别 `agy` 原生压缩（`step_type=23, status=3`）与纯文本短 ACK 避免 4× 全量重放。
  - 解除 `purpose: 'compaction'` 禁用以打通 Antigravity 切换至其他模型的压缩链路，默认使用 `low` 档并在结束后自动回收临时会话。
  - 修复 `hybrid` Hook 长命令 85s 误继发与 300s `fetch` 超时（改用 `node:http`）、`reanswer` 丢失 `hookDshSchemas`、重答冷重建上限锁定 1 次。
  - 改为单次 SQLite 打开与 $O(1)$ 增量对账、并行工具降级门禁原子去重、空闲/退出清理 `AiStreamProxy` 并感知代理热变更、Windows 路径与 Hook 编码修复、配额 30s 失败负缓存及跳过禁用账号预取。
- Optimize Antigravity bridge quota efficiency and stability (P0/P1/P2): preserve warm sessions across clean aborts and transient errors, bound cold replay to seeded `agy` context window with safe truncation and compaction/short-ACK awareness, unblock `purpose: 'compaction'` for cross-model switching at `low` effort, fix `hybrid` hook relay/timeout/schema restore, switch usage reconciliation to $O(1)$ incremental cursors, deduplicate parallel tool-gate verdicts, clean up/refresh `AiStreamProxy`, fix Windows hook/path/empty-table handling, cap reanswer fresh rebuilds, and add 30s negative quota caching plus disabled-account prefetch skip.

## 0.9.14-local.20

- 同步 [bridge `3a69acf3`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/3a69acf3d2962e08bc29c3884e0d96782825e487)：hybrid 模式支持在回合中途追加引导，仅在检测到哨兵并触发 `PostInvocation` 时通过 `injectSteps` 注入。
- Hybrid mode supports mid-turn steering through sentinel-gated `PostInvocation` `injectSteps`.

## 0.9.14-local.19

- 同步 [bridge `312eb2b6`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/312eb2b6)：加入 L4 流空闲代理并复用订阅代理出口；`disableHttp2` 默认改为 `false`。
- Add the L4 stream idle proxy with Subscriptions egress. `disableHttp2` now defaults to `false`.

## 0.9.14-local.18

- 同步 [bridge `4b3de3f7`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/4b3de3f7c1300fc51f408c29b80dc841ceeebd23)。新启动的 `agy` 进程复用订阅代理，bridge 或账号显式设置的代理优先。代理凭据不会出现在设置查询响应或 bridge 状态中。
- New `agy` processes inherit the enabled Subscriptions proxy unless the bridge or account sets its own. Proxy credentials are not returned in settings lookups or bridge status.
- bridge 新增 `proxy` 和 `disableHttp2` 设置；`disableHttp2` 默认开启，可设为 `false` 以允许 HTTP/2。 The bridge adds `proxy` and `disableHttp2`; set `disableHttp2: false` to allow HTTP/2.

## 0.9.14-local.17

- 同步 [bridge `9ecdae30`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/9ecdae3030772d2a39dab46d836f968ff395bded)：Google 上下文压缩交由 agy；重建回合也启用空闲恢复，工具取得进展后重置重试计数，并支持恢复后重新执行只读 MCP 查询。
- Let agy handle compaction; arm idle recovery on rebuilt turns and recognize progress from read-only queries.

## 0.9.14-local.16

- 同步 [bridge `31e49ac2`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/31e49ac29a0ff7ec0fdfaf3156c5ee3f3c8e0b19)：空闲恢复、历史交接和工具结果分页不再只限于 bridge 模式；hybrid 工具钩子可保留完整命令输出。
- Share idle recovery, handoff, tool-result paging and tool checks across engine modes.

## 0.9.14-local.15

- 同步 [bridge `bec86617`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/bec866174caa404e0076201cca567d8cbc31dc1a)：默认引擎由 `bridge` 改为 `hybrid`；`bridge` 与 `native` 保留，但上游不再推荐。
- Hybrid is now the default. Explicit engine selections still take precedence.

## 0.9.14-local.14

- 同步 [bridge `679a1d3d`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/679a1d3d8040a37e01abf6da322b12dccc55e6c8)。新增可选 `engineMode: hybrid`：使用默认 agy Agent，原生读取和搜索，写入、编辑和命令执行通过 PreToolUse 交给 DSH；默认仍为 `bridge`。
- Add opt-in hybrid mode and extend the MCP mount checks. Existing profiles are not switched automatically.

## 0.9.14-local.13

- 同步 [bridge `23a7ce24`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/23a7ce24e0bcb11f062e73c7acedcd17a66321d5)：检测工作进程漏挂 DSH 工具；若在本轮结束时发现，单个请求最多自动重试一次。
- Detect missing DSH tools at worker startup or turn end; recovery at turn end retries at most once per request.

## 0.9.14-local.12

- 同步 [bridge `04ab8944`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/04ab8944ac7d545f8d2e94b4c75e397f149eea69)：确认工具取得进展后重置连续空闲重试计数。
- Confirmed tool progress resets the consecutive idle-retry count.

## 0.9.14-local.11

- 同步 [bridge `340ca1ec`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/340ca1ec4474551714d2a6f98244e7fc810ab3fd)：超时续接沿用当前步骤输入和已保存的工具结果；重试用尽时提示是否有部分正文及本轮可识别的生成错误。
- Idle recovery reuses the current input and saved tool results. When retries run out, the bridge reports partial output and any recognized generation error for this turn.

## 0.9.14-local.10

- `agy` 未提供额度重置时间时，不再把零时间戳标为「已过」。明细显示 `—`，保留 `0%` 和实际重置时间的显示。
- Treat the `agy` epoch reset timestamp as unknown. Quota details show `—` while still showing `0%` usage and actual reset times.

## 0.9.14-local.9

- 同步 [bridge `92b178e0`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/92b178e00bc37c128ec1353b267f4288f8e6a6f1)。长历史分片交接停滞时，收到 ACP 取消回执后才重发同一分片；与当前回答共享最多五次自动续接的预算。
- Sync [bridge `92b178e0`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/92b178e00bc37c128ec1353b267f4288f8e6a6f1). A stalled history fragment is retried only after ACP acknowledges cancellation, using the same five-retry budget as the active answer.

## 0.9.14-local.8

- 同步 [bridge `556c7d1`](https://github.com/catcatchcatast/dsh-antigravity-bridge/commit/556c7d1486c9cc094de548db8ab48119025d3614)。模型停滞后自动续接时，允许重新查询任务输出、代理列表、文件和搜索结果。其他已完成工具若以相同参数再次调用，仍暂停确认。
- 保留紧凑额度表、Google 账号额度 5 分钟后台预读和模型可见性管理。

## 来源

订阅插件基于 [V1ki/dsh-plugin-subscriptions `c58464c`](https://github.com/V1ki/dsh-plugin-subscriptions/commit/c58464c92f86b03ca99e2706d5573f1db8bcf4fb)。内置 bridge 使用其官方后端模块，不另行挂载原 bridge 的客户端。

变更追溯：[CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21](.codex/doc/change-history/CHG-20261212-173300-sidechat-hybrid-context-7a4b9e21.md)
