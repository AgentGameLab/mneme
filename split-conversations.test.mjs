import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import {
  closeMemory, ensureSimpleExtension, getMemoryStats, getRecentConversations,
  initMemory, recordConversation, searchConversations, storeMemory,
} from './index.mjs'

const root = mkdtempSync(join(tmpdir(), 'mneme-w08-split-'))
const main = join(root, 'main.db')
const cold = join(root, 'conversations.db')
const splitScript = fileURLToPath(new URL('./scripts/split-conversations-db.mjs', import.meta.url))
process.env.TOKENMEM_DB_PATH = main
process.env.TOKENMEM_CONV_DB_PATH = ''
process.env.EMBEDDING_API_KEY = ''

function runSplit(source, ...flags) {
  const args = [splitScript, '--source', source, '--target-dir', root, ...flags]
  return spawnSync(process.execPath, args, { encoding: 'utf8', env: process.env, timeout: 30000 })
}
const run = (...flags) => runSplit(main, ...flags)

const count = (path, table) => {
  const db = new Database(path, { readonly: true })
  try {
    ensureSimpleExtension(db)
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
    return db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()
  } finally { db.close() }
}
const digest = () => createHash('sha256').update(readFileSync(main)).digest('hex')
const hasConversations = path => {
  const db = new Database(path, { readonly: true })
  try { return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'conversations' AND type = 'table'").get() }
  finally { db.close() }
}

try {
  initMemory()
  storeMemory({ content: 'A permanent fixture for the main database', importance: 8 })
  const rows = 520
  for (let i = 0; i < rows; i++) {
    assert.ok(recordConversation({
      platform: 'test', chatId: 'dialogue', messageId: `turn-${i}`, fromId: 'user',
      content: i === 0 ? 'observatory calibration 天文台校准'
        : i === rows - 1 ? 'midnight 光谱分析' : `filler ${i} ${randomBytes(1024).toString('hex')}`,
    }))
  }
  const english = searchConversations('observatory', { chatId: 'dialogue', contextWindow: 1 })
  const chinese = searchConversations('光谱分析', { chatId: 'dialogue', contextWindow: 1 })
  const recent = getRecentConversations('dialogue', 3)
  assert.match(JSON.stringify(english), /observatory/)
  assert.match(JSON.stringify(chinese), /光谱分析/)
  assert.equal(getMemoryStats().conversationsDbSeparate, false)
  closeMemory()
  const before = statSync(main).size
  const hash = digest()
  const dry = run('--dry-run')
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(JSON.parse(dry.stdout).rows, rows)
  assert.equal(digest(), hash)
  assert.equal(existsSync(cold), false)
  assert.equal(existsSync(main + '-wal'), false)
  assert.equal(existsSync(main + '-shm'), false)
  console.log(`split --dry-run: ${rows} rows, SHA-256 unchanged, no DB sidecars`)

  // Deliberately collide with a rowid holding different data in the target.
  process.env.TOKENMEM_CONV_DB_PATH = cold
  assert.equal(recordConversation({
    platform: 'test', chatId: 'foreign', messageId: 'collision', fromId: 'user', content: 'foreign row',
  }), '1')
  closeMemory()
  process.env.TOKENMEM_CONV_DB_PATH = ''
  const invalid = run('--apply')
  assert.notEqual(invalid.status, 0)
  assert.match(invalid.stderr, /content mismatch/)
  assert.equal(digest(), hash)
  assert.equal(count(main, 'conversations'), rows)
  assert.equal(count(cold, 'conversations'), 1)
  for (const suffix of ['', '-wal', '-shm']) rmSync(cold + suffix, { force: true })
  console.log(`split conflicting target: exit=${invalid.status}, source rows preserved=${rows}`)

  const retrySource = join(root, 'retry-source.db')
  copyFileSync(main, retrySource)
  // Keep the in-process main connection cached while the migration runs in another process.
  assert.equal(getMemoryStats().conversationsDbSeparate, false)
  const applied = run('--apply', '--vacuum')
  assert.equal(applied.status, 0, applied.stderr)
  const report = JSON.parse(applied.stdout)
  assert.equal(report.ftsSamples, 2)
  assert.equal(count(main, 'memories'), 1)
  assert.equal(count(cold, 'conversations'), rows)
  assert.ok(statSync(main).size < before / 2)
  console.log(`split --apply --vacuum: ${before} -> ${statSync(main).size} bytes main, ${statSync(cold).size} bytes cold, ${rows}/${rows} rows, 2 FTS samples and both integrity checks passed`)
  const repeated = run('--apply')
  assert.equal(repeated.status, 0, repeated.stderr)
  assert.equal(JSON.parse(repeated.stdout).alreadySplit, true)

  const postSplit = {
    platform: 'test', chatId: 'other-chat', messageId: 'post-split', fromId: 'user', content: 'New observatory turn',
  }
  assert.equal(recordConversation(postSplit), String(rows + 1))
  assert.equal(hasConversations(main), false)
  assert.equal(count(cold, 'conversations'), rows + 1)
  // BM25 scores can change when the corpus grows, even for hits in the original chat.
  const messages = results => results.map(result => result.messages)
  assert.deepEqual(messages(searchConversations('observatory', { chatId: 'dialogue', contextWindow: 1 })), messages(english))
  assert.deepEqual(messages(searchConversations('光谱分析', { chatId: 'dialogue', contextWindow: 1 })), messages(chinese))
  assert.deepEqual(getRecentConversations('dialogue', 3), recent)
  assert.equal(getMemoryStats().conversationsDbSeparate, true)
  assert.equal(getMemoryStats().conversations, rows + 1)
  console.log('B3: cached main connection switched to the cold DB and preserved existing search results')
  closeMemory()
  process.env.TOKENMEM_DB_PATH = retrySource
  process.env.TOKENMEM_CONV_DB_PATH = retrySource
  assert.equal(getMemoryStats().conversationsDbSeparate, false)
  process.env.TOKENMEM_CONV_DB_PATH = ''
  const retried = runSplit(retrySource, '--apply')
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(JSON.parse(retried.stdout).rows, rows)
  assert.equal(count(cold, 'conversations'), rows + 1)
  const heldCold = join(root, 'held-cold.db')
  renameSync(cold, heldCold)
  try {
    assert.throws(() => recordConversation({ ...postSplit, messageId: 'missing-cold' }), /cold conversation DB is missing;/)
    assert.equal(existsSync(cold), false)
    assert.equal(hasConversations(retrySource), false)
  } finally {
    renameSync(heldCold, cold)
  }
  assert.match(JSON.stringify(getRecentConversations(postSplit.chatId, 1)), /New observatory turn/)
  console.log('B3 retry: source rows verified and the extra matching cold row preserved')
  console.log('B3 missing cold DB: cached main connection rejected the write and recreated neither DB nor table')
} finally {
  closeMemory()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
