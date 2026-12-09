import { cosineSimilarity } from '../index.mjs'
import { decodeVector } from '../vector-codec.mjs'
import { assertModelMetadataCompatibility } from './embed-cache.mjs'
import { characterBigrams } from './kos-local-store.mjs'
import { blockedPersonalResult, enforcePrivacyPolicy } from './personal-federation.mjs'

const snippet = hit => hit.content ?? hit.body ?? hit.snippet ?? hit.summary ?? hit.title ?? ''

function similarity(a, b) {
  if (a.vector?.length && b.vector?.length === a.vector.length) return cosineSimilarity(a.vector, b.vector)
  if (!a.grams.size || !b.grams.size) return 0
  let shared = 0
  for (const gram of a.grams) if (b.grams.has(gram)) shared++
  return 2 * shared / (a.grams.size + b.grams.size)
}

export function applyMmrDiversity(candidates, { maxCosine = 0.85, lambda = 0.7, limit = 8 } = {}) {
  const pool = candidates.map(hit => ({
    hit, relevance: Number.isFinite(hit.score) ? hit.score : 0,
    vector: Buffer.isBuffer(hit._vector) ? decodeVector(hit._vector) : hit._vector,
    grams: characterBigrams(snippet(hit)), redundancy: 0,
  }))
  const scale = Math.max(1, ...pool.map(entry => entry.relevance))
  const selected = []
  while (pool.length && selected.length < limit) {
    let best = -1
    let score = -Infinity
    for (const [index, entry] of pool.entries()) {
      if (entry.redundancy > maxCosine) continue
      const rank = lambda * entry.relevance / scale - (1 - lambda) * entry.redundancy
      if (rank > score) { best = index; score = rank }
    }
    if (best < 0) break
    const [chosen] = pool.splice(best, 1)
    selected.push(chosen.hit)
    for (const entry of pool) entry.redundancy = Math.max(entry.redundancy, similarity(entry, chosen))
  }
  return selected
}

export function publicRecallHit({ _vector, embedding, content_vector, ...hit }) {
  return hit
}

export async function runUnifiedPromptRecall({
  query, namespace = 'all', channelContext: explicitChannelContext, callerRole = 'owner', requireExplicitChannel = false,
  limit = 8, budget = 1800, deadlineMs = null, sessionId = null, includeResearch = false, maxStaleMs,
  kosStore, personalRecallFn, sources, includeLocations = true,
  embeddingConfig, embeddingCompatibility, embedCache, embedFn, timeoutMs = 2000, teamOnly = false,
} = {}) {
  const start = performance.now()
  const policy = enforcePrivacyPolicy({ namespace, channelContext: explicitChannelContext, callerRole }, { requireExplicitChannel })
  const channelContext = explicitChannelContext === undefined ? 'local_session' : explicitChannelContext
  const allowPersonal = !teamOnly && (namespace === 'all' || namespace === 'personal') && policy.allowed
  const allowTeam = teamOnly || namespace === 'team' || namespace === 'all'
  if (!allowTeam && !allowPersonal) {
    return {
      ...blockedPersonalResult(policy), namespace, channelContext, teamHits: [], personalHits: [],
      personalBlocked: true, embedCalls: 0, embedCacheHit: false,
    }
  }
  const text = String(query ?? '').trim().slice(0, 8000)
  const size = Number.isFinite(limit) ? Math.max(0, Math.min(100, Math.trunc(limit))) : 8
  const charLimit = Number.isFinite(budget) ? Math.max(0, Math.trunc(budget)) : 1800
  const getCompatibility = () => (typeof embeddingCompatibility === 'function' ? embeddingCompatibility() : embeddingCompatibility)
    ?? assertModelMetadataCompatibility({
    configured: embeddingConfig, ...(allowTeam ? kosStore?.metadata?.() : {}),
  })
  let queryEmbedding = null
  let embedCacheHit = false
  let embedCalls = 0
  let embeddingBlindNotice = null
  let compatibility = getCompatibility()
  if (compatibility.ok && text && size && embeddingConfig?.configured && embedCache) {
    const wait = deadlineMs > 0 ? Math.min(timeoutMs, Math.max(1, deadlineMs - 150)) : timeoutMs
    try {
      const result = await embedCache.getOrEmbed({ config: embeddingConfig, text, embedFn, timeoutMs: wait })
      queryEmbedding = result.vector
      embedCacheHit = result.cacheHit
      embedCalls = result.embedCalls
    } catch (error) {
      embedCalls = error.embedCalls ?? 0
      embeddingBlindNotice = {
        reason: error.code === 'EMBEDDING_CONFIG_MISSING' ? error.code : 'EMBEDDING_REQUEST_FAILED',
        message: 'Shared query embedding failed. Using lexical recall.',
      }
    }
    compatibility = getCompatibility()
  }
  if (!compatibility.ok) {
    queryEmbedding = null
    embeddingBlindNotice = { reason: compatibility.code, message: compatibility.reasons.join('; ') }
  }
  const team = allowTeam && kosStore?.recallTeam({
    query: text, queryEmbedding, limit: teamOnly ? size : size * 4, includeResearch, maxStaleMs,
    embeddingModel: embeddingConfig?.model,
  })
  const embedding = { embedCalls, embedCacheHit, embeddingBlindNotice }
  if (teamOnly) return { ...team, ...embedding, hits: (team?.hits ?? []).map(publicRecallHit) }
  const personal = allowPersonal && size && personalRecallFn
    ? await personalRecallFn({
        query: text, queryEmbedding, limit: size * 4, sessionId, namespace, channelContext, callerRole, sources, includeLocations,
        deadlineMs: deadlineMs > 0 ? Math.max(1, deadlineMs - (performance.now() - start)) : null,
      })
    : null
  const teamHits = (team?.hits ?? []).map(hit => ({ ...hit, source: hit.source || 'kos-local', namespace: 'team' }))
  const personalHits = (personal?.hits ?? []).map((hit, index) => ({
    ...hit, score: 1 / (1 + index / 4), source: hit.source || 'mneme', namespace: 'personal',
  }))
  const selected = applyMmrDiversity([...teamHits, ...personalHits], { limit: size })
  let budgetUsed = 0
  let truncated = false
  const hits = []
  for (const candidate of selected) {
    const { title, name, summary, body, content, snippet: previousSnippet, ...metadata } = publicRecallHit(candidate)
    const label = String(title ?? name ?? summary ?? '')
    const excerpt = String(snippet(candidate))
    const formatted = label && label !== excerpt ? `${label}\n${excerpt}` : excerpt
    const remaining = charLimit - budgetUsed
    if (remaining <= 0) { truncated = true; break }
    const clipped = formatted.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, '')
    budgetUsed += clipped.length
    truncated ||= clipped.length < formatted.length
    hits.push({ ...metadata, snippet: clipped })
  }
  return {
    ok: true, namespace, channelContext, personalBlocked: !allowPersonal, blockedPersonal: !allowPersonal,
    hits, teamHits: hits.filter(hit => hit.namespace === 'team'), personalHits: hits.filter(hit => hit.namespace === 'personal'),
    locations: personal?.locations ?? [], contradictions: personal?.contradictions ?? [],
    locationMatchMs: personal?.stats?.locationMatchMs ?? 0,
    staleBlindNotice: team?.staleBlindNotice ?? false, lastSyncAt: team?.lastSyncAt ?? null,
    ...embedding, budgetUsed, truncated, tookMs: performance.now() - start,
  }
}
