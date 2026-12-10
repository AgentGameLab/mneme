import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { runPersonalHygiene } from './scripts/personal-hygiene.mjs'

const here = specifier => fileURLToPath(new URL(specifier, import.meta.url))
const nowMs = Date.UTC(2026, 0, 1)
const stale = nowMs - 31 * 86_400_000

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mneme-personal-hygiene-'))
  const dbPath = join(dir, 'main.db')
  const db = new Database(dbPath)
  t.after(() => {
    if (db.open) db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  db.exec(readFileSync(here('./schema.sql'), 'utf8'))
  for (const migration of ['008-add-anchor-pinned', '009-add-locations']) {
    db.exec(readFileSync(here(`./migrations/${migration}.sql`), 'utf8'))
  }
  const insert = db.prepare(`INSERT INTO memories(content, memory_level, created_at, access_count, is_anchor, is_pinned, deleted_at, superseded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const seed = (content, { level = 'semi_abstract', created = nowMs, access = 0, anchor = 0, pinned = 0, deleted = null, superseded = null } = {}) =>
    Number(insert.run(content, level, created, access, anchor, pinned, deleted, superseded).lastInsertRowid)
  return { db, dir, seed, options: { dbPath, nowMs, claudeMemoryDirs: [], codexMemoryDirs: [], env: {} } }
}

const snapshot = path => [readFileSync(path), statSync(path).mtimeMs]

test('2,000 rows: deterministic dry run, protected rows, curation and idempotent apply', t => {
  const { db, dir, seed, options } = fixture(t)
  const meta = { level: 'meta_knowledge' }
  const eligible = seed('Review outcomes across contexts before changing the workflow', { ...meta, created: stale })
  const concrete = seed('Read the artifact at /tmp/fixture/artifact.bin', { ...meta, access: 7 })
  const anchor = seed('Preserve this anchor from 2025-07-18', { ...meta, anchor: 1, created: stale })
  const pinned = seed('Preserve this pinned row from 2025-08-21', { ...meta, pinned: 1, created: stale })
  const recent = seed('Confirm visibility before staging publication', meta)
  const accessed = seed('Use independent acceptance criteria across projects', { ...meta, created: stale, access: 3 })
  const tombstone = seed('Retired meta from 2025-02-15', { ...meta, deleted: nowMs })
  const superseded = seed('Replaced meta from 2025-02-15', { ...meta, superseded: 'replacement' })
  const left = seed('量化测试优先观察玩家完成目标所需时间和操作次数')
  const right = seed('量化测试优先观察玩家完成目标所需时间和操作步数')
  const exact = seed('量化测试优先观察玩家完成目标所需时间和操作次数。')
  seed('Cedarbridge is active with a checkpoint.')
  const existing = join(dir, 'registered.txt')
  writeFileSync(existing, 'present', 'utf8')
  const missing = join(dir, 'missing')
  const putLocation = db.prepare('INSERT INTO locations(name, path, kind) VALUES (?, ?, ?)')
  putLocation.run('good', existing, 'file')
  putLocation.run('broken', missing, 'dir')
  putLocation.run('web', 'https://example.invalid', 'url')
  putLocation.run('opaque', 'some other type of location', 'other')

  const claude = join(dir, 'claude')
  const codex = join(dir, 'codex')
  mkdirSync(claude)
  mkdirSync(codex)
  options.claudeMemoryDirs = [claude]
  options.codexMemoryDirs = [codex]
  const claudeFile = join(claude, 'status.md')
  const codexFile = join(codex, 'memory_summary.md')
  writeFileSync(claudeFile, '织间项目在跑。', 'utf8')
  writeFileSync(codexFile, '## 织间\n织间已经暂停。\n## Cedarbridge\nCedarbridge is halted.', 'utf8')
  db.pragma('journal_mode = WAL')
  db.pragma('wal_autocheckpoint = 0')
  db.transaction(() => {
    for (let i = 0; i < 1_990; i++) seed(`Calibration sample ${i.toString(36)} differential reference level.`)
  })()
  const native = [claudeFile, codexFile].map(snapshot)
  const dbFiles = ['', '-wal', '-shm'].map(suffix => options.dbPath + suffix)
  const before = dbFiles.map(snapshot)
  const checkedPaths = []
  const dry = runPersonalHygiene({ ...options, pathExistsFn: path => { checkedPaths.push(path); return existsSync(path) } })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.dbPath, realpathSync(options.dbPath))
  assert.equal(dry.llmCalls, 0)
  assert.equal(dry.scannedMemories, 2_000)
  assert.equal(dry.metaKnowledgeTotal, 6)
  assert.equal(dry.demotedCount, 0)
  assert.deepEqual(dry.metaDemotionCandidates, [
    { rowid: eligible, reason: 'stale_unaccessed' }, { rowid: concrete, reason: 'concrete_binding' },
  ])
  assert.deepEqual(dry.brokenLocations, [{ name: 'broken', path: missing, kind: 'dir' }])
  assert.deepEqual(checkedPaths, [missing, existing])
  assert.ok(dry.nearDuplicates.some(pair => pair.ids.join() === [left, right].join() && pair.similarity >= 0.85 && pair.reason === 'near_duplicate'))
  assert.ok(dry.nearDuplicates.some(pair => pair.ids.join() === [left, exact].join() && pair.reason === 'normalized_exact'))
  assert.equal(dry.contradictions.length, 2)
  assert.equal(dry.needsLlmCuration, true)
  assert.equal(dry.curationQueueSize, dry.nearDuplicates.length + dry.contradictions.length)
  assert.ok(dry.tookMs < 3_000, `hygiene took ${dry.tookMs} ms`)
  assert.ok(dry.nearDuplicateMs < 300, `near-duplicate scan took ${dry.nearDuplicateMs} ms`)
  assert.deepEqual(dbFiles.map(snapshot), before)
  const stable = ({ tookMs, nearDuplicateMs, ...report }) => report
  assert.deepEqual(stable(runPersonalHygiene(options)), stable(dry))
  const threshold = runPersonalHygiene({ ...options, curationThreshold: 4, pathExistsFn: () => true })
  assert.deepEqual(threshold.curationReasons, ['curation_threshold_reached'])

  const applied = runPersonalHygiene({ ...options, dryRun: false })
  assert.equal(applied.demotedCount, 2)
  const level = db.prepare('SELECT memory_level FROM memories WHERE rowid = ?').pluck()
  for (const id of [anchor, pinned, recent, accessed, tombstone, superseded]) assert.equal(level.get(id), 'meta_knowledge')
  for (const id of [eligible, concrete]) assert.equal(level.get(id), 'semi_abstract')
  const second = runPersonalHygiene({ ...options, dryRun: false })
  assert.equal(second.demotedCount, 0)
  assert.deepEqual(second.metaDemotionCandidates, [])
  assert.deepEqual([claudeFile, codexFile].map(snapshot), native)
  t.diagnostic(`2,000 rows: dry run ${dry.tookMs.toFixed(2)} ms, duplicates ${dry.nearDuplicateMs.toFixed(2)} ms, apply ${applied.tookMs.toFixed(2)} ms, second apply ${second.tookMs.toFixed(2)} ms`)
})

test('both CLI entry points default to dry run even in TEMP, with no source WAL/SHM created', t => {
  const { db, dir, seed, options } = fixture(t)
  seed('An otherwise clean active memory')
  db.pragma('journal_mode = WAL')
  db.close()
  const before = snapshot(options.dbPath)
  const env = {
    ...process.env, HOME: dir, USERPROFILE: dir, TOKENMEM_DB_PATH: options.dbPath,
    MNEME_ENV_FILE: join(dir, 'absent.env'),
    MNEME_CLAUDE_MEMORY_DIRS: dir, MNEME_CODEX_MEMORY_DIRS: dir,
  }
  for (const [script, leading, flags] of [
    ['./index.mjs', ['--consolidate-fast'], ['--dry-run']],
    ['./scripts/personal-hygiene.mjs', [], ['--dry-run', '--db', options.dbPath]],
    ['./index.mjs', ['--consolidate-fast'], []],
    ['./scripts/personal-hygiene.mjs', [], []],
  ]) {
    const start = performance.now()
    const result = spawnSync(process.execPath, [here(script), ...leading, ...flags, '--format', 'json', '--stale-meta-days', '30', '--curation-threshold', '5'], {
      cwd: tmpdir(), env, encoding: 'utf8', timeout: 8_000,
    })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
    const report = JSON.parse(result.stdout)
    assert.equal(report.dryRun, true)
    assert.equal(report.dbPath, realpathSync(options.dbPath))
    assert.equal(report.scannedMemories, 1)
    assert.equal(report.llmCalls, 0)
    assert.equal(report.needsLlmCuration, false)
    assert.equal(report.curationQueueSize, 0)
    assert.deepEqual(snapshot(options.dbPath), before)
    assert.equal(existsSync(options.dbPath + '-wal'), false)
    assert.equal(existsSync(options.dbPath + '-shm'), false)
    t.diagnostic(`${script} ${flags.length ? 'explicit' : 'default'} dry run ${(performance.now() - start).toFixed(2)} ms wall time`)
  }
})

test('hygiene loads the configured env file, reports its DB and guards apply in both CLIs', t => {
  const { db, dir, seed, options } = fixture(t)
  seed('A fixture memory')
  db.close()
  const envFile = join(dir, 'hygiene.env')
  writeFileSync(envFile, `MNEME_DB_PATH=${options.dbPath}\n`, 'utf8')
  const env = {
    ...process.env, HOME: dir, USERPROFILE: dir, MNEME_ENV_FILE: envFile,
    MNEME_CLAUDE_MEMORY_DIRS: dir, MNEME_CODEX_MEMORY_DIRS: dir,
  }
  delete env.TOKENMEM_DB_PATH
  delete env.MNEME_DB_PATH
  const dbPath = realpathSync(options.dbPath)
  assert.equal(runPersonalHygiene({ env }).dbPath, dbPath)

  for (const [script, leading] of [['./index.mjs', ['--consolidate-fast']], ['./scripts/personal-hygiene.mjs', []]]) {
    const run = (flags, childEnv = env) => spawnSync(process.execPath, [here(script), ...leading, ...flags], {
      cwd: tmpdir(), env: childEnv, encoding: 'utf8', timeout: 8_000,
    })
    const dry = run(['--dry-run', '--format', 'json'])
    assert.equal(dry.status, 0, dry.stderr)
    assert.equal(JSON.parse(dry.stdout).dbPath, dbPath)
    const print = run(['--dry-run'])
    assert.equal(print.status, 0, print.stderr)
    assert.ok(print.stdout.includes(`dbPath: ${dbPath}`))

    const noDb = { ...env, MNEME_ENV_FILE: join(dir, 'absent.env') }
    const refused = run(['--apply'], noDb)
    assert.equal(refused.status, 1, refused.stderr)
    assert.match(refused.stderr, /--apply requires --db/)
    assert.equal(refused.stdout, '')

    for (const [flags, applyEnv] of [[[], env], [['--db', options.dbPath], noDb], [[], { ...noDb, TOKENMEM_DB_PATH: options.dbPath }]]) {
      const applied = run(['--apply', '--format', 'json', ...flags], applyEnv)
      assert.equal(applied.status, 0, applied.stderr)
      assert.equal(JSON.parse(applied.stdout).dbPath, dbPath)
    }
  }
})
