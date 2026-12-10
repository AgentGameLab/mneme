import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { resolveDbPath } from '../index.mjs'
import { decodeVector, encodeVector } from '../vector-codec.mjs'

const configError = 'EMBEDDING_BASE_URL and EMBEDDING_MODEL are required when embeddings are enabled (no silent OpenAI fallback)'
const normalizeText = text => String(text ?? '').normalize('NFKC').trim().slice(0, 8000)

export function resolveSharedEmbeddingConfig(env = process.env) {
  const apiKey = env.EMBEDDING_API_KEY?.trim()
  const baseUrl = [env.EMBEDDING_BASE_URL, env.EMBEDDING_API_URL, env.EMBEDDING_API_BASE_URL]
    .find(v => typeof v === 'string' && v.trim())?.trim().replace(/\/+$/, '')
  const model = env.EMBEDDING_MODEL?.trim()
  const rawDim = env.EMBEDDING_DIMENSION ?? env.EMBEDDING_DIM
  if (!apiKey && !baseUrl && !model && rawDim == null) {
    return { configured: false, error: null, code: 'EMBEDDING_DISABLED' }
  }
  const dim = rawDim == null ? null : Number(rawDim)
  let url
  if (baseUrl) {
    try { url = new URL(baseUrl) } catch { /* reported as a missing or invalid configuration below */ }
  }
  if (!model || !url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash ||
      (dim !== null && (!Number.isSafeInteger(dim) || dim <= 0))) {
    return { configured: false, failedLoud: true, code: 'EMBEDDING_CONFIG_MISSING', error: configError }
  }
  return { configured: true, failedLoud: false, apiKey, baseUrl, baseHost: url.host.toLowerCase(), model, dim }
}

export function buildEmbedCacheKey({ baseHost, model, dim, text }) {
  return createHash('sha256')
    .update(`${String(baseHost).toLowerCase()}|${String(model).trim()}|${Number(dim) || 0}|${normalizeText(text)}`)
    .digest('hex')
}

export function assertModelMetadataCompatibility({ configured, storedMeta, sampleDim = null }) {
  if (configured?.failedLoud) {
    return { ok: false, code: 'EMBEDDING_CONFIG_MISSING', reasons: [configured.error] }
  }
  if (!configured?.configured) return { ok: true, skipped: true, reasons: [] }

  const { baseHost, model, dim } = configured
  const stored = {
    baseHost: storedMeta?.embed_base_host?.toLowerCase(),
    model: storedMeta?.embed_model,
    dim: storedMeta?.embed_dim == null ? null : Number(storedMeta.embed_dim),
  }
  const reasons = []
  if (stored.baseHost && baseHost !== stored.baseHost) reasons.push('embedding base host differs')
  if (stored.model && model !== stored.model) reasons.push('embedding model differs')
  if ((dim != null && stored.dim != null && dim !== stored.dim) ||
      (sampleDim != null && (dim ?? stored.dim) != null && sampleDim !== (dim ?? stored.dim))) {
    reasons.push('embedding dimension differs')
  }
  return reasons.length
    ? { ok: false, code: 'EMBEDDING_MODEL_MISMATCH', reasons, configured: { baseHost, model, dim }, stored }
    : { ok: true, reasons: [] }
}

// Reject aliases to the personal database before opening a separate writable handle.
export function assertSeparateDb(path, otherPath) {
  const absolute = file => {
    try { return realpathSync(file) } catch {
      try { return join(realpathSync(dirname(resolve(file))), basename(file)) }
      catch { return resolve(file) }
    }
  }
  const comparable = file => process.platform === 'win32' ? absolute(file).toLowerCase() : absolute(file)
  const stat = file => statSync(file, { throwIfNoEntry: false, bigint: true })
  if (comparable(path) !== comparable(otherPath)) {
    const left = stat(path)
    const right = stat(otherPath)
    if (!left?.ino || !right || left.ino !== right.ino || left.dev !== right.dev) return
  }
  throw new Error('Memory databases must use distinct files')
}

async function fetchEmbedding({ config, text, signal }) {
  const headers = { 'Content-Type': 'application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
  const response = await fetch(`${config.baseUrl}/embeddings`, {
    method: 'POST', headers, signal, redirect: 'error',
    body: JSON.stringify({ model: config.model, input: text, dimensions: config.dim || undefined, encoding_format: 'float' }),
  })
  if (!response.ok) throw new Error(`Embedding endpoint returned HTTP ${response.status}`)
  return (await response.json())?.data?.[0]?.embedding
}

export function openEmbedCache({
  dbPath = process.env.MNEME_EMBED_CACHE_PATH || join(dirname(resolveDbPath()), 'embed-cache.db'),
  ttlMs = 7 * 86_400_000, maxEntries = 20_000, now = Date.now,
} = {}) {
  assertSeparateDb(dbPath, resolveDbPath())
  assertSeparateDb(dbPath, process.env.MNEME_KOS_LOCAL_DB_PATH || join(dirname(resolveDbPath()), 'kos-local.db'))
  const db = new Database(dbPath)
  db.pragma('busy_timeout = 5000')
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS embed_cache (
      cache_key TEXT PRIMARY KEY, base_host TEXT NOT NULL, model TEXT NOT NULL,
      dim INTEGER NOT NULL, vector BLOB NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_embed_cache_lru ON embed_cache(last_used_at ASC);
  `)
  const read = db.prepare('SELECT vector, created_at FROM embed_cache WHERE cache_key = ?')
  const touch = db.prepare('UPDATE embed_cache SET last_used_at = ? WHERE cache_key = ?')
  const remove = db.prepare('DELETE FROM embed_cache WHERE cache_key = ? AND created_at = ?')
  const count = db.prepare('SELECT COUNT(*) FROM embed_cache').pluck()
  const write = db.prepare(`INSERT INTO embed_cache VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET vector = excluded.vector, created_at = excluded.created_at,
      last_used_at = excluded.last_used_at`)
  const evict = db.prepare(`DELETE FROM embed_cache WHERE rowid IN (
    SELECT rowid FROM embed_cache ORDER BY last_used_at, rowid LIMIT ?)`)
  const persist = db.transaction((tuple, blob) => {
    const time = now()
    write.run(buildEmbedCacheKey(tuple), tuple.baseHost.toLowerCase(), tuple.model.trim(), Number(tuple.dim) || 0, blob, time, time)
    const excess = count.get() - maxEntries
    if (excess > 0) evict.run(excess)
  })
  const pending = new Map()

  function get(tuple) {
    const key = buildEmbedCacheKey(tuple)
    const row = read.get(key)
    if (!row) return null
    const time = now()
    const vector = time - row.created_at < ttlMs && decodeVector(row.vector)
    if (!vector) {
      remove.run(key, row.created_at)
      return null
    }
    touch.run(time, key)
    return Float32Array.from(vector)
  }

  function set({ vector, ...tuple }) {
    const valid = (Array.isArray(vector) || vector instanceof Float32Array) && vector.length &&
      vector.every(Number.isFinite) && (!(tuple.dim > 0) || vector.length === Number(tuple.dim))
    const blob = valid && encodeVector(vector)
    if (!blob) throw new TypeError('Invalid embedding vector or dimension')
    persist.immediate(tuple, blob)
  }

  async function getOrEmbed({ config, text, embedFn = fetchEmbedding, timeoutMs = 2000 }) {
    if (config?.failedLoud || (config?.configured && (!config.baseHost || !config.model))) {
      throw Object.assign(new Error(configError), { code: 'EMBEDDING_CONFIG_MISSING' })
    }
    if (!config?.configured) return { vector: null, cacheHit: false, skipped: true, tookMs: 0 }
    const start = performance.now()
    const tuple = { ...config, text: normalizeText(text) }
    const key = buildEmbedCacheKey(tuple)
    const cached = get(tuple)
    if (cached) return { vector: cached, cacheHit: true, embedCalls: 0, tookMs: performance.now() - start }
    const existing = pending.get(key)
    if (existing) return { vector: await existing, cacheHit: false, embedCalls: 0, tookMs: performance.now() - start }

    const signal = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, Math.floor(timeoutMs))))
    let onAbort
    const timeout = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    const task = Promise.race([timeout, Promise.resolve().then(() => embedFn({ config, text: tuple.text, signal, timeoutMs }))])
      .then(vector => {
        set({ ...tuple, vector })
        return Float32Array.from(vector)
      })
    pending.set(key, task)
    try {
      return { vector: await task, cacheHit: false, embedCalls: 1, tookMs: performance.now() - start }
    } catch (cause) {
      throw Object.assign(new Error('Shared query embedding failed', { cause }), { embedCalls: 1 })
    } finally {
      signal.removeEventListener('abort', onAbort)
      pending.delete(key)
    }
  }

  return { get, set, getOrEmbed, stats: () => ({ entries: count.get(), inFlight: pending.size }), close: () => db.close() }
}
