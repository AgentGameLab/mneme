#!/usr/bin/env node
import Database from 'better-sqlite3'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import {
  ensureConversationSchema, ensureSimpleExtension, ensureVecExtension, resolveDbPath,
} from '../index.mjs'

const batchSize = 500

function openDryRun(path) {
  const wal = statSync(path + '-wal', { throwIfNoEntry: false })
  if (wal?.size) throw new Error('dry-run requires an offline, checkpointed source DB (nonempty WAL present)')
  const image = readFileSync(path)
  if (image.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0') throw new Error('source is not a SQLite database')
  if (statSync(path + '-wal', { throwIfNoEntry: false })?.size) {
    throw new Error('source WAL changed during dry-run; stop writers before retrying')
  }
  // SQLite's in-memory deserialize cannot open WAL-mode databases. For a
  // checkpointed file the complete image is present, so switch read/write
  // version bytes to rollback-journal mode in the private Buffer only.
  image[18] = 1
  image[19] = 1
  const db = new Database(image)
  db.pragma('query_only = ON')
  return db
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name)
}

function integrity(db, label) {
  const result = db.pragma('integrity_check', { simple: true })
  if (result !== 'ok') throw new Error(`${label} integrity_check: ${result}`)
}

function conversationBatches(db, visit) {
  const select = db.prepare('SELECT rowid, * FROM conversations WHERE rowid >= ? ORDER BY rowid LIMIT ?').safeIntegers()
  let from = -9223372036854775808n
  for (;;) {
    const rows = select.all(from, batchSize)
    if (!rows.length) return
    visit(rows)
    const lastId = rows.at(-1).rowid
    if (rows.length < batchSize || lastId === 9223372036854775807n) return
    from = lastId + 1n
  }
}

function insertConversations(db) {
  const columns = ['rowid', ...db.pragma('table_info(conversations)').map(row => row.name)]
  const quoted = columns.map(column => `"${column.replaceAll('"', '""')}"`)
  const insert = db.prepare(`INSERT OR IGNORE INTO conversations (${quoted}) VALUES (${columns.map(() => '?')})`)
  return row => insert.run(...columns.map(column => row[column]))
}

function verifySearch(source, target) {
  const first = source.prepare('SELECT content FROM conversations ORDER BY rowid LIMIT 1').get().content
  const last = source.prepare('SELECT content FROM conversations ORDER BY rowid DESC LIMIT 1').get().content
  const query = db => db.prepare('SELECT rowid FROM conversations_fts WHERE conversations_fts MATCH ? ORDER BY rowid').pluck().safeIntegers()
  const sourceSearch = query(source)
  const targetSearch = query(target)
  const terms = [first, last].map(content => content.match(/[\p{L}\p{N}_]+/u)?.[0] || 'mnemeftscheck')
  if (terms[0] === terms[1]) terms[1] += ' mnemeftscheck'
  for (const term of terms) {
    const match = `"${term.replaceAll('"', '""')}"`
    if (!isDeepStrictEqual(sourceSearch.all(match), targetSearch.all(match))) {
      throw new Error('source and target FTS sample results differ')
    }
  }
  return terms.length
}

function split(source, target, publish) {
  const total = source.prepare('SELECT COUNT(*) FROM conversations').pluck().get()
  if (!total && hasTable(source, 'conversation_split_complete')) {
    integrity(target, 'cold DB')
    return { rows: target.prepare('SELECT COUNT(*) FROM conversations').pluck().get(), alreadySplit: true }
  }
  const sourceColumns = source.pragma('table_info(conversations)').map(row => row.name)
  const destColumns = target.pragma('table_info(conversations)').map(row => row.name)
  if (!isDeepStrictEqual(sourceColumns.sort(), destColumns.sort())) {
    throw new Error('source and target conversation columns differ')
  }
  const insert = insertConversations(target)
  const find = target.prepare('SELECT rowid, * FROM conversations WHERE rowid = ?').safeIntegers()
  const ftsSamples = target.transaction(() => {
    conversationBatches(source, rows => {
      for (const row of rows) {
        insert(row)
        if (!isDeepStrictEqual(row, find.get(row.rowid))) {
          throw new Error(`conversation content mismatch at rowid ${row.rowid}`)
        }
      }
    })
    if (target.prepare('SELECT COUNT(*) FROM conversations').pluck().get() !== total) {
      throw new Error('source and target conversation row counts differ')
    }
    target.exec(`
      INSERT INTO conversations_fts(conversations_fts) VALUES('rebuild');
      INSERT INTO conversations_fts(conversations_fts, rank) VALUES('integrity-check', 1);
    `)
    integrity(target, 'cold DB')
    return total ? verifySearch(source, target) : 0
  }).immediate()
  // Commit and verify the destination before doing anything destructive to the source.
  // A retry after interruption compares every duplicate row before clearing the source.
  publish()
  source.exec(`
    DROP TRIGGER IF EXISTS trg_conv_fts_insert;
    DROP TRIGGER IF EXISTS trg_conv_fts_update;
    DROP TRIGGER IF EXISTS trg_conv_fts_delete;
    DROP TABLE IF EXISTS conversations_fts;
    DELETE FROM conversations;
    CREATE TABLE IF NOT EXISTS conversation_split_complete (completed_at INTEGER NOT NULL);
    INSERT INTO conversation_split_complete VALUES (unixepoch() * 1000);
  `)
  integrity(source, 'main DB after cleanup')
  return { rows: total, ftsSamples, alreadySplit: false }
}

function run() {
  const { values } = parseArgs({ options: {
    source: { type: 'string' }, 'target-dir': { type: 'string' },
    'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, vacuum: { type: 'boolean' },
  } })
  if (values.apply && values['dry-run']) throw new Error('choose --dry-run or --apply')
  if (values.vacuum && !values.apply) throw new Error('--vacuum requires --apply')
  const sourcePath = realpathSync(values.source || resolveDbPath())
  const targetDir = resolve(values['target-dir'] || dirname(sourcePath))
  const targetPath = resolve(targetDir, 'conversations.db')
  const sourceFile = statSync(sourcePath, { bigint: true })
  if (existsSync(targetPath)) {
    const targetFile = statSync(targetPath, { bigint: true })
    if (sourceFile.dev === targetFile.dev && sourceFile.ino === targetFile.ino) {
      throw new Error('source and target must be different files')
    }
  }
  const source = values.apply ? new Database(sourcePath, { fileMustExist: true }) : openDryRun(sourcePath)
  let target
  let staging
  let stagedPath
  try {
    ensureSimpleExtension(source)
    if (hasTable(source, 'memories_vec')) ensureVecExtension(source)
    integrity(source, 'source DB')
    if (!hasTable(source, 'conversations')) throw new Error('source has no conversations table')
    const count = source.prepare('SELECT COUNT(*) FROM conversations').pluck().get()
    if (!values.apply) {
      return { dryRun: true, rows: count, source: sourcePath, target: targetPath, sourceIntegrity: 'ok' }
    }
    // Run offline. The immediate transaction forbids source writers during the copy.
    if (hasTable(source, 'conversation_split_complete') && !existsSync(targetPath)) {
      throw new Error('source was already split and the cold DB is missing')
    }
    mkdirSync(targetDir, { recursive: true })
    if (!existsSync(targetPath)) {
      staging = mkdtempSync(resolve(targetDir, '.mneme-conversations-'))
      stagedPath = resolve(staging, 'conversations.db')
    }
    target = new Database(stagedPath || targetPath)
    target.pragma('journal_mode = WAL')
    ensureConversationSchema(target)
    const originalFts = source.prepare(`
      SELECT sql FROM sqlite_schema WHERE name = 'conversations_fts'
        OR name IN ('trg_conv_fts_insert', 'trg_conv_fts_update', 'trg_conv_fts_delete')
      ORDER BY type = 'trigger'
    `).pluck().all()
    const publish = () => {
      if (!stagedPath) return
      const checkpoint = target.pragma('wal_checkpoint(TRUNCATE)')[0]
      if (checkpoint.busy) throw new Error('could not checkpoint cold DB before publication')
      target.close()
      // A same-directory hard link publishes the verified file atomically and
      // refuses to overwrite a target created by another process.
      linkSync(stagedPath, targetPath)
      target = new Database(targetPath, { fileMustExist: true })
    }
    const result = source.transaction(() => split(source, target, publish)).immediate()
    if (values.vacuum) {
      try {
        source.exec('VACUUM')
      } catch (error) {
        if (!result.alreadySplit) {
          source.transaction(() => {
            const insert = insertConversations(source)
            conversationBatches(target, rows => { for (const row of rows) insert(row) })
            for (const ddl of originalFts) source.exec(ddl)
            if (originalFts.length) source.exec("INSERT INTO conversations_fts(conversations_fts) VALUES('rebuild')")
            source.exec('DROP TABLE conversation_split_complete')
          }).immediate()
        }
        throw error
      }
    }
    source.pragma('wal_checkpoint(TRUNCATE)')
    target.pragma('wal_checkpoint(TRUNCATE)')
    return { ...result, sourceIntegrity: 'ok', targetIntegrity: 'ok', beforeBytes: Number(sourceFile.size),
      afterBytes: statSync(sourcePath).size, coldBytes: statSync(targetPath).size,
      source: sourcePath, target: targetPath }
  } finally {
    target?.close()
    source.close()
    if (staging) {
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(stagedPath + suffix)) unlinkSync(stagedPath + suffix)
      }
      rmdirSync(staging)
    }
  }
}

try {
  console.log(JSON.stringify(run()))
} catch (error) {
  console.error(`conversation split failed: ${error.message}`)
  process.exitCode = 1
}
