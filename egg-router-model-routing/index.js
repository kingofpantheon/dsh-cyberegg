/**
 * dsh-egg-router (v0.8.4)
 *
 * Host-only, model-centric router for DeepSeek Harness.
 *
 * Model-picker integration (v0.7.0+): registers a synthetic provider
 * `egg-router` (display name 自动路由赛博鸡蛋) through the LlmAdapter surface.
 * The old `llm/stream` interception of deepseek-official was removed: a
 * provider the user picks directly is never hijacked.
 *
 * Two request shapes:
 *  - `route:<normalized key>` (default listing, v0.8.0+): every provider's
 *    model list is merged into one entry per model; selecting it builds a
 *    plan across credit providers (settings.credit order) -> subscription
 *    (settings.subscription) -> official (settings.official), each candidate
 *    using that provider's own model id.
 *  - `auto` / `<provider>:<model>` (legacy): chain order (default
 *    workbuddy -> codearts -> trae -> dsh-opencode-go) then deepseek-official.
 *
 * Turn safety:
 *  1. Sticky sessions (12 h TTL) keep later steps on the same provider for
 *     prompt-cache reuse; the pin moves only after an actual failure.
 *  2. Failover before any visible output cools the provider and tries the
 *     next candidate in the plan.
 *  3. Resume after mid-stream failure answers `agent/request-error` with
 *     `{kind:'retry'}`; up to `maxResumes` per step.
 *  4. Request-scoped failures (IMAGE_OFFLOAD_REQUIRED, CONTEXT_WINDOW_EXCEEDED,
 *     INVALID_REQUEST, MODEL_UNSUPPORTED, CONTENT_REFUSED) never cool, never
 *     resume on another provider, and are returned to DSH unchanged.
 *     IMAGE_OFFLOAD_REQUIRED keeps its `offloadImages` field so DSH's
 *     compaction-image-offload can unload the oldest N images and re-run.
 *
 * Adapter notes (v0.8.2+): resolveModel() declares context.contextWindow from
 * the highest-priority member (do not take the minimum; do not declare
 * defaultMaxTokens). See README.
 *
 * Cooldowns (persisted in `~/.dsh/egg-router/state.json`):
 *  - QUOTA / AUTH style failures: until the next local midnight.
 *  - RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT / STREAM_CLOSED: 10 minutes.
 *  - state.json is re-read when its mtime changes, so it can be edited by hand.
 *
 * Config (optional, Cordis row config):
 *   chain         string[]  legacy auto-chain order (default workbuddy -> codearts -> trae -> dsh-opencode-go)
 *   sticky        boolean   per-session pinning (default true)
 *   maxResumes    number    resumes per failed step (default 3)
 *   guard         object    budget guard {floorDays, dailyFloor, ttlMs} or false to disable
 *   credit        string[]  credit-tier provider order for route:* plans
 *   subscription  string[]  subscription-tier providers (default ['dsh-opencode-go'])
 *   official      string[]  official providers (default ['deepseek-official'])
 *   relay         string[]  reserved; currently not included in routing
 */
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'egg-router'
export const inject = ['commands', 'llm']

const VERSION = '0.8.4'
const OFFICIAL_PROVIDER = 'deepseek-official'
// The synthetic provider the model picker shows for auto routing. It is not a
// real upstream: requests carrying this provider are resolved by the router.
const ROUTER_PROVIDER = 'egg-router'
const ROUTER_PROVIDER_NAME = '自动路由赛博鸡蛋'
// Tier classification for the model-centric "自动路由赛博鸡蛋" catalog.
// credit: 积分制赛博鸡蛋 (check-in credits); subscription: 订阅 (OpenCode Go);
// relay: 第三方中转站 (e.g. api4.gemai.cc) — any provider not listed below is treated as relay;
// official: DeepSeek 官方 Key.
const CREDIT_PROVIDER_IDS = ['workbuddy', 'codearts', 'trae', 'trae-global', '@loomy/dsh-loomy/loomy', 'minimaxcode']
const SUBSCRIPTION_PROVIDER_IDS = ['dsh-opencode-go']
const RELAY_PROVIDER_IDS = []
const OFFICIAL_PROVIDER_IDS = [OFFICIAL_PROVIDER]
// dsh-loomy registers ONE provider route per account: '@loomy/dsh-loomy/<accountId>'
// (src/index.js providerFor). The account id on this machine is 'loomy'
// (~/.dsh/dsh-loomy/accounts.json). Every place below keys Loomy by this route id.
const LOOMY_ROUTE = '@loomy/dsh-loomy/loomy'
// MiniMax Code (dsh-connect-minimaxcode) registers the provider id 'minimaxcode'.
// Its only DeepSeek entry is 'DeepSeek-Flash' — the self-hosted V4.1 Flash (1214)
// that M Plan has served since 2026-12-13: 1M ctx, text+image, thinking forced on,
// billed at DeepSeek's own peak list price. Free credits come from the daily
// check-in (400/400/400/1000/400/400/1000 = 4000 per 7-day cycle, each lot valid
// 30 days), so like WorkBuddy/Trae it is an accumulating pool, not a daily reset.
// MiniMax Code: DISABLED by default (v0.6.1). Measured 2026-12-20 22:11:
// the daily check-in credits DO arrive (400 points, ~19 min after claiming), but
// `DeepSeek-Flash` answers 402 `insufficient_balance_error (1008)` with them —
// its membership entry is `access_state: "upgrade"` (subscription required).
// Only `MiniMax-M3` and `MiniMax-M3.1-Flash` are `available`, and those are not
// V4.1 Flash. So this route can never serve a flash request and is left OUT of
// the default chain; add it back via `chain` only after subscribing to M Plan.
const MINIMAXCODE_ROUTE = 'minimaxcode'
// OpenCode Go (dsh-opencode-go) registers the provider id 'dsh-opencode-go'.
// This key is an OpenCode Go subscription ($10/mo), NOT Console balance: the paid
// endpoint /inference/... answers 402 "balance is empty" for it, and the free
// models only work inside OpenCode itself. The Go endpoint serves the same
// 'deepseek-v4.1-flash' (V4.1 Flash 1214, 1M ctx, tools, reasoning) from the
// subscription allowance, at cost 0 per request (billing_source: 'go').
// It is a paid top-up after the free-credit pool and before the official key.
const OPENCODE_GO_ROUTE = 'dsh-opencode-go'
// Loomy removed from the chain (2026-12-21): its balance/quota reporting
// enters a tight skip-retry loop that stalls every request. Left out until
// the provider is confirmed healthy again.
const DEFAULT_CHAIN = ['workbuddy', 'codearts', 'trae', OPENCODE_GO_ROUTE]
const DEFAULT_MODEL_BY_PROVIDER = {
  [LOOMY_ROUTE]: 'deepseek-v4.1-flash-1214',
  [MINIMAXCODE_ROUTE]: 'DeepSeek-Flash',
  workbuddy: 'deepseek-v4.1-flash',
  codearts: 'deepseek-v4.1-flash',
  trae: 'deepseek-v4.1-flash',
  [OPENCODE_GO_ROUTE]: 'deepseek-v4.1-flash',
}
// Budget guard: keep N days of check-in grant as a cushion per provider.
// Daily grants measured 2026-12-20: workbuddy +100, codearts +50, trae +50.
// Floor = grant * DEFAULT_FLOOR_DAYS (3 days: 300 / 150 / 150). A provider
// whose known balance is below its floor is skipped before the request and
// dropped after a run that took it under the floor; the next provider
// (finally the official key) serves. WorkBuddy and Trae credits live 30 days;
// CodeArts' daily 50 is same-day only, so its cushion can expire unused.
const DEFAULT_DAILY_GRANT = { workbuddy: 100, codearts: 50, trae: 50 }
const DEFAULT_FLOOR_DAYS = 3
const DEFAULT_DAILY_FLOOR = Object.fromEntries(Object.entries(DEFAULT_DAILY_GRANT).map(([p, grant]) => [p, grant * DEFAULT_FLOOR_DAYS]))
// Loomy is different: its 5000/day gift resets each day instead of accumulating,
// so "3 days of gift" cannot be saved up. What does not expire is the permanent
// pool (registration reward, 5000 on this account). The cushion is therefore the
// permanent pool itself: floor 5000 keeps it untouched, so only the daily gift is
// spent. Measured 2026-12-20: daily 5000 + permanent 5000 = 10000 usable.
const DEFAULT_FIXED_FLOOR = { [LOOMY_ROUTE]: 5000 }
// MiniMax Code: the check-in averages ~571/day (4000 per 7-day cycle) but lands in
// 30-day lots, so a fixed floor of 1000 (~2 days of grant) keeps a small cushion
// instead of expressing it as a per-day grant.
DEFAULT_FIXED_FLOOR[MINIMAXCODE_ROUTE] = 1000
// OpenCode Go is a subscription allowance measured in percent (rolling 5h /
// weekly / monthly windows from /inference/go/v1/usage). Its balance reader
// reports remain = 100 - worst window percent, so floor 1 means "skip once any
// window is at 100% / rate-limited".
DEFAULT_FIXED_FLOOR[OPENCODE_GO_ROUTE] = 1
// Loomy's floor is "strict": the daily gift is gone once remaining equals the
// permanent pool, and the next point would come out of the permanent pool.
// remain <= floor therefore means "daily pot exhausted" for Loomy, while the
// other providers use the usual remain < floor.
const DEFAULT_STRICT_FLOORS = { [LOOMY_ROUTE]: true }
// Providers whose grant resets every day: always tried before the session pin.
const DEFAULT_DAILY_FIRST = [LOOMY_ROUTE]
const DEFAULT_BALANCE_TTL_MS = 30 * 1000
const BALANCE_CLI_TIMEOUT_MS = 8000
// Matches the free providers' V4.1 Flash spellings: 'deepseek-v4.1-flash' (workbuddy,
// codearts, trae, loomy) and 'DeepSeek-Flash' (MiniMax Code, the 1214 self-hosted
// build). 'deepseek-v4-pro' does not match — flash is required.
const FLASH_MODEL_RE = /v4\.1[\s._-]*flash|deepseek[\s._-]*flash/i
const DAILY_COOLDOWN_CODES = new Set([
  'QUOTA',
  'ACCOUNT_QUOTA',
  'ACCOUNT_TOKEN_INVALID',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'AUTH',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
])
const SHORT_COOLDOWN_CODES = new Set([
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'INVALID_TOOL_ARGUMENTS',
])
const QUOTA_WORDS = /quota|insufficient|exhaust|余额|额度|积分不足|用尽|用完|benefit|次数已用完|request limit/i
const SHORT_COOLDOWN_MS = 10 * 60 * 1000
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000
const PIN_TTL_MS = 12 * 60 * 60 * 1000
// Failures caused by THIS request's shape say nothing about the provider's
// credit. Skip it for this request only; never cool, never resume elsewhere.
const REQUEST_SCOPED_CODES = new Set([
  'IMAGE_OFFLOAD_REQUIRED',
  'CONTEXT_WINDOW_EXCEEDED',
  'INVALID_REQUEST',
  'MODEL_UNSUPPORTED',
  'CONTENT_REFUSED',
])
// Provider-side failures after which it is worth re-running the same step on
// the next provider (the failed one has been cooled by markFailure).
const RESUMABLE_CODES = new Set([...DAILY_COOLDOWN_CODES, ...SHORT_COOLDOWN_CODES])

let memory = { cooldowns: {}, pins: {} }
let lastStateMtime = 0
let settings = { chain: DEFAULT_CHAIN, sticky: true, maxResumes: 3, guard: { enabled: true, dailyFloor: DEFAULT_DAILY_FLOOR, ttlMs: DEFAULT_BALANCE_TTL_MS } }
const modelCache = new Map()
const balanceMemo = { at: 0, values: {}, inflight: null, gen: 0 }
// Per-turn abort signal -> details of the last mid-stream failure on a routed
// free provider. Consumed by the `agent/request-error` listener.
const pendingResume = new WeakMap()
// Per-turn signal -> Map("turn:step" -> resumes already granted).
const resumeCounts = new WeakMap()

function dataDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'egg-router')
}
function stateFile() {
  return join(dataDir(), 'state.json')
}
function logFile() {
  return join(dataDir(), 'route.log')
}
function ensureDir() {
  try { mkdirSync(dataDir(), { recursive: true }) } catch { /* ignore */ }
}
function log(ev, extra) {
  try {
    ensureDir()
    appendFileSync(logFile(), JSON.stringify({ t: new Date().toISOString(), ev, ...extra }) + '\n', 'utf8')
  } catch { /* logging never breaks routing */ }
}
function normalizeState(parsed) {
  if (!parsed || typeof parsed !== 'object') return { cooldowns: {}, pins: {} }
  const cooldowns = parsed.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {}
  const pins = parsed.pins && typeof parsed.pins === 'object' ? parsed.pins : {}
  return { cooldowns, pins }
}
function loadState() {
  try {
    return normalizeState(JSON.parse(readFileSync(stateFile(), 'utf8')))
  } catch { /* first run */ }
  return { cooldowns: {}, pins: {} }
}
/** Pick up an external edit of state.json (e.g. a manual cooldown or a reset). */
function refreshState() {
  try {
    const mtime = statSync(stateFile()).mtimeMs
    if (mtime !== lastStateMtime) {
      memory = loadState()
      lastStateMtime = mtime
      log('state-reloaded', { cooldowns: Object.keys(memory.cooldowns), pins: Object.keys(memory.pins).length })
    }
  } catch { /* no file yet: keep what we have */ }
}
function saveState() {
  try {
    ensureDir()
    const tmp = stateFile() + '.tmp'
    writeFileSync(tmp, JSON.stringify(memory, null, 2), 'utf8')
    renameSync(tmp, stateFile())
    lastStateMtime = statSync(stateFile()).mtimeMs
  } catch (error) {
    log('state-save-failed', { message: String((error && error.message) || error).slice(0, 200) })
  }
}
function nextMidnight() {
  const d = new Date()
  d.setHours(24, 0, 0, 0)
  return d.getTime()
}
function infoOf(error) {
  if (!error) return { code: 'UNKNOWN', message: '' }
  const failure = error.failure || error
  const code = typeof error.code === 'string' && error.code !== 'Error' ? error.code : (failure && failure.code)
  const message = typeof error.message === 'string' && error.message ? error.message : (failure && failure.message) || String(error)
  return { code: String(code || 'UNKNOWN'), message: String(message).slice(0, 300) }
}
function cooling(provider) {
  const entry = memory.cooldowns[provider]
  if (!entry) return false
  if (Date.now() >= Number(entry.until)) {
    delete memory.cooldowns[provider]
    saveState()
    log('cooldown-expired', { provider })
    return false
  }
  return true
}
function isRequestScoped(info) {
  const code = String((info && info.code) || '')
  const message = String((info && info.message) || '')
  return REQUEST_SCOPED_CODES.has(code) || /image budget|offload|context window|too many images|上下文.*(超|放不下)/i.test(message)
}
function markFailure(provider, info) {
  const code = String((info && info.code) || 'UNKNOWN')
  const message = String((info && info.message) || '').slice(0, 300)
  if (isRequestScoped({ code, message })) {
    log('cooldown-skipped', { provider, code, message, reason: 'request-scoped' })
    return
  }
  let until
  let daily = false
  if (DAILY_COOLDOWN_CODES.has(code) || QUOTA_WORDS.test(code) || QUOTA_WORDS.test(message)) {
    until = nextMidnight()
    daily = true
  } else if (SHORT_COOLDOWN_CODES.has(code)) {
    until = Date.now() + SHORT_COOLDOWN_MS
  } else {
    // Unknown provider-side failure: short cooldown, then let it be retried.
    until = Date.now() + SHORT_COOLDOWN_MS
  }
  memory.cooldowns[provider] = { until, setAt: Date.now(), code, message, daily }
  saveState()
  log('cooldown-set', { provider, code, message, daily, until: new Date(until).toISOString() })
}
function clearFailure(provider) {
  if (memory.cooldowns[provider]) {
    delete memory.cooldowns[provider]
    saveState()
    log('cooldown-cleared', { provider })
  }
}
function isResumable(info) {
  if (!info) return false
  const code = String(info.code || 'UNKNOWN')
  if (RESUMABLE_CODES.has(code)) return true
  // Unknown codes from a free provider: treat as provider-side unless they are
  // request-shaped. DAILY-style messages are also resumable.
  return !isRequestScoped(info)
}
function finishFailure(chunk) {
  if (!chunk || chunk.type !== 'finish') return null
  const reason = chunk.reason
  if (!reason) return null
  if (reason.kind === 'error') {
    const raw = reason.failure || reason
    const info = infoOf(raw)
    const offloadImages = raw && raw.offloadImages
    return {
      aborted: false,
      ...info,
      ...(Number.isSafeInteger(offloadImages) && offloadImages > 0 ? { offloadImages } : {}),
    }
  }
  if (reason.kind === 'aborted') return { aborted: true, code: 'ABORTED', message: 'aborted' }
  return null
}
function isContentChunk(chunk) {
  if (!chunk) return false
  return chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta'
}

/** Pin bookkeeping: the provider that served the most recent step of a session. */
function pinnedProvider(sessionId) {
  if (!settings.sticky || !sessionId) return null
  const pin = memory.pins[sessionId]
  if (!pin || typeof pin.provider !== 'string') return null
  if (Date.now() - Number(pin.at || 0) > PIN_TTL_MS) {
    delete memory.pins[sessionId]
    return null
  }
  return settings.chain.includes(pin.provider) ? pin.provider : null
}
function pinSession(sessionId, provider) {
  if (!settings.sticky || !sessionId) return
  const pin = memory.pins[sessionId]
  if (pin && pin.provider === provider) {
    pin.at = Date.now()
    return
  }
  memory.pins[sessionId] = { provider, at: Date.now() }
  saveState()
  log('session-pinned', { sessionId, provider })
}
function orderChain(options) {
  const chain = settings.chain
  const pin = pinnedProvider(options && options.sessionId)
  // Daily-resetting gifts (Loomy) go before any session pin: the pin keeps prompt
  // cache warm, but a gift that resets tonight cannot be saved for later. When the
  // gift is exhausted the guard skips Loomy (strict floor) and the pinned provider
  // serves next, so sticky behaviour still holds once the daily pot is spent.
  const dailyFirst = chain.filter((p) => settings.dailyFirst.includes(p))
  const rest = chain.filter((p) => !settings.dailyFirst.includes(p))
  if (pin && rest.includes(pin)) return [...dailyFirst, pin, ...rest.filter((p) => p !== pin)]
  return [...dailyFirst, ...rest]
}

/* ── Budget guard: balance readers ─────────────────────────────────────────── */

function localDate(d = new Date()) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function eggStorePath() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-cyberegg', 'store.json')
}

/**
 * Cheap snapshot source: the dsh-cyberegg panel store (updated whenever the
 * panel reads a platform). Returns { [provider]: { remain, at, source } }.
 * `history[provider]` carries today's last total; raw.trae is a complete
 * credits document, while raw.workbuddy / raw.codearts are truncated at 4000
 * chars by the panel, so their history totals are the usable figure.
 */
function readSnapshots() {
  const out = {}
  let doc
  try { doc = JSON.parse(readFileSync(eggStorePath(), 'utf8')) } catch { return out }
  const savedAt = Number(doc.savedAt) || 0
  const today = localDate()
  for (const provider of settings.chain) {
    const hist = doc.history && Array.isArray(doc.history[provider]) ? doc.history[provider] : []
    const last = hist.length > 0 ? hist[hist.length - 1] : null
    if (last && typeof last.total === 'number' && last.date === today) {
      out[provider] = { remain: last.total, at: savedAt, source: 'egg-store/history' }
    }
  }
  try {
    const raw = doc.raw && typeof doc.raw.trae === 'string' ? JSON.parse(doc.raw.trae) : null
    const total = raw && raw.credits && typeof raw.credits.total === 'number' ? raw.credits.total : null
    if (total !== null && savedAt && localDate(new Date(savedAt)) === today) {
      out.trae = { remain: total, at: savedAt, source: 'egg-store/raw.trae' }
    }
  } catch { /* keep history fallback */ }
  return out
}

function loomyDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-loomy')
}

/**
 * Loomy balance (v0.4.0): the plugin's own ledger. `daily-grant.json` holds the
 * daily pot at the last claim/anchor plus the non-expiring permanent pool;
 * `usage.json` holds points spent per account per day, booked by the adapter from
 * each turn's usage frame. Remaining = daily pot left + permanent pool left,
 * where anything spent beyond the daily pot comes out of the permanent pool
 * (daily is consumed first). Same idea as the plugin panel's projectedCredits(),
 * extended to the case where the daily pot is already exhausted. A ledger whose
 * day is not today is treated as unknown (the daily pot may have just refreshed).
 */
function readLoomyBalance() {
  try {
    const grantDoc = JSON.parse(readFileSync(join(loomyDir(), 'daily-grant.json'), 'utf8'))
    const g = grantDoc && grantDoc.loomy
    if (!g || typeof g.balance !== 'number' || !Number.isFinite(g.balance)) return null
    const today = localDate()
    if (g.day !== today) return null
    let spent = 0
    try {
      const u = JSON.parse(readFileSync(join(loomyDir(), 'usage.json'), 'utf8'))
      const bucket = u && u.byDay && u.byDay[today]
      if (bucket && typeof bucket.loomy === 'number' && Number.isFinite(bucket.loomy) && bucket.loomy > 0) spent = bucket.loomy
    } catch { /* no spending booked yet */ }
    const pot = Math.max(0, g.balance)
    const permanent = typeof g.permanentBalance === 'number' && Number.isFinite(g.permanentBalance) && g.permanentBalance > 0 ? g.permanentBalance : 0
    const dailyRemaining = Math.max(0, pot - spent)
    const overspend = Math.max(0, spent - pot)
    const permanentRemaining = Math.max(0, permanent - overspend)
    return { remain: dailyRemaining + permanentRemaining, dailyRemaining, permanentRemaining, spent, at: Number(g.at) || Date.now(), source: 'dsh-loomy/daily-grant+usage' }
  } catch { return null }
}

function workbuddyCliPath() {
  const profileDir = process.env.DSH_PROFILE_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop')
  const candidate = join(profileDir, 'node_modules', 'dsh-connect-workbuddy', 'lib', 'bin.js')
  return existsSync(candidate) ? candidate : null
}

/**
 * MiniMax Code credit balance, read straight from the same account endpoint the
 * dsh-connect-minimaxcode card uses. Two files feed it:
 *  - the plugin's own OAuth credential (`~/.dsh/.minimaxcode-auth.json`), written
 *    by the device-code login, OR
 *  - the desktop App's credential (`~/.minimax/auth/prod/<region>/mcode-public/auth.json`).
 * Either way it holds an `mmoat_`/JWT access token; `POST membership` with that
 * bearer returns `op_credit_summary.total_remaining_amount` — the same field the
 * card shows (NOT total_remains_credit / opcredit_balance, which are stale 0 on
 * migrated accounts). Read-only: this never refreshes or writes a credential.
 */
function readMinimaxCredential() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const userHome = process.env.USERPROFILE || homedir()
  // 1) the plugin's own login
  try {
    const doc = JSON.parse(readFileSync(join(home, '.minimaxcode-auth.json'), 'utf8'))
    if (doc && typeof doc.accessToken === 'string' && doc.accessToken) return { token: doc.accessToken, source: 'plugin' }
  } catch { /* not signed in through the plugin */ }
  // 2) the desktop app's login (same record the card reads)
  const regions = ['cn', 'io', 'com']
  for (const region of regions) {
    const p = join(userHome, '.minimax', 'auth', 'prod', region, 'mcode-public', 'auth.json')
    try {
      const doc = JSON.parse(readFileSync(p, 'utf8'))
      const rec = Array.isArray(doc) ? doc.find((r) => r && r.clientId === 'mcode-public') || doc[0] : doc
      const token = rec && (rec.accessToken || rec.access_token || rec.token)
      if (typeof token === 'string' && token) return { token, source: 'desktop-app' }
    } catch { /* try next region */ }
  }
  return null
}

/**
 * Live MiniMax Code credits via the membership endpoint. Best-effort with a short
 * timeout so a slow network never stalls routing; returns null on any failure
 * (the caller fails open — an unknown balance keeps the provider usable).
 */
function queryMinimaxCredits() {
  return new Promise((resolve) => {
    const cred = readMinimaxCredential()
    if (!cred) return resolve(null)
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const controller = new AbortController()
    const timer = setTimeout(() => { try { controller.abort() } catch {} finish(null) }, BALANCE_CLI_TIMEOUT_MS)
    fetch('https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cred.token}` },
      body: '{}',
      signal: controller.signal,
    }).then((res) => {
      if (!res.ok) return finish(null)
      return res.json().then((doc) => {
        const summary = doc && doc.op_credit_summary
        const raw = summary && summary.total_remaining_amount
        const total = typeof raw === 'number' ? raw : Number(raw)
        if (Number.isFinite(total)) finish({ remain: total, at: Date.now(), source: `minimaxcode-membership/${cred.source}` })
        else finish(null)
      })
    }).catch(() => finish(null)).finally(() => clearTimeout(timer))
  })
}

/**
 * OpenCode Go subscription key. The Go key lives in the DSH credentials store
 * (`~/.dsh/.credentials.yaml`, `refs.OPENCODE_API_KEY`) — the same place
 * dsh-opencode-go resolves its `apiKeyEnv` from — with the process environment
 * as a fallback. Read-only, never logged.
 */
function opencodeGoKey() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  try {
    const text = readFileSync(join(home, '.credentials.yaml'), 'utf8')
    const m = /^[ \t]+OPENCODE_API_KEY:[ \t]*(.*)$/m.exec(text)
    if (m) {
      let v = m[1].trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      if (v) return v
    }
  } catch { /* fall through to env */ }
  const env = process.env.OPENCODE_API_KEY
  return typeof env === 'string' && env.trim() ? env.trim() : null
}

/**
 * OpenCode Go usage: GET https://opencode.ai/inference/go/v1/usage returns three
 * meters (rolling = 5h, weekly, monthly), each { status, percent, resetsAt }.
 * The guard only needs "is the allowance exhausted": remain = 100 - worst
 * percent, forced to 0 when any window says rate-limited. Best-effort, short
 * timeout (the provider completes the remaining ~1.2s of the 8 s timeout).
 */
function queryOpencodeGoUsage() {
  return new Promise((resolve) => {
    const key = opencodeGoKey()
    if (!key) return resolve(null)
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    const controller = new AbortController()
    const timer = setTimeout(() => { try { controller.abort() } catch {} finish(null) }, BALANCE_CLI_TIMEOUT_MS)
    fetch('https://opencode.ai/inference/go/v1/usage', {
      headers: { authorization: `Bearer ${key}`, 'user-agent': `dsh-egg-router/${VERSION}` },
      signal: controller.signal,
    }).then((res) => {
      if (!res.ok) return finish(null)
      return res.json().then((doc) => {
        const u = doc && doc.usage
        if (!u) return finish(null)
        const windows = ['rolling', 'weekly', 'monthly'].map((k) => u[k]).filter(Boolean)
        if (windows.length === 0) return finish(null)
        let worst = 0
        let limited = false
        for (const w of windows) {
          const p = Number(w.percent)
          if (Number.isFinite(p) && p > worst) worst = p
          if (w.status === 'rate-limited' || (Number.isFinite(p) && p >= 100)) limited = true
        }
        finish({ remain: limited ? 0 : Math.max(0, 100 - worst), percent: worst, limited, at: Date.now(), source: 'opencode-go/v1/usage' })
      })
    }).catch(() => finish(null)).finally(() => clearTimeout(timer))
  })
}

/**
 * Live WorkBuddy credits: the plugin's own CLI `status --json` reads the
 * account and prints regions.cn.credits (about one second per call, hence the
 * TTL cache). No browser session, no credentials handled here.
 */
function queryWorkbuddyCredits() {
  return new Promise((resolve) => {
    const bin = workbuddyCliPath()
    if (!bin) return resolve(null)
    try {
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: process.env.DSH_HOME || join(homedir(), '.dsh') }
      const child = execFile(process.execPath, [bin, 'status', '--json'], { env, timeout: BALANCE_CLI_TIMEOUT_MS, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
        if (error) return resolve(null)
        try {
          const doc = JSON.parse(String(stdout))
          const cn = doc && doc.regions && doc.regions.cn
          if (cn && cn.status === 'signed-in' && typeof cn.credits === 'number' && Number.isFinite(cn.credits)) return resolve(cn.credits)
        } catch { /* fall through */ }
        resolve(null)
      })
      child.on('error', () => resolve(null))
    } catch { resolve(null) }
  })
}

/**
 * Read balances with a short TTL cache. WorkBuddy is refreshed live through its
 * CLI; codearts / trae come from the egg panel snapshot (source + timestamp are
 * recorded in every log line so staleness is visible).
 */
async function readBalances(force) {
  const now = Date.now()
  if (!force && balanceMemo.at !== 0 && now - balanceMemo.at < settings.guard.ttlMs) return balanceMemo.values
  if (balanceMemo.inflight) return balanceMemo.inflight
  const gen = balanceMemo.gen
  balanceMemo.inflight = (async () => {
    try {
      const values = readSnapshots()
      const [credits, minimax, ocgo] = await Promise.all([queryWorkbuddyCredits(), queryMinimaxCredits(), queryOpencodeGoUsage()])
      // A plugin reload (apply) during the await starts a new generation; an
      // older in-flight refresh must not overwrite the fresh memo.
      if (gen !== balanceMemo.gen) return balanceMemo.values
      if (credits !== null) values.workbuddy = { remain: credits, at: Date.now(), source: 'workbuddy-cli/status' }
      if (minimax !== null) values[MINIMAXCODE_ROUTE] = minimax
      if (ocgo !== null) values[OPENCODE_GO_ROUTE] = ocgo
      const loomy = readLoomyBalance()
      if (loomy !== null) values[LOOMY_ROUTE] = loomy
      balanceMemo.values = values
      balanceMemo.at = Date.now()
      return values
    } catch {
      return balanceMemo.values || {}
    } finally {
      if (gen === balanceMemo.gen) balanceMemo.inflight = null
    }
  })()
  return balanceMemo.inflight
}

function invalidateBalances() {
  balanceMemo.at = 0
}

/** Returns a reason object when the provider's known balance is under its floor. */
function guardBelowFloor(provider, balances) {
  const guard = settings.guard
  if (!guard || !guard.enabled) return null
  const floor = guard.dailyFloor[provider]
  if (typeof floor !== 'number' || floor <= 0) return null
  const b = balances && balances[provider]
  if (!b || typeof b.remain !== 'number' || !Number.isFinite(b.remain)) return null
  if (settings.guard.strictFloor[provider]) {
    // strict: below-or-equal counts as "under floor" (Loomy: daily pot exhausted)
    if (b.remain <= floor) return { remain: Math.round(b.remain * 100) / 100, floor, strict: true, dailyRemaining: b.dailyRemaining, permanentRemaining: b.permanentRemaining, source: b.source, at: b.at || null }
    return null
  }
  if (b.remain < floor) return { remain: Math.round(b.remain * 100) / 100, floor, source: b.source, at: b.at || null }
  return null
}

/** After a routed stream ends: drop the cache and log if balance fell below the floor. */
function balanceAfterRun(provider, model) {
  invalidateBalances()
  readBalances(true).then((balances) => {
    const below = guardBelowFloor(provider, balances)
    if (below) log('guard-below-floor', { provider, model, when: 'after-run', ...below })
  }).catch(() => { /* guard is best-effort */ })
}

async function resolveModel(ctx, provider, log_) {
  const hit = modelCache.get(provider)
  if (hit && Date.now() - hit.at < MODEL_CACHE_TTL_MS) return hit.id
  let models
  let listed = false
  try {
    models = await ctx.llm.listModels(provider)
    listed = true
  } catch (error) {
    log_('list-models-error', { provider, message: String((error && error.message) || error).slice(0, 200) })
  }
  if (Array.isArray(models)) {
    const found = models.find((m) => {
      const id = String((m && (m.id ?? m.model ?? m.modelId)) || '')
      const nm = String((m && (m.name ?? m.displayName)) || '')
      return FLASH_MODEL_RE.test(id) || FLASH_MODEL_RE.test(nm)
    })
    if (found) {
      const id = String(found.id ?? found.model ?? found.modelId)
      modelCache.set(provider, { id, at: Date.now() })
      return id
    }
  }
  if (!listed) return DEFAULT_MODEL_BY_PROVIDER[provider] || null
  return null
}

function recordResumeCandidate(options, provider, info) {
  if (!options || !options.signal || !isResumable(info)) return
  pendingResume.set(options.signal, {
    provider,
    code: String(info.code || 'UNKNOWN'),
    message: String(info.message || '').slice(0, 200),
    at: Date.now(),
  })
}

async function* runChain(ctx, options, next, plan) {
  refreshState()
  // plan: [{ provider, model }] — model-level route from RouterAdapter.
  // Without a plan, legacy behaviour: walk the auto chain (orderChain).
  const items = Array.isArray(plan) && plan.length > 0
    ? plan.map((p) => (typeof p === 'string' ? { provider: p, model: null } : { provider: p.provider, model: p.model || null }))
    : orderChain(options).map((p) => ({ provider: p, model: null }))
  if (options && options.signal && options.signal.aborted) {
    yield* next()
    return
  }
  // A new attempt for this turn begins: any failure recorded for the previous
  // attempt has been consumed (or was never handed to the error listener).
  if (options && options.signal) pendingResume.delete(options.signal)
  let balances = {}
  try { balances = await readBalances(false) } catch { balances = {} }
  for (const item of items) {
    const provider = item.provider
    if (cooling(provider)) {
      log('skip-cooling', { provider })
      continue
    }
    const below = guardBelowFloor(provider, balances)
    if (below) {
      log('skip-guard', { provider, ...below })
      continue
    }
    let model = item.model
    if (!model) {
      model = await resolveModel(ctx, provider, log)
      if (!model) {
        log('skip-no-model', { provider })
        continue
      }
    }
    const alt = { ...options, provider, model }
    let iterator
    try {
      iterator = ctx.llm.stream(alt)[Symbol.asyncIterator]()
    } catch (error) {
      const info = infoOf(error)
      markFailure(provider, info)
      log('provider-failed', { provider, model, ...info })
      continue
    }
    const buffered = []
    let failure = null
    let started = false
    try {
      while (true) {
        const step = await iterator.next()
        if (step.done) break
        const chunk = step.value
        const f = finishFailure(chunk)
        if (f) {
          if (f.aborted) {
            for (const b of buffered) yield b
            yield chunk
            return
          }
          if (f.code === 'IMAGE_OFFLOAD_REQUIRED' && f.offloadImages !== undefined) {
            // Request-scoped and recoverable: DSH's compaction-image-offload
            // marks the oldest images offloaded when it sees this failure with
            // `offloadImages`, then retries the same step. Swallowing it here
            // turned an image-budget condition into a dead route. Hand the
            // native finish chunk back untouched.
            try { if (iterator.return) await iterator.return() } catch { /* ignore */ }
            log('image-offload-required', { provider, model, count: f.offloadImages, message: f.message })
            yield chunk
            return
          }
          failure = f
          break
        }
        buffered.push(chunk)
        if (chunk && (chunk.type === 'finish' || isContentChunk(chunk))) {
          started = true
          break
        }
      }
    } catch (error) {
      const info = infoOf(error)
      const rawOffload = error && (error.offloadImages ?? (error.failure && error.failure.offloadImages))
      if (info.code === 'IMAGE_OFFLOAD_REQUIRED' && Number.isSafeInteger(rawOffload) && rawOffload > 0) {
        try { if (iterator.return) await iterator.return() } catch { /* ignore */ }
        log('image-offload-required', { provider, model, count: rawOffload, message: info.message })
        throw error
      }
      failure = infoOf(error)
    }
    if (failure) {
      try { if (iterator.return) await iterator.return() } catch { /* ignore */ }
      markFailure(provider, failure)
      log('provider-failed', { provider, model, code: failure.code, message: failure.message })
      continue
    }
    if (!started) {
      try { if (iterator.return) await iterator.return() } catch { /* ignore */ }
      markFailure(provider, { code: 'EMPTY_STREAM', message: 'stream ended before any content or finish chunk' })
      log('provider-failed', { provider, model, code: 'EMPTY_STREAM' })
      continue
    }
    clearFailure(provider)
    pinSession(options.sessionId, provider)
    log('routed', { provider, model, session: options.sessionId || null })
    for (const b of buffered) yield b
    try {
      while (true) {
        const step = await iterator.next()
        if (step.done) break
        const chunk = step.value
        const f = finishFailure(chunk)
        if (f && !f.aborted) {
          markFailure(provider, f)
          recordResumeCandidate(options, provider, f)
          log('midstream-failed', { provider, model, code: f.code, message: f.message })
        }
        yield chunk
      }
    } catch (error) {
      const info = infoOf(error)
      markFailure(provider, info)
      recordResumeCandidate(options, provider, info)
      log('midstream-threw', { provider, model, code: info.code, message: info.message })
      throw error
    } finally {
      balanceAfterRun(provider, model)
    }
    return
  }
  log('fallback-official', {})
  yield* next()
}

/**
 * DSH agent-loop asks its `agent/request-error` waterfall what to do after a
 * failed assistant attempt. Returning {kind:'retry'} makes the loop re-run the
 * same step with the same conversation state. We only answer that for a step
 * whose mid-stream failure came from a routed free provider and is resumable;
 * everything else falls through to the other listeners (llm-retry) and finally
 * to the original error.
 */
function onRequestError(ctx, payload, next) {
  try {
    const signal = payload && payload.signal
    const rec = signal ? pendingResume.get(signal) : undefined
    if (!rec) return next()
    pendingResume.delete(signal)
    if (signal && signal.aborted) return next()
    const info = infoOf(payload.failure)
    if (!isResumable(info)) {
      log('resume-skipped', { code: info.code, reason: 'not resumable' })
      return next()
    }
    let counts = resumeCounts.get(signal)
    if (!counts) { counts = new Map(); resumeCounts.set(signal, counts) }
    const key = `${payload.turn}:${payload.step}`
    const used = counts.get(key) || 0
    if (used >= settings.maxResumes) {
      log('resume-limit', { turn: payload.turn, step: payload.step, used, provider: rec.provider, code: info.code })
      return next()
    }
    counts.set(key, used + 1)
    log('resume-granted', { turn: payload.turn, step: payload.step, attempt: used + 1, failedProvider: rec.provider, code: info.code })
    return { kind: 'retry' }
  } catch (error) {
    log('resume-handler-error', { message: String((error && error.message) || error).slice(0, 200) })
    return next()
  }
}

function readSettings(config) {
  const c = config && typeof config === 'object' ? config : {}
  const chain = Array.isArray(c.chain) && c.chain.length > 0 ? c.chain.filter((p) => typeof p === 'string' && p.length > 0) : DEFAULT_CHAIN
  const rawGuard = c.guard && typeof c.guard === 'object' ? c.guard : {}
  const floorDays = typeof rawGuard.floorDays === 'number' && Number.isFinite(rawGuard.floorDays) && rawGuard.floorDays >= 0 ? rawGuard.floorDays : DEFAULT_FLOOR_DAYS
  const dailyFloor = Object.fromEntries(Object.entries(DEFAULT_DAILY_GRANT).map(([provider, grant]) => [provider, grant * floorDays]))
  for (const [provider, value] of Object.entries(DEFAULT_FIXED_FLOOR)) dailyFloor[provider] = value
  const floorOverride = { ...(c.dailyFloor && typeof c.dailyFloor === 'object' ? c.dailyFloor : {}), ...(rawGuard.dailyFloor && typeof rawGuard.dailyFloor === 'object' ? rawGuard.dailyFloor : {}) }
  for (const [provider, value] of Object.entries(floorOverride)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) dailyFloor[provider] = value
  }
  return {
    chain: chain.length > 0 ? chain : DEFAULT_CHAIN,
    sticky: c.sticky !== false,
    maxResumes: Number.isInteger(c.maxResumes) && c.maxResumes >= 0 ? c.maxResumes : 3,
    guard: {
      enabled: c.guard !== false && rawGuard.enabled !== false,
      floorDays,
      dailyFloor,
      strictFloor: { ...DEFAULT_STRICT_FLOORS },
      ttlMs: Number.isFinite(rawGuard.ttlMs) && rawGuard.ttlMs >= 0 ? rawGuard.ttlMs : DEFAULT_BALANCE_TTL_MS,
    },
    dailyFirst: DEFAULT_DAILY_FIRST.slice(),
    credit: Array.isArray(c.credit) ? c.credit.filter((p) => typeof p === 'string' && p.length > 0) : CREDIT_PROVIDER_IDS.slice(),
    subscription: Array.isArray(c.subscription) ? c.subscription.filter((p) => typeof p === 'string' && p.length > 0) : SUBSCRIPTION_PROVIDER_IDS.slice(),
    relay: Array.isArray(c.relay) ? c.relay.filter((p) => typeof p === 'string' && p.length > 0) : RELAY_PROVIDER_IDS.slice(),
    official: Array.isArray(c.official) ? c.official.filter((p) => typeof p === 'string' && p.length > 0) : OFFICIAL_PROVIDER_IDS.slice(),
  }
}

/**
 * 模型级的「自动路由赛博鸡蛋」供应商。
 *
 * 它不再按“供应商 × 默认 flash 模型”列出条目，而是把各积分（赛博鸡蛋）提供商的
 * 模型目录按同名模型合并成一张“模型表”：每个模型一项（同一个模型被多家提供时只显示一项）。
 * 选中某个模型后，router 按以下层次依次尝试，每层用该提供商自己的模型 id：
 *   1) 积分 — settings.credit 顺序里所有提供该模型的赛博鸡蛋；
 *   2) 订阅 — settings.subscription（如 OpenCode Go）；
 *   3) 官方 Key — deepseek-official。
 * 中转站层暂不参与。
 */
const ROUTE_MODEL_PREFIX = 'route:'

function parseRouterModelId(id) {
  const i = String(id).indexOf(':')
  if (i < 0) return null
  return { provider: id.slice(0, i), model: id.slice(i + 1) }
}

/** Normalize a model name/id into a comparison key that keeps CJK letters too. */
function normModelKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}
/** Strip a trailing 4-digit snapshot tag (1214 / 1017) — providers append their own snapshot. */
function stripSnapshot(key) {
  return key.replace(/([a-z])[0-9]{4}$/, '$1')
}
function modelAliases(model) {
  const out = new Set()
  for (const raw of [model.name, model.id]) {
    const k = normModelKey(raw)
    if (!k) continue
    out.add(k)
    const b = stripSnapshot(k)
    if (b && b !== k) out.add(b)
  }
  return [...out]
}

/** Price-multiplier suffix a provider appends to its own model name, e.g. " · x0.11". */
const MULTIPLIER_SUFFIX_RE = /\s*[·•]\s*x\s*\d+(?:\.\d+)?\s*$/i

/** Strip the first member's price-multiplier tag from a model display name. */
function stripMultiplier(name) {
  return String(name || '').replace(MULTIPLIER_SUFFIX_RE, '').trim()
}

/**
 * Picker label for a route group. A merged group is served by several
 * providers at different prices, so inheriting the first member's name
 * ("DeepSeek-V4.1-Flash · x0.11") misstates both the model and the price.
 * Multi-member groups get a clean model name plus an explicit auto-failover
 * tag; single-member groups keep the provider's own name as-is.
 */
function groupDisplayName(firstName, memberCount) {
  const raw = String(firstName || '').trim()
  if (memberCount <= 1) return raw
  const base = stripMultiplier(raw).replace(/-/g, ' ').replace(/\s+/g, ' ').trim()
  return (base || raw) + ' · 自动降级（多路）'
}

const UPSTREAM_LABEL = {
  workbuddy: 'WorkBuddy',
  codearts: 'CodeArts',
  trae: 'Trae',
  'trae-global': 'Trae Global',
  'dsh-opencode-go': 'OpenCode Go',
  '@loomy/dsh-loomy/loomy': 'Loomy',
  minimaxcode: 'MiniMax Code',
  'deepseek-official': '官方 Key',
}

class RouterAdapter {
  /** @param {object} ctx cordis context (for ctx.llm) */
  constructor(ctx) {
    this.ctx = ctx
    this.catalog = { groups: [], byId: new Map(), at: 0 }
    this.contextCache = new WeakMap()
  }

  providerInfo(provider) {
    return { id: provider, name: ROUTER_PROVIDER_NAME }
  }

  // Duck-typed LlmAdapter surface. Registration calls providerRetryPolicy()
  // directly (a missing method throws and aborts registration); the image
  // hooks are called when a request carries images.
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  async safeListModels(providerId) {
    try {
      const list = await this.ctx.llm.listModels(providerId)
      return Array.isArray(list) ? list : []
    } catch (error) {
      log('router-catalog-list-error', { provider: providerId, message: String((error && error.message) || error).slice(0, 200) })
      return []
    }
  }

  /**
   * Collect every participating provider's model list and merge same-model entries
   * across providers. Returns { groups, byId } where each group carries its ordered
   * member list [ {provider, modelId, tier} ].
   */
  async buildCatalog() {
    const providers = this.ctx.llm.listProviders().map((p) => p.id).filter((id) => id !== ROUTER_PROVIDER)
    const lists = {}
    await Promise.all(providers.map(async (pid) => { lists[pid] = await this.safeListModels(pid) }))
    try {
      const dump = {}
      for (const pid of providers) dump[pid] = (lists[pid] || []).map((m) => ({ id: m.id, name: m.name }))
      writeFileSync(join(dataDir(), 'models-dump.json'), JSON.stringify({ at: Date.now(), providers: dump }, null, 1), 'utf8')
    } catch { /* diagnostics only */ }

    // Rank providers: credit (in configured order) → subscription → official.
    const rank = new Map()
    let n = 0
    for (const pid of settings.credit) if (providers.includes(pid) && !rank.has(pid)) rank.set(pid, n++)
    for (const pid of settings.subscription) if (providers.includes(pid) && !rank.has(pid)) rank.set(pid, n++)
    for (const pid of settings.official) if (providers.includes(pid) && !rank.has(pid)) rank.set(pid, n++)

    const entries = []
    for (const pid of rank.keys()) {
      for (const m of lists[pid] || []) {
        const aliases = modelAliases(m)
        if (aliases.length === 0) continue
        entries.push({ pid, modelId: m.id, name: m.name || m.id, aliases, modalities: Array.isArray(m.inputModalities) ? m.inputModalities : undefined })
      }
    }

    // Union-find over alias keys: any two model entries sharing a name/id alias merge.
    const parent = new Map()
    const find = (x) => {
      let r = x
      while (parent.get(r) !== r) r = parent.get(r)
      while (parent.get(x) !== x) { const nx = parent.get(x); parent.set(x, r); x = nx }
      return r
    }
    for (const e of entries) for (const a of e.aliases) if (!parent.has(a)) parent.set(a, a)
    for (const e of entries) {
      const a0 = e.aliases[0]
      for (let i = 1; i < e.aliases.length; i++) {
        const ra = find(a0), rb = find(e.aliases[i])
        if (ra !== rb) parent.set(rb, ra)
      }
    }
    const comps = new Map()
    for (const e of entries) {
      const root = find(e.aliases[0])
      let c = comps.get(root)
      if (!c) { c = []; comps.set(root, c) }
      c.push(e)
    }

    const tierOf = (pid) => settings.credit.includes(pid) ? '积分' : settings.subscription.includes(pid) ? '订阅' : '官方 Key'
    const groups = []
    for (const members of comps.values()) {
      members.sort((a, b) => (rank.get(a.pid) ?? 999) - (rank.get(b.pid) ?? 999))
      const first = members[0]
      const key = first.aliases[0]
      const id = ROUTE_MODEL_PREFIX + key
      // human-readable tier summary
      const byTier = new Map()
      for (const m of members) {
        const t = tierOf(m.pid)
        if (!byTier.has(t)) byTier.set(t, [])
        const arr = byTier.get(t)
        const label = UPSTREAM_LABEL[m.pid] || m.pid
        if (!arr.includes(label)) arr.push(label)
      }
      const desc = [...byTier.entries()].map(([t, arr]) => t + '：' + arr.join(' / ')).join(' → ')
      const mods = new Set()
      for (const m of members) for (const x of (m.modalities || ['text'])) mods.add(x)
      if (!mods.has('text')) mods.add('text')
      groups.push({
        id, key, name: groupDisplayName(first.name, members.length), description: desc, modalities: [...mods],
        members: members.map((m) => ({ provider: m.pid, modelId: m.modelId, tier: tierOf(m.pid) })),
      })
    }
    groups.sort((a, b) => a.name.localeCompare(b.name))
    const byId = new Map(groups.map((g) => [g.id, g]))
    this.catalog = { groups, byId, at: Date.now() }
    log('router-catalog-built', { providers: providers.length, entries: entries.length, groups: groups.length })
    return this.catalog
  }

  async listModels(provider) {
    const catalog = await this.buildCatalog()
    const out = catalog.groups.map((g) => ({
      provider,
      id: g.id,
      name: g.name,
      description: g.description,
      inputModalities: [...g.modalities],
    }))
    log('router-list-models', { count: out.length })
    return out
  }

  /**
   * Declared capacity for a merged route. DSH prices model-switch compaction
   * and context pressure from resolveModel().context.contextWindow; without it
   * a long session fails to switch with MODEL_SWITCH_COMPACTION_FAILED
   * ("no context capacity ... configure contextWindow on that adapter model").
   * Use the highest-priority member's declared window: that is the provider
   * runChain tries first, and the one whose name the group carries. Taking the
   * minimum across members is wrong here: Trae declares 350k for V4.1 Flash,
   * which collapsed the route to 350k, and subtracting another member's 256k
   * default output cap pushed DSH's switch-compaction threshold down to ~28k
   * tokens on a 493k session. defaultMaxTokens is deliberately not declared:
   * native adapters apply their own output caps, and a declared default only
   * shrinks the compaction budget.
   */
  async groupContext(g, signal) {
    if (this.contextCache.has(g)) return this.contextCache.get(g)
    let contextWindow
    const windows = {}
    for (const m of g.members || []) {
      try {
        const info = await this.ctx.llm.resolveModelInfo(m.provider, m.modelId, signal)
        const cw = info && info.context && info.context.contextWindow
        if (Number.isInteger(cw) && cw > 0) {
          windows[m.provider + '/' + m.modelId] = cw
          contextWindow = cw
          break
        }
      } catch (error) {
        log('router-context-skip', { model: g.id, member: m.provider + '/' + m.modelId, message: String((error && error.message) || error).slice(0, 160) })
      }
    }
    const meta = {}
    if (contextWindow !== undefined) meta.context = { contextWindow }
    log('router-context', { model: g.id, ...meta, windows })
    this.contextCache.set(g, meta)
    return meta
  }

  async resolveModel(provider, model, signal) {
    log('router-resolve-enter', { provider, model })
    try {
      let g = this.catalog.byId.get(model)
      if (!g) {
        try { await this.buildCatalog() } catch { /* fall through */ }
        g = this.catalog.byId.get(model)
      }
      if (g) {
        const capacity = await this.groupContext(g, signal)
        return { provider, id: model, name: g.name, description: g.description, inputModalities: [...g.modalities], ...capacity }
      }
      return { provider, id: model, name: model || '自动路由', inputModalities: ['text', 'image'] }
    } catch (error) {
      log('router-resolve-error', { model, message: String((error && error.message) || error).slice(0, 200) })
      throw error
    }
  }

  async prepareCall(provider, model, signal) {
    log('router-prepare-call', { provider, model })
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) }
  }

  /**
   * Dispatch a picker request for a model-level route id (route:<key>):
   * candidates = credit providers that have the model (settings.credit order),
   * then subscription providers, then official key.
   * Legacy ids (auto / provider:model) keep their old behaviour.
   */
  stream(options) {
    const self = this
    return (async function* () {
      const key = String(options.model || '')
      if (key.startsWith(ROUTE_MODEL_PREFIX)) {
        let g = self.catalog.byId.get(key)
        if (!g) {
          try { await self.buildCatalog() } catch { /* handled below */ }
          g = self.catalog.byId.get(key)
        }
        if (!g) {
          log('router-model-missing', { model: key })
          const official = { ...options, provider: OFFICIAL_PROVIDER, model: 'deepseek-flash' }
          yield* self.ctx.llm.stream(official)
          return
        }
        const plan = g.members.map((m) => ({ provider: m.provider, model: m.modelId }))
        log('router-model-dispatch', { model: key, name: g.name, plan: plan.map((p) => p.provider + '/' + p.model).join(' ') })
        const fail = async function* () { throw new Error('egg-router: 模型 ' + g.name + ' 在积分、订阅、官方 Key 各层都没能成功') }
        yield* runChain(self.ctx, options, fail, plan)
        return
      }
      // Legacy: auto → old chain path.
      const parsed = parseRouterModelId(key)
      if (!parsed) {
        const official = { ...options, provider: OFFICIAL_PROVIDER, model: 'deepseek-flash' }
        log('router-auto', { chain: settings.chain })
        yield* runChain(self.ctx, official, () => self.ctx.llm.stream(official))
        return
      }
      const { provider, model } = parsed
      const alt = { ...options, provider, model }
      if (provider === OFFICIAL_PROVIDER) alt.model = 'deepseek-flash'
      log('router-pick', { provider, model })
      yield* self.ctx.llm.stream(alt)
    })()
  }
}
export function apply(ctx, config) {
  ensureDir()
  settings = readSettings(config)
  balanceMemo.at = 0
  balanceMemo.values = {}
  balanceMemo.inflight = null
  balanceMemo.gen += 1
  memory = loadState()
  try { lastStateMtime = statSync(stateFile()).mtimeMs } catch { lastStateMtime = 0 }
  try {
    if (existsSync(logFile()) && statSync(logFile()).size > 2 * 1024 * 1024) {
      renameSync(logFile(), logFile() + '.1')
    }
  } catch { /* ignore rotation failure */ }
  log('plugin-applied', { version: VERSION, ...settings, state: memory })

  // Register the model-level "自动路由赛博鸡蛋" provider.
  let adapter
  try {
    adapter = new RouterAdapter(ctx)
    ctx.llm.registerAdapter([ROUTER_PROVIDER], adapter)
    log('router-adapter-registered', { provider: ROUTER_PROVIDER })
    // Diagnostics: is the route still registered a moment later, and does the
    // runtime-level catalog expose it?
    setTimeout(() => {
      try {
        const ids = ctx.llm.listProviders().map((p) => p.id)
        log('router-route-probe', { registered: ids.includes(ROUTER_PROVIDER), providers: ids.join(',') })
        Promise.resolve(ctx.llm.listModels(ROUTER_PROVIDER)).then(
          (models) => log('router-route-probe-models', { count: Array.isArray(models) ? models.length : -1 }),
          (error) => log('router-route-probe-models-error', { message: String((error && error.message) || error).slice(0, 200) }),
        )
      } catch (error) {
        log('router-route-probe-error', { message: String((error && error.message) || error).slice(0, 200) })
      }
    }, 1500)
  } catch (error) {
    log('router-adapter-failed', { message: String((error && error.message) || error).slice(0, 200) })
  }

  // Optional: a missing/incompatible commands service must never take the
  // provider registration down with it (an apply() throw disposes the fiber).
  try {
    ctx.commands.register({
      definitionId: 'egg-router',
      name: 'router',
      description: '查看自动路由赛博鸡蛋的分层与已聚合模型数',
      input: { hint: '[status]' },
      handler: (invocation) => {
        const args = String(invocation.input || '').trim().toLowerCase().split(/\s+/)
        const cmd = args[0] || 'status'
        if (cmd !== 'status') return '用法：/router status'
        const g = adapter && adapter.catalog ? adapter.catalog.groups.length : 0
        return [
          '自动路由赛博鸡蛋（模型选择器里选一个模型后，按以下顺序降级）：',
          '  1) 积分（赛博鸡蛋）：' + (settings.credit.join(' → ') || '（无）'),
          '  2) 订阅：' + (settings.subscription.join(' → ') || '（无）'),
          '  3) 官方 Key：' + OFFICIAL_PROVIDER,
          '中转站层暂不参与。',
          '已聚合模型数：' + (g || '（尚未构建）'),
        ].join('\n')
      }
    })
  } catch (error) {
    log('router-command-failed', { message: String((error && error.message) || error).slice(0, 200) })
  }
  // No llm/stream waterfall hook: the three-tier fallback is entered only
  // through RouterAdapter.stream() when the picker's provider is egg-router.
  // A direct pick of any other provider never touches this router.
  ctx.on('agent/request-error', (payload, next) => onRequestError(ctx, payload, next))
}
