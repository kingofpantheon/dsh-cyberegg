# dsh-egg-router (v0.8.4)

Host-only DeepSeek Harness plugin: a model-centric "cyber egg" router.
It registers a synthetic provider **自动路由赛博鸡蛋** (`egg-router`) whose
model catalog merges every connected provider's models, spends free-credit
("cyber egg") providers first, then subscription allowances (OpenCode Go),
and only then the official DeepSeek key.

> v0.7.0 removed the old `llm/stream` waterfall interception. Requests for
> providers picked directly in the model picker (`deepseek-official`,
> `dsh-opencode-go`, …) are never hijacked. Only requests that select the
> `egg-router` provider are routed here.

## Model catalog (v0.8.0+)

- `listModels('egg-router')` asks every registered provider for its model
  list, then merges same-model entries across providers:
  - `normModelKey()` — lowercase, keep letters (incl. CJK) and digits, drop
    punctuation/spaces, drop parenthesised notes.
  - `stripSnapshot()` — drop a trailing 4-digit snapshot tag (`…1214`, `…1017`).
  - `modelAliases()` — union of the normalised `name` and `id`.
  - union-find over aliases → one picker entry per model, id
    `route:<normalized key>`.
- Display name: a single-member group keeps the provider's own name; a
  multi-member group shows `<model> · 自动降级（多路）` (the first member's
  price-multiplier suffix such as `· x0.11` is stripped).
- Description is the layered summary, e.g.
  `积分：WorkBuddy / CodeArts / Trae → 订阅：OpenCode Go → 官方 Key：deepseek-official`.
- Selecting a `route:*` model dispatches through `runChain(..., plan)`:
  1. **credit** — every provider in `settings.credit` order that offers the
     model (default `workbuddy, codearts, trae, trae-global,
     @loomy/dsh-loomy/loomy, minimaxcode`);
  2. **subscription** — providers in `settings.subscription` that offer it
     (default `dsh-opencode-go`);
  3. **official** — providers in `settings.official` that offer it
     (default `deepseek-official`).
  Each candidate keeps that provider's own model id for the model.
  `relay` providers are reserved and currently not routed.
- Legacy ids still work: `auto` walks `settings.chain` then the official key;
  `<provider>:<model>` goes straight to that upstream.
- Every catalog build is logged (`router-catalog-built providers=… entries=…
  groups=…`) and dumped to `~/.dsh/egg-router/models-dump.json` for review.
- Example dispatch (`router-model-dispatch`, 2026-12-22 08:24 CST):
  `route:deepseekv41flashx011` → `workbuddy/deepseek-v4.1-flash`,
  `codearts/deepseek-v4.1-flash-1017`, `trae/deepseek-v4.1-flash`,
  `trae/deepseek-v4.1-flash-1214`,
  `@loomy/dsh-loomy/loomy/deepseek-v4.1-flash-1214`,
  `minimaxcode/DeepSeek-Flash`, `dsh-opencode-go/deepseek-v4.1-flash`,
  `deepseek-official/deepseek-flash`.

## Turn safety

- **Sticky sessions** — once a session is served by a credit provider, later
  steps try that provider first (12 h TTL) for prompt-cache reuse; the pin
  moves only after a real failure. Legacy `auto` keeps the daily-first rule
  for providers whose grant resets daily.
- **Failover before output** — a provider that fails before its first visible
  text/thinking/tool-call chunk is cooled and the next candidate in the plan
  is tried for the same request.
- **Resume after mid-stream failure** — answers DSH's `agent/request-error`
  waterfall with `{kind:'retry'}`; the agent loop re-runs the same step and
  the failed provider is cooling now. Capped by `maxResumes` (default 3) per
  step; after that the original error propagates unchanged.
- **Request-scoped failures never cool and never switch provider** —
  `IMAGE_OFFLOAD_REQUIRED`, `CONTEXT_WINDOW_EXCEEDED`, `INVALID_REQUEST`,
  `MODEL_UNSUPPORTED`, `CONTENT_REFUSED`.
  `IMAGE_OFFLOAD_REQUIRED` is returned to DSH with its `offloadImages` field
  intact so DSH's `compaction-image-offload` can unload the oldest N images
  and re-run the step (v0.8.4). Do not swallow it as a provider failure.
- **Cooldowns** — persisted in `~/.dsh/egg-router/state.json` and re-read when
  its mtime changes (hand edits work). QUOTA / AUTH failures cool until the
  next local midnight; RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT /
  STREAM_CLOSED cool for 10 minutes.
- **Budget guard** (default on, v0.3.1) — each credit provider keeps a
  cushion of its check-in grant: `guard.floorDays` (default 3) × daily grant
  (workbuddy 100 → 300, codearts 50 → 150, trae 50 → 150); fixed floors:
  MiniMax Code 1000, OpenCode Go 1 (percent meters), Loomy 5000 (permanent
  pool, strict). A provider whose known balance is at/below its floor is
  skipped (`skip-guard`); after a stream ends the balance is re-read and
  `guard-below-floor` is logged when it dropped under the floor. Unknown
  balance never blocks (fail-open). Balance sources include the WorkBuddy CLI
  status, MiniMax membership info, OpenCode Go `/usage`, the Loomy ledger and
  the dsh-cyberegg store snapshot for codearts/trae.
- When every candidate is cooling, unavailable, under its floor or fails,
  the request falls back to the official DeepSeek key (for legacy `auto` and
  for route plans that contain it).
- Decisions are traced in `~/.dsh/egg-router/route.log` (`routed`,
  `router-model-dispatch`, `router-catalog-built`, `session-pinned`,
  `resume-granted`, `fallback-official`, …).

## Adapter notes (v0.8.2 → v0.8.4)

- `registerAdapter` calls the adapter duck-typed: implement `providerInfo`,
  `providerRetryPolicy`, `imageRequestPricing`, `imageRequestTarget`,
  `listModels`, `resolveModel`, `prepareCall`, `stream`.
- `resolveModel()` **must** return `context: { contextWindow }` for a route
  model, otherwise switching a long session to it fails with
  `MODEL_SWITCH_COMPACTION_FAILED … configure contextWindow on that adapter`.
- The declared window is taken from the **highest-priority member** (the one
  tried first), not the minimum across members: measured member windows for
  V4.1 Flash were WorkBuddy 1,000,000, CodeArts 1,048,576, Trae 350,000,
  Loomy 1,000,000, MiniMax Code 1,000,000, OpenCode Go 1,000,000, official
  1,048,576. Taking 350,000 (and a 256,000 default output cap) collapsed the
  switch threshold; declaring the first member's 1,000,000 gives DSH its
  800,000 threshold and a 492k-token session switches without compaction.
  `resolveModel()` deliberately does **not** declare `defaultMaxTokens`.
- `inject` must include `['commands', 'llm']`; wrap optional command
  registration in try/catch so a failure cannot take down the adapter.

## Configuration (optional Cordis row config)

```yaml
- id: egg-router
  name: dsh-egg-router
  config:
    chain: [workbuddy, codearts, trae, dsh-opencode-go]  # legacy auto chain (Loomy removed in 0.6.2)
    credit: [workbuddy, codearts, trae, trae-global, "@loomy/dsh-loomy/loomy", minimaxcode]
    subscription: [dsh-opencode-go]
    official: [deepseek-official]
    relay: []                            # reserved, not routed yet
    sticky: true                         # per-session pinning
    maxResumes: 3                        # resumes per failed step
    guard:                               # omit -> enabled with defaults; guard: false disables
      enabled: true
      floorDays: 3                       # cushion = daily grant × floorDays (300 / 150 / 150)
      dailyFloor: {}                     # optional per-provider override, e.g. {codearts: 50}
      ttlMs: 30000
```

## Manual control

- `/router status` — print the legacy chain and the offered catalog.
- Clear every cooldown / pin: write `{"cooldowns":{},"pins":{}}` to
  `~/.dsh/egg-router/state.json` (picked up on the next request).
- Force a provider to be skipped until a time: add
  `"workbuddy": {"until": <epoch ms>, "code": "MANUAL", "message": "..."}`
  under `cooldowns`.

## Known limits

- Resume re-runs the step; it does not patch the partial assistant message.
  Tool calls already executed in earlier steps are not re-executed.
- A resume is granted only for provider-side failures of a routed candidate.
  Content refusals and request-shape errors propagate unchanged.
- Merge is string-based (normalised names/ids); same-name different-spec
  models can be merged by mistake — inspect `models-dump.json` when in doubt.
- A model id must exist in the candidate provider's catalog; otherwise that
  candidate is skipped.
