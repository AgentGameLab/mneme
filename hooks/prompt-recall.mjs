#!/usr/bin/env node
// ============================================================
// hooks/prompt-recall.mjs — mneme UserPromptSubmit auto-recall
// ============================================================
// Optional Claude Code hook that reads the user prompt, checks it against a
// small trigger set (infrastructure / operational lookups where memory helps
// most), runs a mneme recall through the CLI, and injects the top hits back
// into the conversation via `hookSpecificOutput.additionalContext`.
//
// Wire it in ~/.claude/settings.json:
//
//   {
//     "hooks": {
//       "UserPromptSubmit": [{
//         "hooks": [{
//           "type": "command",
//           "command": "node /abs/path/to/mneme/hooks/prompt-recall.mjs",
//           "timeout": 5
//         }]
//       }]
//     }
//   }
//
// Configuration (all optional — sensible defaults):
//   MNEME_DB_PATH          alias for TOKENMEM_DB_PATH; where mneme's engram.db lives
//   MNEME_INDEX_PATH       override for index.mjs (default: ../index.mjs)
//   MNEME_MIN_IMPORTANCE   floor for hits (default: 6)
//   MNEME_LEVEL            recall level filter (default: meta_knowledge,semi_abstract)
//   MNEME_MAX_VEC_DISTANCE drop hits farther than this when the server returned
//                          vector evidence (default: 0.95; ignored without embeddings)
//   MNEME_LIMIT            max recall candidates (default: 5)
//   MNEME_STATE_DIR        session-dedup file dir (default: ~/.claude/hooks)
//   MNEME_TIMEOUT_MS       spawn timeout (default: 2800; HTTP fallback capped at 750)
//
// Design notes:
//   - fast path only. Semantic recall would require an embedding key at
//     the client — out of scope for a zero-config default. Add it in a
//     downstream fork if you need it.
//   - DETECTION ONLY. Any error (missing DB, spawn crash, timeout) exits 0
//     silently — never breaks the user prompt.
//   - Session-scoped dedup: same rowid never re-injected within a session.

import { spawnSync } from 'node:child_process'
import { cliDeadlineMs, recallOverHttp } from './recall-http.mjs'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shouldTriggerPromptRecall, userPromptText, selectPromptRecallHits } from './prompt-recall-trigger.mjs'
import { enforcePrivacyPolicy } from '../lib/personal-federation.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const HOME = process.env.USERPROFILE || process.env.HOME || __dirname
const daemonSession = [
  'CRON_TASK_ID', 'CRON_DISPATCH_ID', 'DAEMON_CHILD', 'DAEMON_SESSION', 'DAEMON_CLAUDE_ERROR_LOG',
  'TOWN_DAEMON_ID', 'XQQ_DAEMON_SESSION', 'DETACHED_TASK_ID', 'FEISHU_CHAT_ID', 'FEISHU_CHAT_TYPE',
].some(key => Boolean(process.env[key]))

const privacyContext = {}
const privacyHeaders = {}
for (const [field, header, primaryKey, aliasKey] of [
  ['namespace', 'X-Memory-Namespace', 'MNEME_NAMESPACE', 'XQQ_MEMORY_NAMESPACE'],
  ['channelContext', 'X-Channel-Context', 'MNEME_CHANNEL_CONTEXT', 'XQQ_CHANNEL_CONTEXT'],
  ['callerRole', 'X-Caller-Role', 'MNEME_CALLER_ROLE', 'XQQ_CALLER_ROLE'],
]) {
  const primary = process.env[primaryKey]
  const alias = process.env[aliasKey]
  for (const value of [primary, alias]) {
    if (value !== undefined && !enforcePrivacyPolicy({ [field]: value }).allowed) process.exit(0)
  }
  const value = primary ?? alias
  if (value !== undefined) {
    privacyContext[field] = value
    privacyHeaders[header] = value
  }
}
if (!enforcePrivacyPolicy(privacyContext, { requireExplicitChannel: daemonSession }).allowed) process.exit(0)

// Parse a positive integer env var. Silently falls back to `fallback` on
// missing, non-numeric, negative, or NaN values — hook is fail-soft, we
// don't want a bad env like MNEME_TIMEOUT_MS=abc leaking a TimeoutNaNWarning
// to stderr and violating the "silent" contract.
function intEnv(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

// A caller that names a DB means THAT DB. See the identical helper in
// tool-recall-pre.mjs — kept duplicated because these two hooks are meant to
// be individually copyable.
//
// The recall request body carries a query and filters — it does not carry a
// database path, so the server answers from whichever DB it was started with.
// The CLI fallback forwards the path via env, the HTTP fast path cannot. So
// with MNEME_DB_PATH set and a server listening on the default port, the two
// paths quietly answer from different databases, and which one you get depends
// on whether a process happens to be up.
//
// An explicitly configured MNEME_HTTP_URL is the caller saying "that server
// serves the DB I named", and is honoured. Absent that, a pinned DB turns the
// fast path off and we spawn, which is slower and correct.
function resolveHttpUrl() {
  if (process.env.MNEME_HTTP_URL) return process.env.MNEME_HTTP_URL
  if (process.env.MNEME_DB_PATH || process.env.TOKENMEM_DB_PATH) return null
  return 'http://127.0.0.1:18792/recall'
}

const CFG = {
  // Prefer the already-running HTTP server: it holds the DB, extensions and
  // embedding config warm, so a recall costs a local round trip instead of a
  // full node cold start (~6ms vs ~1.6s measured). Falls back to spawning the
  // CLI when the server is down, so this stays a speedup and never a new
  // single point of failure.
  //
  // null when the caller pinned a DB but not a URL — see resolveHttpUrl().
  httpUrl: resolveHttpUrl(),
  // 1500 (was 800). The 800 came from the FTS-only era, when a healthy server
  // answered in single-digit ms and anything slower meant it was unwell. With
  // hybrid recall a healthy answer includes one embedding round trip
  // (170–480 ms measured), and since v2.11 we send this budget as deadline_ms
  // so the server degrades to FTS *inside* it — a longer wait can no longer
  // turn into a zombie call, so there is no reason to keep it tight. Still
  // well under the CLI spawn budget below, so the fallback fits after it.
  httpTimeoutMs: intEnv('MNEME_HTTP_TIMEOUT_MS', 1500),
  indexPath: process.env.MNEME_INDEX_PATH || resolve(__dirname, '..', 'index.mjs'),
  minImportance: intEnv('MNEME_MIN_IMPORTANCE', 6),
  // semi_abstract is in the default on purpose. The triggers are operational
  // (paths, ports, restarts, config), and the write-time meta gate downgrades
  // anything carrying a path, port or version to semi_abstract — so under a
  // meta-only filter the answers this hook exists to find could never match.
  level: process.env.MNEME_LEVEL || 'meta_knowledge,semi_abstract',
  maxVecDistance: (() => { const n = Number(process.env.MNEME_MAX_VEC_DISTANCE); return Number.isFinite(n) && n > 0 ? n : 0.95 })(),
  limit: intEnv('MNEME_LIMIT', 5),
  stateDir: process.env.MNEME_STATE_DIR || resolve(HOME, '.claude', 'hooks'),
  timeoutMs: intEnv('MNEME_TIMEOUT_MS', 2800),
}

function stateFilePath(sessionId) {
  const safe = (sessionId || 'unknown').replace(/[^\w-]/g, '_').slice(0, 36)
  return resolve(CFG.stateDir, `.mneme-prompt-recall-injected-${safe}.json`)
}

function loadInjected(sessionId) {
  try {
    const p = stateFilePath(sessionId)
    if (!existsSync(p)) return new Set()
    const data = JSON.parse(readFileSync(p, 'utf-8'))
    return new Set(Array.isArray(data.ids) ? data.ids : [])
  } catch { return new Set() }
}

function saveInjected(sessionId, idSet) {
  try {
    if (!existsSync(CFG.stateDir)) mkdirSync(CFG.stateDir, { recursive: true })
    const p = stateFilePath(sessionId)
    const tmp = p + '.tmp-' + process.pid
    const ids = Array.from(idSet).slice(-200)  // cap file size
    // Atomic write: full-content write to a per-pid temp, then rename. A
    // kill between write and rename leaves the previous state file intact
    // (no truncated JSON, no lost dedup). Orphaned .tmp files from a
    // crashed process will be overwritten by the next same-pid save.
    writeFileSync(tmp, JSON.stringify({ ids, ts: Date.now() }))
    renameSync(tmp, p)
  } catch { /* best-effort */ }
}

function passThroughDbEnv() {
  // MNEME_DB_PATH is the user-facing alias. mneme's engine reads
  // TOKENMEM_DB_PATH — bridge it here so users only need to set one.
  const env = { ...process.env }
  if (env.MNEME_DB_PATH && !env.TOKENMEM_DB_PATH) {
    env.TOKENMEM_DB_PATH = env.MNEME_DB_PATH
  }
  return env
}

async function runRecall(query, sessionId) {
  const viaHttp = await recallOverHttp(CFG, HOME, {
    query: query,
    limit: CFG.limit,
    min_importance: CFG.minImportance,
    level: CFG.level,
    // Prefer rows with vector evidence BEFORE the server trims to `limit`.
    // Otherwise the few slots go to character-level FTS and entity matches —
    // on CJK text that is mostly generic rows sharing one common noun — and the
    // semantically relevant rows sit just below the cut. Fail-open: with no
    // embeddings the server returns plain FTS rows in the same round trip.
    // (Servers older than 2.11.1 ignore the field and behave as before.)
    prefer_vec: true,
    source: 'mneme-prompt-recall',
    session_id: sessionId,
    // Tell the server how long we will actually wait, so a slow embedding
    // degrades to an FTS answer inside our budget instead of us aborting and
    // re-doing the whole recall in a cold spawned CLI. 100 ms covers transit;
    // the server takes its own 150 ms for fusion (see recallMemoriesHybrid),
    // so the embedding gets httpTimeoutMs − 250 — 1250 ms at the default.
    deadline_ms: Math.max(300, CFG.httpTimeoutMs - 100),
  }, { headers: privacyHeaders })
  if (viaHttp) return viaHttp

  const args = [
    CFG.indexPath,
    '--recall', query,
    '--format', 'json',
    '--min-importance', String(CFG.minImportance),
    '--level', CFG.level,
    '--limit', String(CFG.limit),
    '--source', 'mneme-prompt-recall',
    '--deadline-ms', String(cliDeadlineMs),
    '--prefer-vec',
    '--session-id', sessionId,
  ]
  const r = spawnSync(process.execPath, args, {
    encoding: 'utf-8',
    timeout: CFG.httpUrl ? Math.min(CFG.timeoutMs, 750) : CFG.timeoutMs,
    env: passThroughDbEnv(),
  })
  if (r.status !== 0 || r.error) return null
  const lines = (r.stdout || '').split('\n').filter(Boolean)
  for (const line of lines) {
    if (line.startsWith('{')) {
      try { return JSON.parse(line) } catch {}
    }
  }
  return null
}

function formatHit(h) {
  const tags = h.tags?.length ? ` #${h.tags.slice(0, 3).join(' #')}` : ''
  const sum = h.summary ? `\n  📌 ${h.summary}` : ''
  const body = (h.content || '').slice(0, 300).replace(/\n+/g, ' ')
  const trailer = (h.content || '').length > 300 ? '...' : ''
  return `[id:${h.id} ★${h.importance} ${h.memory_level || 'semi_abstract'}]${tags}${sum}\n  ${body}${trailer}`
}

// ── main ─────────────────────────────────────────────────
let input = ''
process.stdin.setEncoding('utf-8')
process.stdin.on('data', d => input += d)
process.stdin.on('end', async () => {
  let payload = {}
  try { payload = JSON.parse(input || '{}') } catch { process.exit(0) }

  const sessionId = payload.session_id || payload.sessionId || 'unknown'
  const prompt = userPromptText(payload.prompt || '')

  if (!shouldTriggerPromptRecall(prompt)) process.exit(0)

  const query = prompt.slice(0, 500)
  const recalled = await runRecall(query, sessionId)
  if (!recalled || !Array.isArray(recalled.hits)) process.exit(0)

  const hits = selectPromptRecallHits(query, recalled.hits, CFG.maxVecDistance)
  const injected = loadInjected(sessionId)
  const top = hits.filter(h => !injected.has(h.id)).slice(0, 3)
  const sections = []
  if (top.length) sections.push(
    `🧠 [mneme recall] Your prompt overlaps with ${top.length} stored memories (importance ≥ ${CFG.minImportance}). ` +
    `Skim them before grepping or guessing — if something is stale, tell the user which id to supersede.\n\n` +
    top.map(formatHit).join('\n\n'))

  const locations = []
  for (const row of Array.isArray(recalled.locations) ? recalled.locations : []) {
    if (typeof row?.name !== 'string' || typeof row.path !== 'string') continue
    const key = `loc:${row.name}`
    if (injected.has(key)) continue
    injected.add(key)
    locations.push(`- ${row.name}: ${row.path}`)
  }
  if (locations.length) sections.push(`📍 [mneme locations]\n${locations.join('\n')}`)
  if (!sections.length) process.exit(0)

  for (const h of top) injected.add(h.id)
  saveInjected(sessionId, injected)

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: sections.join('\n\n'),
    },
  }))
  process.exit(0)
})

// Safety net AND event-loop lifeline. Deliberately NOT unref()d: the stdin
// handler is async, so after the first await the synchronous frame returns and
// stdin is already closed. With nothing else referencing the loop Node exits 0
// before fetch can even open its socket — the hook goes silent and no recall
// happens at all. A ref()d timer keeps the loop alive; every completion path
// calls process.exit(0) explicitly, so this deadline is never actually waited on.
setTimeout(() => process.exit(0), CFG.timeoutMs + 200)
