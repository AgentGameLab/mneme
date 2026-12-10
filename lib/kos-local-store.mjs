import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import Database from 'better-sqlite3'
import { cosineSimilarity, ensureSimpleExtension, resolveDbPath } from '../index.mjs'
import { decodeVector, encodeVector } from '../vector-codec.mjs'
import { assertSeparateDb } from './embed-cache.mjs'

const TELEMETRY = /^(?:cron-run-|cron-digest-)/i
const REPORT = /^cron-report-/i
const RESEARCH = /(?:^steam-l0-|(?:^|-)decompose(?:-|$))/i
const normalizedPath = value => typeof value === 'string'
  ? value.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
  : ''
const basename = value => normalizedPath(value).split('/').at(-1).replace(/\.md$/i, '')

export const isRejectedCronKey = cardOrKey => typeof cardOrKey === 'string'
  ? TELEMETRY.test(basename(cardOrKey))
  : cardOrKey != null && classifySpecies(cardOrKey) === 'telemetry'

export function classifySpecies(card) {
  const species = card.species ?? card.metadata?.species
  const paths = [card.source_file, card.kos_file, card.path, card.card_key, card.metadata?.kos_file]
  const names = [...paths, card.slug, card.kos_slug, card.name, card.id, card.metadata?.kos_slug].map(basename)
  if (species === 'telemetry' || names.some(name => TELEMETRY.test(name))) return 'telemetry'
  if (species === 'report' || names.some(name => REPORT.test(name))) return 'report'
  if (species === 'research' || card.scope === 'research' ||
    paths.some(path => /^research\/(?:by-owner\/)?/i.test(normalizedPath(path))) ||
    names.some(name => RESEARCH.test(name)) ||
    (Array.isArray(card.tags) && card.tags.some(tag => tag === 'owner-workspace' || tag === 'research-lane'))) return 'research'
  return 'normative'
}

const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export function characterBigrams(text) {
  const chars = [...normalize(String(text)).replaceAll(' ', '')]
  return new Set(chars.length < 2 ? chars : chars.slice(1).map((char, i) => chars[i] + char))
}

function lexicalTokens(text) {
  const tokens = []
  for (const [run] of normalize(text).matchAll(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)) {
    if (!/^\p{Script=Han}/u.test(run)) {
      tokens.push(run)
      continue
    }
    const chars = [...run]
    tokens.push(...chars)
    for (let i = 1; i < chars.length; i++) tokens.push(chars[i - 1] + chars[i])
  }
  return tokens
}

function recallKeyScore(query, key, queryBigrams) {
  if (query === key) return 4
  if (query.includes(key) || (query.length >= 2 && key.includes(query))) return 3
  const tokens = characterBigrams(key)
  let matched = 0
  for (const token of tokens) if (queryBigrams.has(token)) matched++
  const overlap = 2 * matched / (tokens.size + queryBigrams.size)
  return overlap >= 0.5 ? overlap : 0
}

const active = `c.deleted_at IS NULL AND c.superseded_by IS NULL
  AND c.card_key NOT LIKE 'cron-run-%' AND c.card_key NOT LIKE 'cron-digest-%'`
const eligible = `${active} AND (? OR c.species != 'research')`

export function openKosLocalStore({
  dbPath = process.env.MNEME_KOS_LOCAL_DB_PATH || join(dirname(resolveDbPath()), 'kos-local.db'),
  now = Date.now,
} = {}) {
  assertSeparateDb(dbPath, resolveDbPath())
  const db = new Database(dbPath)
  db.pragma('busy_timeout = 5000')
  db.pragma('journal_mode = WAL')
  ensureSimpleExtension(db)
  // Pre-tokenize Han text so the replica has the same index format with or
  // without the optional native tokenizer.
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_cards (
      id TEXT PRIMARY KEY,
      card_key TEXT UNIQUE NOT NULL,
      species TEXT NOT NULL DEFAULT 'normative' CHECK (species IN ('normative', 'report', 'research')),
      maturity TEXT NOT NULL DEFAULT 'draft',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      superseded_by TEXT,
      embedding BLOB,
      embed_model TEXT,
      embed_dim INTEGER,
      body_sha256 TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_team_cards_active ON team_cards(species, updated_at DESC)
      WHERE deleted_at IS NULL AND superseded_by IS NULL;
    CREATE TRIGGER IF NOT EXISTS preserve_frozen_team_body
      BEFORE UPDATE OF body, body_sha256 ON team_cards
      WHEN OLD.maturity = 'frozen' AND (OLD.body != NEW.body OR OLD.body_sha256 != NEW.body_sha256)
      BEGIN SELECT RAISE(ABORT, 'Frozen team card body is immutable'); END;
    CREATE TABLE IF NOT EXISTS team_edges (
      src_id TEXT NOT NULL, dst_id TEXT NOT NULL, relation TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (src_id, dst_id, relation)
    );
    CREATE INDEX IF NOT EXISTS idx_team_edges_src ON team_edges(src_id);
    CREATE INDEX IF NOT EXISTS idx_team_edges_dst ON team_edges(dst_id);
    CREATE TABLE IF NOT EXISTS recall_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL, query_key TEXT NOT NULL, normalized_key TEXT NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
      UNIQUE (card_id, normalized_key)
    );
    CREATE INDEX IF NOT EXISTS idx_recall_keys_card ON recall_keys(card_id);
    CREATE INDEX IF NOT EXISTS idx_recall_keys_norm ON recall_keys(normalized_key);
    CREATE TABLE IF NOT EXISTS sync_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_cursor TEXT, last_sync_at INTEGER, embed_base_host TEXT, embed_model TEXT, embed_dim INTEGER
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS team_cards_fts USING fts5(title, body, tags, card_key, tokenize='unicode61');
  `)

  const matchingCards = db.prepare(`SELECT id, card_key, updated_at, maturity, body, body_sha256
    FROM team_cards WHERE card_key = @card_key OR id = @id`)
  const writeCard = db.prepare(`INSERT INTO team_cards VALUES (
    @id, @card_key, @species, @maturity, @title, @body, @tags, @updated_at,
    @deleted_at, @superseded_by, @embedding, @embed_model, @embed_dim, @body_sha256
  ) ON CONFLICT(card_key) DO UPDATE SET id = excluded.id, species = excluded.species,
    maturity = CASE WHEN team_cards.maturity = 'frozen' THEN team_cards.maturity ELSE excluded.maturity END,
    title = excluded.title, body = excluded.body, tags = excluded.tags,
    updated_at = excluded.updated_at,
    deleted_at = CASE WHEN excluded.id = team_cards.id THEN COALESCE(excluded.deleted_at, team_cards.deleted_at) ELSE excluded.deleted_at END,
    superseded_by = CASE WHEN excluded.id = team_cards.id THEN COALESCE(excluded.superseded_by, team_cards.superseded_by) ELSE excluded.superseded_by END,
    embedding = excluded.embedding, embed_model = excluded.embed_model, embed_dim = excluded.embed_dim,
    body_sha256 = excluded.body_sha256
    RETURNING rowid, deleted_at, superseded_by`)
  const deleteFts = db.prepare('DELETE FROM team_cards_fts WHERE rowid = ?')
  const writeFts = db.prepare('INSERT INTO team_cards_fts(rowid, title, body, tags, card_key) VALUES (?, ?, ?, ?, ?)')
  const moveRecallKeys = db.prepare('UPDATE recall_keys SET card_id = ? WHERE card_id = ?')
  const updateTombstone = db.prepare(`UPDATE team_cards SET deleted_at = COALESCE(@deletedAt, deleted_at),
    superseded_by = COALESCE(@supersededBy, superseded_by), updated_at = MAX(updated_at, @updatedAt)
    WHERE ((@id IS NOT NULL AND id = @id) OR (@id IS NULL AND card_key = @cardKey))
      AND @updatedAt >= updated_at
      AND COALESCE(@supersededBy, '') <> id
    RETURNING rowid, deleted_at, superseded_by`)
  const writeEdge = db.prepare(`INSERT INTO team_edges VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(src_id, dst_id, relation) DO UPDATE SET weight = excluded.weight, updated_at = excluded.updated_at
    WHERE excluded.updated_at >= team_edges.updated_at`)
  const writeSyncMeta = db.prepare(`INSERT INTO sync_meta VALUES (1, @cursor, @nowMs, @host, @model, @dim)
    ON CONFLICT(id) DO UPDATE SET last_cursor = excluded.last_cursor, last_sync_at = excluded.last_sync_at,
    embed_base_host = CASE WHEN @hasMeta THEN excluded.embed_base_host ELSE sync_meta.embed_base_host END,
    embed_model = CASE WHEN @hasMeta THEN excluded.embed_model ELSE sync_meta.embed_model END,
    embed_dim = CASE WHEN @hasMeta THEN excluded.embed_dim ELSE sync_meta.embed_dim END`)
  const getSyncMeta = db.prepare('SELECT * FROM sync_meta WHERE id = 1')
  const sampleDim = db.prepare(`SELECT c.embed_dim FROM team_cards c WHERE ${active} AND c.embedding IS NOT NULL LIMIT 1`).pluck()
  const isActive = db.prepare(`SELECT 1 FROM team_cards c WHERE c.id = ? AND ${active}`)
  const writeKey = db.prepare(`INSERT INTO recall_keys (card_id, query_key, normalized_key, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(card_id, normalized_key) DO UPDATE SET
    hit_count = recall_keys.hit_count + 1, last_seen_at = MAX(recall_keys.last_seen_at, excluded.last_seen_at)
    RETURNING hit_count`).pluck()
  const countActive = db.prepare(`SELECT COUNT(*) FROM team_cards c WHERE ${eligible}`).pluck()
  const lexical = db.prepare(`SELECT c.*, bm25(team_cards_fts, 4, 1, 2, 3) AS rank
    FROM team_cards_fts JOIN team_cards c ON c.rowid = team_cards_fts.rowid
    WHERE team_cards_fts MATCH ? AND ${eligible} ORDER BY rank LIMIT ?`)
  const keyRows = db.prepare(`SELECT k.card_id, k.normalized_key FROM recall_keys k JOIN team_cards c ON c.id = k.card_id
    WHERE ${eligible}`)
  const byId = db.prepare(`SELECT c.* FROM team_cards c WHERE c.id = ? AND ${eligible}`)
  const vectorRows = db.prepare(`SELECT c.* FROM team_cards c WHERE ${eligible} AND c.embed_dim = ? AND c.embedding IS NOT NULL
    AND (? IS NULL OR c.embed_model IS NULL OR c.embed_model = ?)`)

  function put(card, nowMs, counts) {
    const species = classifySpecies(card)
    if (species === 'telemetry') { counts.rejectedCron++; return }
    if (card.scope && card.scope !== 'team') { counts.rejectedScope++; return }
    const { id, card_key = id, body, title, tags = [], embedding } = card
    if (![id, card_key, title, body].every(value => typeof value === 'string') || !id || !card_key) {
      throw new TypeError('Card id, card_key, title and body must be strings')
    }
    const updatedAt = card.updated_at ?? nowMs
    const matches = matchingCards.all({ id, card_key })
    const existing = matches.find(row => row.card_key === card_key)
    if (existing?.updated_at > updatedAt) return
    const bodyHash = createHash('sha256').update(body).digest('hex')
    if (existing?.maturity === 'frozen' &&
      (existing.body !== body || existing.body_sha256 !== bodyHash ||
        (card.body_sha256 != null && existing.body_sha256 !== card.body_sha256))) {
      counts.frozenConflicts++
      return
    }
    if (matches.some(row => row.card_key !== card_key)) {
      counts.idConflicts++
      return
    }
    const vector = Buffer.isBuffer(embedding) ? decodeVector(embedding) : embedding
    const blob = vector?.every?.(Number.isFinite) && encodeVector(vector)
    const embedDim = card.embed_dim ?? vector?.length ?? null
    if (embedding != null && (!blob || vector.length !== embedDim)) throw new TypeError('Invalid card embedding')
    const tagJson = typeof tags === 'string' ? tags : JSON.stringify(tags)
    if (!Array.isArray(JSON.parse(tagJson))) throw new TypeError('Card tags must be an array')
    const row = writeCard.get({
      id, card_key, title, body, tags: tagJson, species, maturity: card.maturity ?? 'draft',
      updated_at: updatedAt, deleted_at: card.deleted_at ?? null, superseded_by: card.superseded_by ?? null,
      embedding: blob || null, embed_model: card.embed_model ?? null, embed_dim: embedDim,
      body_sha256: bodyHash,
    })
    if (existing && existing.id !== id) moveRecallKeys.run(id, existing.id)
    deleteFts.run(row.rowid)
    if (row.deleted_at == null && row.superseded_by == null) {
      writeFts.run(row.rowid, ...[title, body, tagJson, card_key].map(field => lexicalTokens(field).join(' ')))
    }
    counts.upserted++
  }

  const newCounts = () => ({
    ok: true, upserted: 0, tombstoned: 0, edgesUpserted: 0, rejectedCron: 0, rejectedScope: 0,
    frozenConflicts: 0, idConflicts: 0,
  })
  const sync = db.transaction(({ cursor = null, upserts = [], tombstones = [], edges = [], embedMeta = null, nowMs = now() }) => {
    const counts = newCounts()
    for (const card of upserts) put(card, nowMs, counts)
    for (const tombstone of tombstones) {
      const rows = updateTombstone.all({
        id: tombstone.id ?? null, cardKey: tombstone.card_key ?? null, deletedAt: tombstone.deleted_at ?? null,
        supersededBy: tombstone.superseded_by ?? null, updatedAt: tombstone.updated_at ?? nowMs,
      })
      for (const row of rows) {
        if (row.deleted_at != null || row.superseded_by != null) deleteFts.run(row.rowid)
      }
      counts.tombstoned += rows.length
    }
    for (const edge of edges) {
      counts.edgesUpserted += writeEdge.run(edge.src_id, edge.dst_id, edge.relation, edge.weight ?? 1, edge.updated_at ?? nowMs).changes
    }
    writeSyncMeta.run({
      cursor, nowMs, hasMeta: Number(embedMeta != null),
      host: embedMeta?.embed_base_host ?? embedMeta?.baseHost ?? null,
      model: embedMeta?.embed_model ?? embedMeta?.model ?? null,
      dim: embedMeta?.embed_dim ?? embedMeta?.dim ?? null,
    })
    return { ...counts, lastCursor: cursor, lastSyncAt: nowMs }
  })

  const upsert = db.transaction(card => {
    const counts = newCounts()
    put(card, now(), counts)
    return counts
  })

  const record = db.transaction(({ cardId, queryKey, nowMs = now() }) => {
    if (typeof queryKey !== 'string' || queryKey.length > 8000 || !normalize(queryKey)) {
      return { ok: false, error: 'invalid_query_key' }
    }
    if (!isActive.get(cardId ?? null)) return { ok: false, error: 'card_not_found' }
    const hitCount = writeKey.get(cardId, queryKey, normalize(queryKey), nowMs, nowMs)
    return { ok: true, cardId, queryKey, hitCount }
  })

  function recallTeam({ query, queryEmbedding = null, limit = 8, includeResearch = false,
    maxStaleMs = 15 * 60_000, nowMs = now(), embeddingModel = null } = {}) {
    const start = performance.now()
    const text = normalize(String(query ?? '').slice(0, 8000))
    const tokens = [...new Set(lexicalTokens(text))].slice(0, 128)
    const useful = new Set(tokens.filter(token => [...token].length > 1))
    const match = [...(useful.size ? useful : tokens)].map(token => `"${token}"`).join(' OR ')
    const size = Number.isFinite(limit) ? Math.max(0, Math.min(100, Math.trunc(limit))) : 8
    const research = Number(includeResearch === true)
    const candidates = new Map()
    const add = (card, score, cosine = null) => {
      const hit = candidates.get(card.id) || { ...card, score: 0 }
      hit.score += score
      if (cosine != null) hit.cosine = cosine
      candidates.set(card.id, hit)
    }
    if (match && size) {
      const rows = lexical.all(match, research, size * 4)
      const best = Math.abs(rows[0]?.rank || 1)
      for (const row of rows) add(row, Math.abs(row.rank) / best)
      const keyBoosts = new Map()
      const queryBigrams = characterBigrams(text)
      for (const { card_id, normalized_key } of keyRows.iterate(research)) {
        const score = recallKeyScore(text, normalized_key, queryBigrams)
        if (score) keyBoosts.set(card_id, Math.max(score, keyBoosts.get(card_id) || 0))
      }
      for (const [id, score] of keyBoosts) {
        const card = candidates.get(id) || byId.get(id, research)
        if (card) add(card, 3 + score)
      }
    }
    if (queryEmbedding?.length && size) {
      for (const card of vectorRows.iterate(research, queryEmbedding.length, embeddingModel, embeddingModel)) {
        const vector = decodeVector(card.embedding)
        if (vector?.length !== queryEmbedding.length) continue
        const cosine = cosineSimilarity(queryEmbedding, vector)
        if (cosine > 0) add(card, cosine, cosine)
      }
    }
    const hits = [...candidates.values()]
      .sort((a, b) => b.score - a.score || b.updated_at - a.updated_at || a.id.localeCompare(b.id))
      .slice(0, size).map(({ embedding, rank, tags, ...hit }) => {
        const vector = decodeVector(embedding)
        return { ...hit, tags: JSON.parse(tags), namespace: 'team', source: 'kos-local',
          ...(vector ? { _vector: Float32Array.from(vector) } : {}) }
      })
    const lastSyncAt = getSyncMeta.get()?.last_sync_at ?? null
    return { ok: true, namespace: 'team', hits, lastSyncAt,
      staleBlindNotice: lastSyncAt == null || nowMs - lastSyncAt > maxStaleMs,
      totalActive: countActive.get(research), tookMs: performance.now() - start }
  }

  return {
    syncDelta: (delta = {}) => sync.immediate(delta),
    upsertCard: card => upsert.immediate(card),
    recordRecallKey: key => record.immediate(key),
    recallTeam,
    metadata: () => ({ storedMeta: getSyncMeta.get(), sampleDim: sampleDim.get() ?? null }),
    stats: () => ({ ready: true, lastSyncAt: getSyncMeta.get()?.last_sync_at ?? null, activeCards: countActive.get(1) }),
    close: () => db.close(),
  }
}
