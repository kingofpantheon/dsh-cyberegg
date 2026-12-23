# Changelog

## v0.8.4  2026-12-21
- **修复：路由把上游的 `IMAGE_OFFLOAD_REQUIRED` 当成普通供应商故障吞掉，DSH 的自动卸载旧图恢复永远等不到这个失败。** 实测会话 c96d963e 在 v0.8.3 下切换成功并跑了 25 分钟（turn 79，71 次 routed：WorkBuddy 9 → CodeArts 8 → Trae 54）；WorkBuddy 余额 295.35 低于守卫线 300 后被跳过，CodeArts 从 19:33:15 起 56 次报 `pi-ai request images exceed the route image budget; N more oldest occurrence(s) must be offloaded`，Trae 从 19:51:04 起 4 次、MiniMax Code 2 次报同类错误。`runChain` 把这些当成 provider-failed 继续下一家、耗尽后抛通用错误，`compaction-image-offload` 收不到带 `offloadImages` 的原始失败，无法卸载最旧图片并重试；最终 19:52:49 整轮报「各层都没能成功」。
- `finishFailure` 保留失败里的 `offloadImages`；`runChain` 在开始输出前遇到 `IMAGE_OFFLOAD_REQUIRED` 时不再吞掉或换供应商，而是记 `image-offload-required` 并把原生 finish chunk 原样交回 DSH（异常路径原样重抛），由 `agent/request-error` 上的 `compaction-image-offload` 卸载最旧的 N 张图并重试同一步。这类失败仍是 request-scoped，不冷却供应商。

## v0.8.3  2026-12-21
- **修复 v0.8.2 在长会话里仍切不过去**：实测 `route:deepseekv41flashx011` 的各成员窗口——WorkBuddy 1,000,000、CodeArts 1,048,576、**Trae 350,000**、Loomy 1,000,000、MiniMax Code 1,000,000、OpenCode Go 1,000,000、官方 Key 1,048,576。v0.8.2 取最小值 350,000，又回传了最小 `defaultMaxTokens` 256,000；DSH 的切换阈值 = min(窗口×0.8, 窗口−输出预留−headroom 65,536) = **28,464**，于是 49 万 token 的会话仍被强制压缩，摘要仍用旧路由 `dsh-opencode-go/deepseek-v4.1-flash`，19:24:01 以 `UND_ERR_SOCKET: other side closed` 失败（`MODEL_SWITCH_COMPACTION_FAILED`）。
- 改为取**优先级最高的成员**（`runChain` 首先尝试、组名所继承的那家）声明的窗口；该成员报不出窗口时才顺延问下一家。不再返回 `defaultMaxTokens`（原生适配器自己会管输出上限，声明它只会扣压缩预算）。`route:deepseekv41flashx011` 现在报 1,000,000，DSH 阈值回到 800,000；当前用量 492,497 低于阈值，切换不需要压缩，直接交给鸡蛋链路的 WorkBuddy → … → 官方 Key。

## v0.8.2  2026-12-21
- **修复：长会话切到「自动路由赛博鸡蛋」的聚合模型失败**（`MODEL_SWITCH_COMPACTION_FAILED: compaction-basic: no context capacity for egg-router/route:…; configure contextWindow on that adapter model`），切换被放弃、请求仍留给旧模型。原因：`RouterAdapter.resolveModel` 只回了名称/模态，没有回 `context.contextWindow`；DSH 的切换压缩和上下文压力计算都以这个字段为准，长会话必须压缩才能换模型。
- `RouterAdapter.resolveModel` 现在从各原生成员适配器的 `resolveModelInfo` 取上下文窗口与默认输出上限，对聚合组取声明值里的最小值（任一家接手都装得下），随模型信息返回 `context: { contextWindow }` 与 `defaultMaxTokens`；按组对象缓存，失败成员跳过并记 `router-context-skip`，结果记 `router-context` 日志。路由顺序、冷却、积分倍率都不变。

## v0.8.1  2026-12-21
- **修复：聚合模型条目直接继承第一家成员的显示名，带着只属于那一家的积分倍率（如 `DeepSeek-V4.1-Flash · x0.11`），看不出是多路自动降级。** 多成员分组的显示名去掉尾部 `· xNN` 倍率，统一为「模型名 · 自动降级（多路）」（如 `DeepSeek V4.1 Flash · 自动降级（多路）`）；单成员分组仍显示供应商原名。路由 id（`route:…`）、成员顺序、描述行、选择行为都不变。

## v0.8.0  2026-12-21
- **改版：模型选择器里的「自动路由赛博鸡蛋」变成“按模型聚合”的目录**。不再列出“各供应商 × 默认 flash”的条目，而是收集所有积分提供商（workbuddy / codearts / trae / trae-global / Loomy / minimaxcode）的全部模型，同名同型的合并成一项（名称 / id 归一化 + 去掉尾部 4 位 snapshot 号；并查集合并）。
- **选中任意模型后的降级顺序**：该模型的积分提供商（按 settings.credit 顺序，凡提供该模型的）→ 订阅（dsh-opencode-go，OpenCode Go）→ 官方 Key（deepseek-official）。每层都用对应提供商自己的模型 id，走 `runChain` 的候选计划（冷却 / 护栏 / 会话 pin 照旧）。
- 中转站层暂不参与（先验证这三层）；`settings.credit / subscription / official` 可在 Cordis config 覆盖。
- `runChain` 新增可选 `plan` 参数（[{provider, model}]）；旧 id（`auto`、`provider:model`）保留兼容路径。
- 诊断：每次聚合写 `~/.dsh/egg-router/models-dump.json`（各 provider 的 id / name 原始清单），并记 `router-catalog-built` / `router-model-dispatch` 日志。

## v0.7.4  2026-12-21
- **修复：插件注册完 adapter 后立刻被销毁，导致模型选择器里永远看不到「自动路由赛博鸡蛋」。** 诊断日志抓到 `router-route-probe-error: cannot get required service "llm" in inactive context` —— apply 阶段 `ctx.commands.register(...)` 抛错（`inject` 只声明了 `['llm']`，没把 `commands` 注入），Cordis 随即把整个插件 fiber 判为失效并回收，顺带把刚注册的 `egg-router` adapter 也删了。所以每次重启日志里只有 `plugin-applied` + `router-adapter-registered`，之后路由就不在了。
- 修复：`inject` 改为 `['commands', 'llm']`（与 Loomy 一致），并把 `/router` 命令的注册包进 `try/catch`（失败只记 `router-command-failed`，不再连坐 adapter）。

## v0.7.3  2026-12-21（诊断版，仅加日志，不改行为）
- 在模型选择器里实测确认：列表分组只有 DeepSeek API / Loomy / MiniMax Code / Trae / Trae Global / CodeArts / WorkBuddy / DSH OpenCode Go，没有 `egg-router` 组；此时 route.log 里 `router-list-models` 只在插件 applied 后出现过（count=6），打开面板本身不再产生该日志。
- 用解包出的真实 `LlmRuntime` + 本插件 `RouterAdapter` 实测：`registerAdapter(['egg-router'], adapter)` 成功；`listModels('egg-router')` 返回 6 个且校验通过；6 个 id 的 `resolveModelInfo` 全部通过（`inputModalities: ["text","image"]`）。说明 host 侧目录构建本身没问题，问题在「目录何时/是否被重新构建」。
- 诊断日志：`resolveModel` 进入与异常（`router-resolve-enter` / `router-resolve-error`）、`prepareCall` 调用（`router-prepare-call`）、注册后 1.5s 探测路由是否仍在（`router-route-probe` / `router-route-probe-models` / `router-route-probe-error`）。

## v0.7.2  2026-12-21
- 模型选择器里「自动路由赛博鸡蛋」的模型名改成以 `DeepSeek V4.1 Flash · ` 开头（自动路由 / WorkBuddy / CodeArts / Trae / OpenCode Go / 官方 Key）。原因：选择器的搜索按 `model.name`、`model.id` 模糊匹配，`model.description` 子串匹配；原先名字只有 `WorkBuddy`、`自动路由（按链路顺序）`，搜索 `v4.1flash` 时整组被过滤掉，看起来像没注册。现在搜索能命中。
- `RouterAdapter.resolveModel` 对 `auto` 不再错用「官方 Key」的名字；`listModels` 增加一条 `router-list-models` 日志（count）用于确认目录被读取。
- `README` 同步新的模型显示名。

## v0.7.1  2026-12-21
- 修复 `RouterAdapter` 注册失败：`adapter.providerRetryPolicy is not a function`。DSH 的 `registerAdapter` 按 `LlmAdapter` 的 duck-typed 接口**直接调用** `providerInfo`、`providerRetryPolicy`，带图片的请求还会调 `imageRequestPricing`、`imageRequestTarget`——只实现 `listModels/resolveModel/prepareCall` 不够。补上三个方法（`providerRetryPolicy` 返回 `undefined` 用默认策略；`imageRequestPricing` 返回 `undefined`；`imageRequestTarget` 沿用基类默认：`{width,height,maxImageBytes:image.bytes,imageTargetBytes:image.bytes}`）。用 mock ctx 实跑 `apply()` 验证：`registerAdapter(['egg-router'], adapter)` 成功，8 个方法齐全，`listModels` 输出 6 个模型。

## v0.7.0  2026-12-21
- **模型选择器新增「自动路由赛博鸡蛋」供应商**（provider id `egg-router`，显示名「自动路由赛博鸡蛋」）。通过 `RouterAdapter` 注册，`listModels` 列出：
  - `auto` — 自动路由（按链路顺序，走三层降级 + 冷却/护栏/pin 全保留）
  - `<provider>:<model>` — 每个链路上游的模型，选中即固定走该上游（如 `workbuddy:deepseek-v4.1-flash`、`dsh-opencode-go:deepseek-v4.1-flash`）
  - `deepseek-official:deepseek-flash` — 官方 Key
- **路由语义改为「供应商级」**：三层降级只在选 `egg-router`（自动路由赛博鸡蛋）时触发，由 `RouterAdapter.stream()` 的 `auto` 分支调用 `runChain` 完成。选其他供应商（含直接选 `deepseek-official`）一律直连，不套鸡蛋规则。
- 移除了原有的 `llm/stream` waterfall 拦截器（它会把所有 `deepseek-official` 的 flash 请求都劫持进自动链，导致手动选官方也被路由）。`runChain` 里的 `memory.mode / manualProvider` 状态分支一并删除，`/router` 命令改为只读的链路与模型清单。
- 手动模式下请求直接走指定供应商，不再经过自动链；`auto` 分支的兜底是官方 Key。

## v0.6.3  2026-12-21
- **新增自动路由 / 手动指定供应商模式**。`state.json` 新增 `mode`（`auto` / `manual`）和 `manualProvider` 字段，通过 `/router` 命令切换：
  - `/router status` — 查看当前模式、手动供应商、自动链路、官方兜底
  - `/router auto` — 切回自动链路
  - `/router manual <provider>` — 切到手动，固定使用指定供应商
  - `/router official` — 切到手动，固定使用官方 Key
  - 手动模式下请求直接走指定供应商，失败时仍回退官方 Key；`mode` 与 `manualProvider` 持久化在 `state.json`，插件启动时读回。

## v0.6.2  2026-12-21
- **Loomy removed from `DEFAULT_CHAIN`**. `dsh-loomy`'s balance/quota reporting
  entered a tight skip-retry loop: every request checked Loomy, it reported
  cooling/unavailable, the request retried, and the cycle repeated. In the live
  routing log `skip-cooling @loomy/dsh-loomy/loomy` was the single most frequent
  event (1020 of 3369 events), causing stalls across sessions. New chain order:
  `workbuddy → codearts → trae → dsh-opencode-go → official`. `LOOMY_ROUTE`
  constant and all its model/guard mappings remain in the source; removing it
  from the chain only takes it out of the routing decision.

## v0.6.0  2026-12-20
- **OpenCode Go** joined the chain as the **last** provider before the official key:
  `dsh-opencode-go` (a paid $10/mo OpenCode **Go** subscription, not Console
  balance). Order is now
  `Loomy → minimaxcode → workbuddy → codearts → trae → dsh-opencode-go → 官方`.
  Same model: `deepseek-v4.1-flash` (V4.1 Flash 1214, 1M ctx, tools, reasoning).
- Important distinction verified live: the Go key does **not** work on
  `/inference/openai/v1` (paid Console models) — that path answers `402 balance
  is empty`, and the `-free` models answer `429 free usage limit` outside
  OpenCode. Only `/inference/go/v1` bills against the Go subscription
  (`billing_source: "go"`, per-request `cost: 0` within allowance).
- So `dsh-opencode-go` must be the real provider: its adapter points at
  `/inference/go` and sends `x-opencode-session`, which the Go routing requires
  (`400 MissingSessionID` without it).
- Balance/guard: `GET https://opencode.ai/inference/go/v1/usage` returns the
  rolling(5h)/weekly/monthly meters; the reader reports
  `remain = 100 - worst percent` and forces 0 when any meter is `rate-limited`.
  Floor 1 = "skip once any window is exhausted". Key is read from the DSH
  credentials store `refs.OPENCODE_API_KEY` (`~/.dsh/.credentials.yaml`),
  env fallback.
- Verified live: with the free providers cooled, a request routed to
  `dsh-opencode-go · deepseek-v4.1-flash` and completed.

## v0.5.0  2026-12-20
- MiniMax Code joined the chain as the **second** provider: `minimaxcode`
  (`dsh-connect-minimaxcode`). Its `DeepSeek-Flash` entry is the self-hosted
  **V4.1 Flash (1214)** served by M Plan since 2026-12-13 — 1M ctx, text+image,
  thinking forced on, billed at DeepSeek's own peak list price. So it is the
  same model, just another free-credit source. Chain is now
  `Loomy → minimaxcode → workbuddy → codearts → trae`.
- `FLASH_MODEL_RE` also matches `DeepSeek-Flash` (MiniMax Code's spelling), which
  does not contain `v4.1-flash`.
- MiniMax Code balance is read live from
  `POST agent.minimax.cn/matrix/api/v1/commerce/get_membership_info`
  (`op_credit_summary.total_remaining_amount`, NOT the stale `total_remains_credit`),
  authed read-only by the plugin credential `~/.dsh/.minimaxcode-auth.json` or
  the desktop App's `mcode-public/auth.json`. Fixed floor **1000** (~2 days of the
  4000-per-7-day check-in grant, which lands in 30-day lots).

## v0.4.2  2026-12-20
- A daily-resetting provider (Loomy) is now tried before the per-session pin as well: the pin (WorkBuddy) kept winning for the rest of the day while Loomy's 5000 gift sat unused and would reset at midnight. Order is now `[Loomy] → pin → remaining chain`; when Loomy's daily pot is exhausted the strict floor skips it and the pin serves as before. Verified live: this session's next request routed to `@loomy/dsh-loomy/loomy · deepseek-v4.1-flash-1214` and the pin moved to Loomy.
- Loomy balance now counts overspend into the permanent pool correctly (balance = daily left + permanent left).
- An in-flight balance refresh started before a plugin reload can no longer overwrite the memo of the newer generation.

## v0.4.1  2026-12-20
- Loomy joined the chain as the **first** provider: `@loomy/dsh-loomy/loomy` (the plugin registers one provider route per account; account id `loomy`). Its daily gift is use-it-or-lose-it, so it is spent before WorkBuddy/CodeArts/Trae (whose credits live 30 days).
- Loomy model: `deepseek-v4.1-flash-1214` (live catalog 2026-12-20: "DeepSeek V4.1 Flash 1214", vision + tools + reasoning, 1,000,000 ctx, 393,216 max output).
- Loomy budget guard: balance = daily pot at last claim − points spent today (from `~/.dsh/dsh-loomy/usage.json`) + non-expiring permanent pool; floor **5000** = the permanent pool, so only the daily gift is ever spent. Stale ledger day → balance unknown → fail-open.
- Loomy balances are read from the plugin's own ledger (`daily-grant.json` + `usage.json`), live WorkBuddy stays on the CLI; the cyberegg store snapshots still serve codearts/trae.

## v0.3.1  2026-12-20
- Budget guard cushion widened from 1 day to **3 days** of each provider's check-in grant: floors are now workbuddy 300, codearts 150, trae 150 (WorkBuddy and Trae credits live 30 days, so the cushion does not expire). New `guard.floorDays` setting (default 3); `guard.dailyFloor` still overrides per provider.

## v0.3.0  2026-12-20
- Budget guard ("one day's egg per provider"): a provider whose known balance is below its daily check-in grant is skipped **before** a request; after a routed stream ends the balance cache is dropped and re-read, so a run that took the provider under the floor drops it for the next request — the next provider (finally the official key) serves. Default floors: workbuddy 100, codearts 50, trae 50 (measured check-in grants 2026-12-20); overridable via `guard.dailyFloor`.
- Balance readers: WorkBuddy via its own CLI `status --json` (live `regions.cn.credits`, ~1 s, cached 30 s and refreshed after each routed stream); CodeArts/Trae from the dsh-cyberegg panel store snapshot (`history[provider].total` / `raw.trae.credits.total`), logged with source + timestamp. Unknown balance fails open (provider stays usable).
- Config: `guard: { enabled, dailyFloor: {provider: credits}, ttlMs }` or `guard: false`.

## v0.2.0  2026-12-20
- Turn safety for sessions that start on free credits and outrun them mid-way:
  - Sticky sessions: a session stays on the free provider that last served it (12 h TTL), so prompt cache is reused and the vendor does not hop between steps; the pin moves only after a real failure.
  - Mid-stream resume: when a routed free provider fails after it already produced output, the router records the failure and answers DSH's `agent/request-error` waterfall with `{kind:'retry'}`. The agent loop re-runs the same step with the same conversation state, and the router now picks the next provider (failed one is cooling). Capped at `maxResumes` (default 3) per step; when exhausted, the original error propagates unchanged.
  - Request-scoped failures (image budget / context window / invalid request / content refusal) never cool, never resume elsewhere, and are surfaced as-is.
  - Optional Cordis config: `chain`, `sticky`, `maxResumes`.
- Self-test: 10 offline scenarios (mock ctx.llm + mock agent/request-error waterfall), no network.

## v0.1.1  2026-12-20
- Request-scoped failures (`IMAGE_OFFLOAD_REQUIRED`, `CONTEXT_WINDOW_EXCEEDED`, `INVALID_REQUEST`, `INVALID_TOOL_ARGUMENTS`, `MODEL_UNSUPPORTED`, `CONTENT_REFUSED`) no longer put a provider into cooldown; they only skip that provider for the current request. A long image-heavy session was cooling all three free providers for 10 minutes although their credits were fine.
- `state.json` is re-read when its mtime changes, so cooldowns can be cleared or set by hand without restarting DSH.

## v0.1.0  2026-12-20
- Initial router: intercepts `llm/stream` for `deepseek-official` V4.1 Flash requests and tries `workbuddy` → `codearts` → `trae` before falling back to the official key. Quota/auth failures cool a provider until next local midnight; other provider failures for 10 minutes.
