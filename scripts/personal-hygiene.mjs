#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdtempSync, realpathSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { resolveDbPath } from '../index.mjs'
import { loadMnemeEnv } from '../mneme-env.mjs'
import { applyMetaGate } from '../meta-gate.mjs'
import { detectContradictions, readFederatedMarkdown } from '../lib/personal-federation.mjs'

const ACTIVE = 'deleted_at IS NULL AND superseded_by IS NULL'
const UNPROTECTED_META = "memory_level = 'meta_knowledge' AND COALESCE(is_anchor, 0) = 0 AND COALESCE(is_pinned, 0) = 0"
const PATH_KINDS = ['dir', 'file', 'glob_root', 'executable']
const SNAPSHOT_SUFFIXES = ['', '-wal', '-shm', '-journal']

function fileStamp(path) {
  try {
    const file = statSync(path, { bigint: true })
    return `${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function readInspectionDb(source, inspect) {
  // SQLite may create or update WAL/SHM even on a read-only connection. Open a
  // private copy with the committed WAL frames, and reject copies made during
  // a concurrent checkpoint/write. The original DB and sidecars are only read.
  const directory = mkdtempSync(join(tmpdir(), 'mneme-hygiene-snapshot-'))
  const snapshot = join(directory, 'inspection.db')
  const copiedSuffixes = ['', '-wal', '-journal']
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const stamps = copiedSuffixes.map(suffix => fileStamp(source + suffix))
      if (!stamps[0]) continue
      try {
        for (const [i, suffix] of copiedSuffixes.entries()) {
          if (stamps[i]) copyFileSync(source + suffix, snapshot + suffix, constants.COPYFILE_FICLONE)
          else if (existsSync(snapshot + suffix)) unlinkSync(snapshot + suffix)
        }
      } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      if (!copiedSuffixes.every((suffix, i) => stamps[i] === fileStamp(source + suffix))) continue
      const db = new Database(snapshot, { readonly: true, fileMustExist: true, timeout: 0 })
      try { return db.transaction(() => inspect(db))() } finally { db.close() }
    }
    throw new Error('Database changed during the read-only snapshot. Retry when writes settle.')
  } finally {
    for (const suffix of SNAPSHOT_SUFFIXES) {
      if (existsSync(snapshot + suffix)) unlinkSync(snapshot + suffix)
    }
    rmdirSync(directory)
  }
}

function bigrams(text) {
  const chars = [...text.slice(0, 2_000)]
  const counts = new Map()
  for (let i = 1; i < chars.length; i++) {
    const key = chars[i - 1] + chars[i]
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return { counts, size: chars.length - 1 }
}

function dice(left, right) {
  const total = left.size + right.size
  if (2 * Math.min(left.size, right.size) < total * 0.85) return 0
  let shared = 0
  for (const [gram, count] of left.counts) shared += Math.min(count, right.counts.get(gram) || 0)
  return 2 * shared / total
}

function findNearDuplicates(rows) {
  const exact = new Map()
  const frequencies = new Map()
  const candidates = []
  const pairs = []
  for (const row of rows) {
    const text = (row.content || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    if (!text) continue
    const hash = createHash('sha256').update(text).digest('hex')
    if (exact.has(hash)) {
      pairs.push({ ids: [exact.get(hash), row.rowid], similarity: 1, reason: 'normalized_exact' })
      continue
    }
    exact.set(hash, row.rowid)
    const grams = bigrams(text)
    if (grams.size < 2) continue
    candidates.push({ rowid: row.rowid, ...grams })
    for (const term of grams.counts.keys()) frequencies.set(term, (frequencies.get(term) || 0) + 1)
  }

  const buckets = new Map()
  for (const current of candidates) {
    // Use only shared terms with small posting lists. Keep the rarest four so
    // even a corpus with templated text has a fixed comparison budget per row.
    const keys = [...current.counts.keys()].filter(key => frequencies.get(key) > 1 && frequencies.get(key) <= 16)
      .sort((a, b) => frequencies.get(a) - frequencies.get(b)).slice(0, 4)
    const peers = new Set(keys.flatMap(key => buckets.get(key) || []))
    let best = null
    let similarity = 0
    for (const previous of peers) {
      const score = dice(current, previous)
      if (score >= 0.85 && score > similarity) {
        best = previous
        similarity = score
      }
    }
    if (best) pairs.push({ ids: [best.rowid, current.rowid], similarity, reason: 'near_duplicate' })
    for (const key of keys) {
      if (!buckets.has(key)) buckets.set(key, [])
      buckets.get(key).push(current)
    }
  }
  return pairs
}

export function runPersonalHygiene({
  dbPath, dryRun = true, staleMetaDays = 30, curationThreshold = 5,
  nowMs = Date.now(), pathExistsFn = existsSync,
  claudeMemoryDirs, claudeProjectsRoot, codexMemoryDirs, env = process.env, home,
} = {}) {
  const start = performance.now()
  const apply = dryRun === false
  env = { ...env }
  loadMnemeEnv(env)
  const configuredDbPath = [dbPath, env.TOKENMEM_DB_PATH, env.MNEME_DB_PATH].find(path => path?.trim())
  if (apply && !configuredDbPath) {
    throw new Error('--apply requires --db <path> or TOKENMEM_DB_PATH / MNEME_DB_PATH.')
  }
  if (!Number.isFinite(staleMetaDays) || staleMetaDays < 0 || !Number.isSafeInteger(curationThreshold) || curationThreshold < 1) {
    throw new Error('Expected non-negative stale-meta-days and a positive integer curation-threshold.')
  }
  const realDbPath = realpathSync(configuredDbPath || resolveDbPath(env))
  const { memories, locations } = readInspectionDb(realDbPath, db => ({
    memories: db.prepare(`SELECT rowid, id, content, summary, memory_level, created_at, updated_at,
        access_count, is_anchor, is_pinned FROM memories WHERE ${ACTIVE} ORDER BY rowid`).all(),
    locations: db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'locations'").get()
      ? db.prepare('SELECT name, path, kind FROM locations ORDER BY name').all() : [],
  }))

  const cutoff = nowMs - staleMetaDays * 86_400_000
  const demotions = []
  let metaKnowledgeTotal = 0
  for (const row of memories) {
    if (row.memory_level !== 'meta_knowledge') continue
    metaKnowledgeTotal++
    if (row.is_anchor || row.is_pinned) continue
    const concrete = applyMetaGate(row.content || '', 'meta_knowledge').downgraded
    const stale = (row.access_count ?? 0) === 0 && row.created_at < cutoff
    if (concrete || stale) demotions.push({ row, reason: concrete ? 'concrete_binding' : 'stale_unaccessed' })
  }

  const brokenLocations = locations.filter(row => PATH_KINDS.includes(row.kind) && !pathExistsFn(row.path))
  const duplicateStart = performance.now()
  const nearDuplicates = findNearDuplicates(memories)
  const nearDuplicateMs = performance.now() - duplicateStart
  const { entries } = readFederatedMarkdown({ claudeMemoryDirs, claudeProjectsRoot, codexMemoryDirs, env, home })
  const contradictions = detectContradictions(entries.map(row => ({ ...row })).concat(memories.map(row => ({
    source: 'mneme', id: row.rowid, content: row.content, summary: row.summary, modified_at: row.updated_at,
  }))))

  let demotedCount = 0
  if (apply && demotions.length) {
    const db = new Database(realDbPath, { fileMustExist: true, timeout: 5000 })
    try {
      const update = db.prepare(`UPDATE memories SET memory_level = 'semi_abstract', updated_at = @nowMs
        WHERE rowid = @rowid AND id = @id AND ${ACTIVE} AND ${UNPROTECTED_META}
          AND content IS @content AND updated_at IS @updated_at AND created_at IS @created_at AND access_count IS @access_count`)
      demotedCount = db.transaction(() => {
        let count = 0
        for (const { row } of demotions) count += update.run({ ...row, nowMs }).changes
        return count
      }).immediate()
    } finally { db.close() }
  }

  const curationQueueSize = nearDuplicates.length + contradictions.length
  const curationReasons = []
  if (curationQueueSize >= curationThreshold) curationReasons.push('curation_threshold_reached')
  if (brokenLocations.length) curationReasons.push('broken_locations')
  return {
    ok: true, dbPath: realDbPath, dryRun: !apply, tookMs: performance.now() - start, llmCalls: 0,
    scannedMemories: memories.length, metaKnowledgeTotal,
    metaDemotionCandidates: demotions.map(({ row, reason }) => ({ rowid: row.rowid, reason })),
    demotedCount, brokenLocations, nearDuplicates, nearDuplicateMs, contradictions,
    curationQueueSize, curationThreshold, needsLlmCuration: curationReasons.length > 0, curationReasons,
  }
}

export function runHygieneCli(args) {
  const { values } = parseArgs({ args, options: {
    'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, db: { type: 'string' },
    format: { type: 'string', default: 'text' }, 'stale-meta-days': { type: 'string', default: '30' },
    'curation-threshold': { type: 'string', default: '5' },
  } })
  if (values.apply && values['dry-run']) throw new Error('Choose one of --dry-run and --apply.')
  if (!['json', 'text'].includes(values.format)) throw new Error('--format must be json or text.')
  const report = runPersonalHygiene({
    dbPath: values.db, dryRun: !values.apply,
    staleMetaDays: Number(values['stale-meta-days']), curationThreshold: Number(values['curation-threshold']),
  })
  if (values.format === 'json') {
    process.stdout.write(JSON.stringify(report) + '\n')
  } else {
    const mode = report.dryRun ? 'dry run' : 'apply'
    process.stdout.write([
      `Personal hygiene (${mode}) scanned ${report.scannedMemories} memories in ${report.tookMs.toFixed(1)} ms with 0 LLM calls.`,
      `dbPath: ${report.dbPath}`,
      `${report.metaDemotionCandidates.length} demotion candidates, ${report.demotedCount} demoted.`,
      `${report.brokenLocations.length} broken locations, ${report.nearDuplicates.length} duplicate pairs, ${report.contradictions.length} contradictions.`,
      `Curation needed: ${report.needsLlmCuration ? report.curationReasons.join(', ') : 'no'}`,
    ].join('\n') + '\n')
  }
  return report
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { runHygieneCli(process.argv.slice(2)) } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`)
    process.exitCode = 1
  }
}
