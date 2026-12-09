import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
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

function run(...flags) {
  const args = [splitScript, '--source', main, '--target-dir', root, ...flags]
  return spawnSync(process.execPath, args, { encoding: 'utf8', env: process.env, timeout: 30000 })
}

const count = (path, table) => {
  const db = new Database(path, { readonly: true })
  try {
    ensureSimpleExtension(db)
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
    return db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()
  } finally { db.close() }
}
const digest = () => createHash('sha256').update(readFileSync(main)).digest('hex')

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

  const applied = run('--apply', '--vacuum')
  assert.equal(applied.status, 0, applied.stderr)
  const report = JSON.parse(applied.stdout)
  assert.equal(report.ftsSamples, 2)
  assert.equal(count(main, 'conversations'), 0)
  assert.equal(count(main, 'memories'), 1)
  assert.equal(count(cold, 'conversations'), rows)
  assert.ok(statSync(main).size < before / 2)
  console.log(`split --apply --vacuum: ${before} -> ${statSync(main).size} bytes main, ${statSync(cold).size} bytes cold, ${rows}/${rows} rows, 2 FTS samples and both integrity checks passed`)
  const repeated = run('--apply')
  assert.equal(repeated.status, 0, repeated.stderr)
  assert.equal(JSON.parse(repeated.stdout).alreadySplit, true)

  initMemory()
  assert.deepEqual(searchConversations('observatory', { chatId: 'dialogue', contextWindow: 1 }), english)
  assert.deepEqual(searchConversations('光谱分析', { chatId: 'dialogue', contextWindow: 1 }), chinese)
  assert.deepEqual(getRecentConversations('dialogue', 3), recent)
  assert.equal(getMemoryStats().conversationsDbSeparate, true)
  assert.equal(getMemoryStats().conversations, rows)
  assert.equal(recordConversation({
    platform: 'test', chatId: 'dialogue', messageId: 'post-split', fromId: 'user', content: 'New post-split turn',
  }), String(rows + 1))
  assert.equal(count(main, 'conversations'), 0)
  console.log('post-split: English, Chinese, recent results and new writes verified')
} finally {
  closeMemory()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
