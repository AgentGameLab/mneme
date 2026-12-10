import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, delimiter, extname, join, resolve } from 'node:path'
import { parseClaudeMemory, resolveClaudeMemoryDirs } from './claude-markdown-memory.mjs'
import { matchLocationsInPrompt } from '../hooks/prompt-recall-trigger.mjs'

const NAMESPACES = ['personal', 'team', 'all']
const CHANNELS = ['local_session', 'dm_owner', 'group_chat', 'team_only']
const ROLES = ['owner', 'member', 'guest', 'unknown']
const SOURCES = ['mneme', 'claude_md', 'codex_md']
const MARKDOWN_SOURCES = SOURCES.slice(1)
const MAX_FILES = 5_000
const MAX_FILE_BYTES = 1024 * 1024
const fileCache = new Map()

export const DAEMON_ENV_MARKERS = [
  'CRON_TASK_ID', 'CRON_DISPATCH_ID', 'DAEMON_CHILD', 'DAEMON_SESSION', 'DAEMON_CLAUDE_ERROR_LOG',
  'TOWN_DAEMON_ID', 'XQQ_DAEMON_SESSION', 'DETACHED_TASK_ID', 'FEISHU_CHAT_ID', 'FEISHU_CHAT_TYPE',
]

const privacyEnvFields = [
  ['namespace', 'X-Memory-Namespace', 'MNEME_NAMESPACE', 'XQQ_MEMORY_NAMESPACE'],
  ['channelContext', 'X-Channel-Context', 'MNEME_CHANNEL_CONTEXT', 'XQQ_CHANNEL_CONTEXT'],
  ['callerRole', 'X-Caller-Role', 'MNEME_CALLER_ROLE', 'XQQ_CALLER_ROLE'],
]

export function enforcePrivacyPolicy(
  { namespace = 'personal', channelContext, callerRole = 'owner' } = {},
  { requireExplicitChannel = false } = {},
) {
  const forbidden = { allowed: false, status: 403, error: 'personal_memory_forbidden' }
  const channel = channelContext === undefined ? 'local_session' : channelContext
  if (!NAMESPACES.includes(namespace) || !CHANNELS.includes(channel) || !ROLES.includes(callerRole)) {
    return { ...forbidden, reason: 'untrusted_context' }
  }
  if (namespace === 'team') {
    return { allowed: false, status: 200, blockedPersonal: true, error: null, reason: 'namespace_team_excludes_personal' }
  }
  if (requireExplicitChannel && channelContext === undefined) {
    return { ...forbidden, blockedPersonal: true, reason: 'daemon_host_requires_explicit_context' }
  }
  if (callerRole !== 'owner' || !['local_session', 'dm_owner'].includes(channel)) {
    return { ...forbidden, blockedPersonal: true, reason: 'group_chat_or_non_owner_blocked' }
  }
  return { allowed: true, status: 200, blockedPersonal: false, error: null, reason: null }
}

export function blockedPersonalResult(policy) {
  return {
    ...policy, ok: policy.status === 200, blockedPersonal: true,
    hits: [], locations: [], contradictions: [], stats: { cacheHits: 0, cacheMisses: 0 },
  }
}

function selectPrivacyValue(field, values) {
  let selected
  for (const value of values) {
    if (value === undefined) continue
    const policy = enforcePrivacyPolicy({ [field]: value })
    if (policy.reason === 'untrusted_context') return { policy }
    if (selected === undefined || !policy.allowed) selected = value
  }
  return { value: selected }
}

export function resolveEnvPrivacy(env = process.env) {
  const daemonSession = DAEMON_ENV_MARKERS.some(key => Boolean(env?.[key]))
  const context = {}
  const headers = {}
  for (const [field, header, primaryKey, aliasKey] of privacyEnvFields) {
    const { value, policy } = selectPrivacyValue(field, [env?.[primaryKey], env?.[aliasKey]])
    if (policy) return { daemonSession, context, headers, policy }
    if (value !== undefined) {
      context[field] = value
      headers[header] = value
    }
  }
  return { daemonSession, context, headers, policy: enforcePrivacyPolicy(context, { requireExplicitChannel: daemonSession }) }
}

export function mergePrivacyContexts(baseContext = {}, overlayContext = {}, { requireExplicitChannel = false } = {}) {
  const context = {}
  for (const field of ['namespace', 'channelContext', 'callerRole']) {
    const { value, policy } = selectPrivacyValue(field, [baseContext?.[field], overlayContext?.[field]])
    if (policy) return { context, policy }
    if (value !== undefined) context[field] = value
  }
  return { context, policy: enforcePrivacyPolicy(context, { requireExplicitChannel }) }
}

export function resolveCodexMemoryDirs({ env = process.env, home = env.USERPROFILE || env.HOME, codexMemoryDirs } = {}) {
  const dirs = Array.isArray(codexMemoryDirs) ? codexMemoryDirs
    : (env.MNEME_CODEX_MEMORY_DIRS?.trim() ? env.MNEME_CODEX_MEMORY_DIRS.split(delimiter)
      : (home ? [join(home, '.codex', 'memories')] : []))
  return [...new Set(dirs.filter(dir => typeof dir === 'string' && dir.trim()).map(dir => resolve(dir.trim())))].sort()
}

export function invalidateFederationCache() {
  fileCache.clear()
}

function* markdownFiles(directory, recursive) {
  let entries
  try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return }
  entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory() && recursive) yield* markdownFiles(path, true)
    if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') yield path
  }
}

function codexSections(raw, stem) {
  if (raw.includes('\uFFFD')) return []
  const sections = []
  let section = ''
  let body = []
  let fence = ''
  const append = () => {
    const content = body.join('\n').trim()
    if (section || content) sections.push({ section, name: section || stem, body: content })
  }
  for (const line of raw.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
    const heading = !fence && line.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/)
    if (heading) {
      append()
      section = heading[1]
      body = []
    } else {
      body.push(line)
    }
    if (marker && !fence) fence = marker
    else if (marker?.[0] === fence[0] && marker?.length >= fence.length && line.trim() === marker) fence = ''
  }
  append()
  return sections
}

export function readFederatedMarkdown({ sources = MARKDOWN_SOURCES, claudeMemoryDirs, claudeProjectsRoot, codexMemoryDirs, env, home } = {}) {
  const entries = []
  const stats = { cacheHits: 0, cacheMisses: 0 }
  for (const source of MARKDOWN_SOURCES) {
    if (!sources.includes(source)) continue
    const claude = source === 'claude_md'
    const directories = claude
      ? resolveClaudeMemoryDirs({ memoryDirs: claudeMemoryDirs, projectsRoot: claudeProjectsRoot, env, home })
      : resolveCodexMemoryDirs({ codexMemoryDirs, env, home })
    const previous = fileCache.get(source)
    const current = new Map()
    const seen = new Set()
    scan: for (const directory of directories) {
      for (const path of markdownFiles(directory, !claude)) {
        const stem = basename(path, extname(path))
        if (claude && stem.toLowerCase() === 'memory') continue
        if (seen.has(path)) continue
        if (seen.size >= MAX_FILES) break scan
        seen.add(path)
        try {
          const { mtimeMs, size } = statSync(path)
          const dump = !claude && /(?:^|[_-])(?:dump|raw_memories)(?:$|[_-])/i.test(stem)
          if (size > (dump ? MAX_FILE_BYTES / 2 : MAX_FILE_BYTES)) continue
          let cached = previous?.get(path)
          if (cached?.mtimeMs === mtimeMs && cached.size === size) {
            stats.cacheHits++
          } else {
            stats.cacheMisses++
            const raw = readFileSync(path, 'utf8')
            const parsed = claude ? [parseClaudeMemory(raw, { filePath: path })].filter(Boolean) : codexSections(raw, stem)
            cached = { mtimeMs, size, entries: parsed.map(({ name, body, description, section }, index) => ({
              source, id: claude ? path : `${path}#${index + 1}`, path, name, section,
              summary: description || section || null, body, content: body,
              modified_at: new Date(mtimeMs).toISOString(), mtimeMs,
              searchName: normalize(`${stem} ${name} ${description || ''}`), searchBody: normalize(body),
            })) }
          }
          current.set(path, cached)
          for (const entry of cached.entries) entries.push(entry)
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error
        }
      }
    }
    fileCache.set(source, current)
  }
  return { entries, stats }
}

const normalize = value => value.normalize('NFKC').toLowerCase()
const STOPWORDS = new Set(`the and for are was were this that with from have has had should will can may not now currently already project status policy memory system service use using when how what where then also next note config today because only same false true yes off after before more need said text date
项目 目前 当前 已经 现在 状态 规则 记忆 系统 服务 时间 使用 需要 之后 之前 这个 那个 这里 那里 今天 情况 怎么 如何 以及 相关 还是 仍然 记录 说明 版本 团队 默认 不再 暂时 立即 启停 同步 进行 推进 工作 内容 信息 停止`.split(/\s+/))
const GENERIC_CJK = new RegExp([...STOPWORDS].filter(word => /^\p{Script=Han}+$/u.test(word)).join('|'), 'gu')

function terms(text, latinMin = 3) {
  const found = new Set()
  for (const [run] of normalize(text).matchAll(/\p{Script=Han}+|[a-z0-9]+(?:[_-][a-z0-9]+)*/gu)) {
    if (/^\p{Script=Han}/u.test(run)) {
      const chars = [...run]
      for (let i = 1; i < chars.length; i++) found.add(chars[i - 1] + chars[i])
    } else if (run.length >= latinMin && !/^\d+$/.test(run)) {
      found.add(run)
    }
  }
  return [...found].filter(term => !STOPWORDS.has(term))
}

const POLARITIES = [
  [/(?:暂停|搁置|停止|停掉|关闭|废弃|下线|取消|冻结|\b(?:paused|stopped|halted|deprecated|disabled|cancelled)\b)/gi,
    /(?:在跑|运行中|正在跑|进行中|继续推进|活跃|启用|开启|上线|恢复|\b(?:running|active|in progress|enabled|resumed)\b)/gi],
  [/(?:禁止|严禁|不要|别用|禁用|避免|\b(?:never|forbid|forbidden|disallow|disable)\b)/gi,
    /(?:必须|务必|优先|默认使用|总是|允许|\b(?:always|must|require|default to)\b)/gi],
]
const POLARITY_WORDS = new RegExp(POLARITIES.flat().map(pattern => pattern.source).join('|'), 'gi')
const POSITIVE_NEGATIONS = /\b(?:not|never)\s+(?:active|running|enabled|resumed)\b|(?:没有|未|不再|不)(?:启用|开启|上线|运行中|在跑)/g
const POLICY_NEGATIONS = /\bnot\s+(?:allowed|required)\b|(?:没有|未|不再|不)允许/g
const newerTime = hit => hit.mtimeMs ?? (typeof hit.modified_at === 'number' ? hit.modified_at : Date.parse(hit.modified_at))

export function detectContradictions(hits) {
  const contradictions = []
  const buckets = new Map()
  const paired = new Set()
  for (const [index, hit] of hits.entries()) {
    const label = [hit.name, hit.summary].filter(Boolean).join(' ')
    const text = hit.content || hit.body || ''
    const claims = new Map()
    for (const clause of `${label}\n${text}`.split(/[\n。！？；!?;]+/u)) {
      const evidence = normalize(clause).replace(POSITIVE_NEGATIONS, ' disabled ').replace(POLICY_NEGATIONS, ' forbidden ')
      for (const [axis, patterns] of POLARITIES.entries()) {
        const signals = patterns.map(pattern => evidence.match(pattern)?.[0])
        if (Boolean(signals[0]) === Boolean(signals[1])) continue
        const side = signals[0] ? 0 : 1
        const polarity = axis * 2 + side
        const claim = claims.get(polarity) || { terms: new Set(), signal: signals[side] }
        for (const term of terms(`${label} ${evidence}`.replace(POLARITY_WORDS, ' ').replace(GENERIC_CJK, ' '))) claim.terms.add(term)
        claims.set(polarity, claim)
      }
    }
    for (const [polarity, claim] of claims) {
      for (const term of claim.terms) {
        const opposing = buckets.get(`${polarity ^ 1}:${term}`) || []
        for (const other of opposing) {
          if (hit.source === other.hit.source && (!hit.path || hit.path === other.hit.path)) continue
          const pairKey = `${other.index}:${index}`
          if (paired.has(pairKey)) continue
          paired.add(pairKey)
          const sharedTerms = [...claim.terms].filter(key => other.claim.terms.has(key)).sort()
          const leftTime = newerTime(other.hit) || 0
          const rightTime = newerTime(hit) || 0
          const newerSource = leftTime === rightTime ? null : (leftTime > rightTime ? other.hit.source : hit.source)
          const polarityPair = polarity % 2 ? [other.claim.signal, claim.signal] : [claim.signal, other.claim.signal]
          const note = 'Conflicting evidence in separate records. Review both before relying on either.'
          const details = { sharedTerms, polarityPair, newerSource, note }
          contradictions.push({ sources: [other.hit.source, hit.source], paths: [other.hit.path ?? null, hit.path ?? null], ...details })
          for (const [record, peer] of [[hit, other.hit], [other.hit, hit]]) {
            record.contradiction ??= { withSource: peer.source, withId: peer.id, withPath: peer.path ?? null, ...details }
          }
        }
      }
    }
    for (const [polarity, claim] of claims) {
      for (const term of claim.terms) {
        const key = `${polarity}:${term}`
        const bucket = buckets.get(key) || []
        if (bucket.length < 32) bucket.push({ hit, index, claim })
        buckets.set(key, bucket)
      }
    }
  }
  return contradictions
}

export async function federatedPersonalRecall({
  query, limit = 10, namespace = 'personal', channelContext = 'local_session', callerRole = 'owner',
  sources = SOURCES, includeLocations = true, deadlineMs = null, sessionId = null,
  mnemeRecallFn, locationsFn, claudeMemoryDirs, claudeProjectsRoot, codexMemoryDirs, env, home,
  queryEmbedding, includeVectors = false,
} = {}) {
  const policy = enforcePrivacyPolicy({ namespace, channelContext, callerRole })
  if (!policy.allowed) return { namespace, channelContext, ...blockedPersonalResult(policy) }

  const started = performance.now()
  const text = typeof query === 'string' ? query.trim().slice(0, 500) : ''
  const requested = Array.isArray(sources) ? sources : SOURCES
  const size = Number.isFinite(limit) ? Math.min(20, Math.max(1, Math.trunc(limit))) : 10
  const hits = []
  let locations = []
  let locationMatchMs = 0
  let stats = { cacheHits: 0, cacheMisses: 0 }
  if (text) {
    const phrase = normalize(text)
    const tokens = terms(text, 2)
    const markdown = readFederatedMarkdown({ sources: requested, claudeMemoryDirs, claudeProjectsRoot, codexMemoryDirs, env, home })
    stats = markdown.stats
    for (const { searchName, searchBody, ...entry } of markdown.entries) {
      let score = searchName.includes(phrase) || searchBody.includes(phrase) ? 12 : 0
      for (const token of tokens) score += searchName.includes(token) ? 5 : Number(searchBody.includes(token))
      if (score) hits.push({ ...entry, score })
    }
    if (requested.includes('mneme')) {
      if (!mnemeRecallFn || (includeLocations && !locationsFn)) {
        const mneme = await import('../index.mjs')
        mnemeRecallFn ??= mneme.recallForClients
        locationsFn ??= () => mneme.getCachedLocations({ readOnly: true })
      }
      if (includeLocations) {
        const cached = await locationsFn()
        const matchStarted = performance.now()
        locations = matchLocationsInPrompt(text, Array.isArray(cached) ? cached : cached.locations)
        locationMatchMs = performance.now() - matchStarted
      }
      const remaining = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Math.max(1, deadlineMs - (performance.now() - started)) : null
      const recalled = await mnemeRecallFn({
        query: text, limit: size, deadlineMs: remaining, sessionId, source: 'personal-federation', readOnly: true,
        ...(queryEmbedding !== undefined ? { queryEmbedding } : {}), ...(includeVectors ? { includeVectors } : {}),
      })
      const rows = Array.isArray(recalled) ? recalled : recalled.hits
      rows.forEach((row, index) => hits.push({
        ...row, source: 'mneme', path: row.path ?? null, name: row.name ?? row.summary ?? null,
        modified_at: row.modified_at ?? row.updated_at ?? row.created_at ?? null, score: 12 / (1 + index / 4),
      }))
    }
  }
  hits.sort((a, b) => b.score - a.score || (newerTime(b) || 0) - (newerTime(a) || 0))
  const ranked = hits.slice(0, size)
  const contradictions = detectContradictions(ranked)
  return {
    ...policy, ok: true, namespace, channelContext, hits: ranked, locations, contradictions,
    stats: { ...stats, locationMatchMs, tookMs: performance.now() - started },
  }
}
