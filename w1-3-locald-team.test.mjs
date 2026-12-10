import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { ensureSimpleExtension } from './index.mjs'
import { encodeVector } from './vector-codec.mjs'
import { assertModelMetadataCompatibility, buildEmbedCacheKey, openEmbedCache, resolveSharedEmbeddingConfig } from './lib/embed-cache.mjs'
import { classifySpecies, isRejectedCronKey, openKosLocalStore } from './lib/kos-local-store.mjs'
import { federatedPersonalRecall } from './lib/personal-federation.mjs'
import { runUnifiedPromptRecall } from './lib/prompt-recall-engine.mjs'

const canary = 'orchidvaultonly'
const dim = 1024
const model = 'fixture-1024'
const serverPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const direction = (x, y = 0) => Array.from({ length: dim }, (_, i) => i === 0 ? x : i === 1 ? y : 0)
const card = (id, body, fields = {}) => ({ id, card_key: id, title: id, body, ...fields })

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'mneme-team-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

async function fixture(t, { missingModel = false, mismatch = false, embeddingBaseEnv = 'EMBEDDING_BASE_URL', primaryHost = 'owner' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mneme-team-http-'))
  const main = join(root, 'main.db')
  const kos = join(root, 'kos-local.db')
  const claude = join(root, 'claude')
  const codex = join(root, 'codex')
  mkdirSync(claude)
  mkdirSync(codex)
  writeFileSync(join(claude, 'fixture.md'), `---\nname: Claude fixture\n---\n${canary} private configuration`, 'utf8')
  writeFileSync(join(codex, 'fixture.md'), `# Codex fixture\n${canary} personal reference`, 'utf8')
  const calls = []
  const embedder = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push({ url: req.url, ...JSON.parse(body) })
    res.end(JSON.stringify({ data: [{ embedding: direction(1) }] }))
  })
  embedder.listen(0, '127.0.0.1')
  await once(embedder, 'listening')
  t.after(() => {
    embedder.closeAllConnections()
    return new Promise(resolve => embedder.close(resolve))
  })
  const baseUrl = `http://127.0.0.1:${embedder.address().port}/v1`
  if (mismatch) {
    const store = openKosLocalStore({ dbPath: kos })
    try {
      store.syncDelta({ embedMeta: { baseHost: new URL(baseUrl).host, model: 'different-1024', dim },
        upserts: [card('mismatch', 'lexicalmarker')] })
    } finally { store.close() }
  }
  const env = { ...process.env }
  for (const key of ['EMBEDDING_BASE_URL', 'EMBEDDING_API_URL', 'EMBEDDING_API_BASE_URL']) delete env[key]
  const child = spawn(process.execPath, [serverPath, '--transport=http', '--port=0'], {
    env: {
      ...env, MNEME_LOAD_ENV_FILE: '0', MNEME_BUNDLE_SHA: '',
      TOKENMEM_DB_PATH: main, TOKENMEM_CONV_DB_PATH: join(root, 'conv.db'),
      MNEME_EMBED_CACHE_PATH: join(root, 'embed-cache.db'), MNEME_KOS_LOCAL_DB_PATH: kos,
      MNEME_CLAUDE_MEMORY_DIRS: claude, MNEME_CODEX_MEMORY_DIRS: codex,
      MNEME_AUTH: 'enforce', MNEME_DEFAULT_HOST: 'owner', MNEME_PRIMARY_HOST: primaryHost,
      MNEME_HOST_TOKENS: `${primaryHost}=fixture-owner,member=fixture-member`,
      EMBEDDING_API_KEY: 'fixture-key', [embeddingBaseEnv]: baseUrl,
      EMBEDDING_MODEL: missingModel ? '' : model, EMBEDDING_DIMENSION: String(dim),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.connected) child.send({ type: 'shutdown' })
    else if (child.exitCode === null) child.kill()
    await closed
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  let logs = ''
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Startup timeout: ${logs}`)), 20_000)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => { clearTimeout(timer); reject(new Error(`Exited ${code}: ${logs}`)) })
    child.stderr.on('data', chunk => {
      logs += chunk
      const matched = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/)
      if (matched) { clearTimeout(timer); resolve(matched[1]) }
    })
  })
  async function request(route, body, { headers = {}, expected = 200 } = {}) {
    const start = performance.now()
    const response = await fetch(url + route, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture-owner', ...headers },
      body: body && JSON.stringify(body),
    })
    const result = await response.json()
    const ms = performance.now() - start
    assert.equal(response.status, expected, JSON.stringify(result))
    return { result, ms }
  }
  const inspect = (path, fn) => {
    const db = new Database(path)
    try { return fn(db) } finally { db.close() }
  }
  const seedPersonal = (content, summary, vector = direction(0, 1)) => inspect(main, db => {
    ensureSimpleExtension(db)
    const { lastInsertRowid } = db.prepare('INSERT INTO memories(content, summary, content_vector) VALUES (?, ?, ?)')
      .run(content, summary, encodeVector(vector))
    return lastInsertRowid
  })
  await request('/health')
  return { calls, request, seedPersonal, inspectKos: fn => inspect(kos, fn), logs: () => logs }
}

test('A — team and group requests never recall personal data', async t => {
  const { request, seedPersonal } = await fixture(t, { primaryHost: 'daemon-fixture' })
  seedPersonal(`${canary} restricted database memo`, 'DB fixture')
  await request('/kos/upsert', card('team-fixture', 'public team text'))
  const owner = (await request('/prompt-recall', { query: canary, namespace: 'personal', channelContext: 'local_session' })).result
  assert.deepEqual(new Set(owner.hits.map(hit => hit.source)), new Set(['mneme', 'claude_md', 'codex_md']))
  const daemonAll = (await request('/prompt-recall', { query: canary, namespace: 'all' })).result
  assert.equal(daemonAll.personalBlocked, true)
  assert.deepEqual(daemonAll.personalHits, [])
  assert.doesNotMatch(JSON.stringify(daemonAll), new RegExp(canary))
  const daemonPersonal = (await request('/prompt-recall', { query: canary, namespace: 'personal' }, { expected: 403 })).result
  assert.equal(daemonPersonal.error, 'personal_memory_forbidden')
  assert.equal(daemonPersonal.reason, 'daemon_host_requires_explicit_context')
  const daemonMcp = (await request('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' }, { expected: 403 })).result
  assert.equal(daemonMcp.reason, 'daemon_host_requires_explicit_context')
  assert.deepEqual(daemonMcp.hits, [])
  assert.doesNotMatch(JSON.stringify(daemonMcp), new RegExp(canary))
  const cases = [
    ['/kos/recall', { namespace: 'personal' }, {}, 200],
    ['/prompt-recall', { namespace: 'team' }, {}, 200],
    ['/prompt-recall', { namespace: 'all', channelContext: 'group_chat' }, {}, 200],
    ['/prompt-recall', { namespace: 'personal', channelContext: 'group_chat' }, {}, 403],
    ['/prompt-recall', { namespace: 'all', channelContext: 'local_session' }, { 'x-channel-context': 'group_chat' }, 200],
  ]
  const timings = []
  for (const [route, body, headers, expected] of cases) {
    const { result, ms } = await request(route, { query: canary, ...body }, { headers, expected })
    assert.equal(result.hits.length, 0)
    assert.doesNotMatch(JSON.stringify(result), new RegExp(canary))
    for (const field of ['personalHits', 'locations', 'contradictions']) assert.deepEqual(result[field] ?? [], [])
    timings.push(ms.toFixed(3))
  }
  await request('/prompt-recall', { query: canary }, { headers: { Authorization: 'Bearer invalid' }, expected: 401 })
  const member = await request('/prompt-recall', { query: canary, callerRole: 'owner' },
    { headers: { Authorization: 'Bearer fixture-member' } })
  assert.deepEqual(member.result.personalHits, [])
  const unread = () => assert.fail('personal federation was accessed')
  await runUnifiedPromptRecall({ query: canary, namespace: 'all', requireExplicitChannel: true, personalRecallFn: unread })
  for (const channelContext of ['group_chat', 'team_only', 'unknown_context']) {
    await runUnifiedPromptRecall({ query: canary, namespace: 'all', channelContext, personalRecallFn: unread })
  }
  t.diagnostic(`A: 0 personal hits in five controls, HTTP ms [${timings.join(', ')}]`)
})

test('B — ordered delta, tombstones, species hygiene, and staleness', async t => {
  const { request, inspectKos } = await fixture(t)
  const first = await request('/kos/sync-delta', { cursor: 'cursor-1', nowMs: Date.now() - 1000,
    upserts: [
      card('norm', 'deleteprobe 现场恢复'), card('research/scan', 'researchprobe'),
      card('cron-report-weekly', 'replaceprobe'), card('CRON-RUN-noise', 'runner'),
      card('cron-digest-noise', 'digest'), card('private', canary, { scope: 'personal' }),
    ],
    edges: [{ src_id: 'norm', dst_id: 'research/scan', relation: 'derived_from' }],
  })
  assert.deepEqual([first.result.upserted, first.result.rejectedCron, first.result.rejectedScope, first.result.edgesUpserted], [3, 2, 1, 1])
  assert.equal(first.result.lastCursor, 'cursor-1')
  assert.equal((await request('/kos/recall', { query: '现场恢复' })).result.hits[0].id, 'norm')
  assert.deepEqual((await request('/kos/recall', { query: 'researchprobe' })).result.hits, [])
  assert.equal((await request('/kos/recall', { query: 'researchprobe', includeResearch: true })).result.hits[0].species, 'research')
  assert.equal((await request('/kos/recall', { query: 'replaceprobe' })).result.hits[0].species, 'report')
  const delta = await request('/kos/sync-delta', { cursor: 'cursor-2', nowMs: first.result.lastSyncAt,
    tombstones: [{ id: 'norm', deleted_at: Date.now() }, { card_key: 'cron-report-weekly', superseded_by: 'replacement' }] })
  assert.equal(delta.result.tombstoned, 2)
  assert.equal(delta.result.lastCursor, 'cursor-2')
  const timings = []
  for (const route of ['/kos/recall', '/prompt-recall']) {
    const response = await request(route, { query: 'deleteprobe replaceprobe', namespace: 'team' })
    assert.deepEqual(response.result.hits, [])
    timings.push(response.ms.toFixed(3))
  }
  await request('/kos/sync-delta', { cursor: 'bad', upserts: [card('rollback', 'rollback'), { id: 'broken' }] }, { expected: 400 })
  assert.equal(inspectKos(db => db.prepare('SELECT last_cursor FROM sync_meta').pluck().get()), 'cursor-2')
  assert.equal(inspectKos(db => db.prepare("SELECT 1 FROM team_cards WHERE id='rollback'").get()), undefined)
  assert.equal((await request('/kos/upsert', card('cron-run-rejected', 'noise'))).result.rejectedCron, 1)
  assert.equal((await request('/kos/upsert', card('personal', canary, { scope: 'personal' }))).result.rejectedScope, 1)
  await request('/kos/upsert', card('new', 'readownwrite'))
  const current = (await request('/kos/recall', { query: 'readownwrite', maxStaleMs: 1 })).result
  assert.equal(current.hits[0].id, 'new')
  assert.equal(current.lastSyncAt, delta.result.lastSyncAt)
  assert.equal(current.staleBlindNotice, true)
  t.diagnostic(`B: 3 accepted, 2 cron rejected, 1 scope rejected, 2 tombstones, 0 hits on both routes in [${timings.join(', ')}] ms`)
})

test('B1 — a new revision replaces the card, its search terms and recall-key target', async t => {
  const { request, inspectKos } = await fixture(t)
  const revision = (id, body, updated_at) => card(id, body, { card_key: 'rule-alpha', updated_at })
  await request('/kos/upsert', revision('v1', 'old text', 1000))
  await request('/kos/recall-keys', { cardId: 'v1', queryKey: 'rememberalias' })
  const { result } = await request('/kos/sync-delta', { cursor: 'c2', upserts: [
    revision('v2', 'new text', 2000),
    revision('v0', 'staleversion', 1500),
    card('v2', 'foreignkey', { card_key: 'another-rule', updated_at: 3000 }),
    card('sibling', 'siblingsignal'),
    revision('sibling', 'foreignid', 3000),
  ] })
  assert.equal(result.upserted, 2)
  assert.equal(result.frozenConflicts, 0)
  assert.equal(result.idConflicts, 2)
  assert.equal(inspectKos(db => db.prepare('SELECT last_cursor FROM sync_meta').pluck().get()), 'c2')
  for (const [query, ids] of [
    ['new text', ['v2']], ['old', []], ['staleversion', []], ['foreignkey foreignid', []],
    ['rememberalias', ['v2']], ['siblingsignal', ['sibling']],
  ]) {
    const { result: recall } = await request('/kos/recall', { query })
    assert.deepEqual(recall.hits.map(hit => hit.id), ids, query)
  }
  assert.equal((await request('/kos/recall-keys', { cardId: 'v2', queryKey: 'rememberalias' })).result.hitCount, 2)
  await request('/kos/sync-delta', { tombstones: [{ id: 'v2', updated_at: 2500, superseded_by: 'v3' }] })
  await request('/kos/upsert', revision('v3', 'restoredtext', 3000))
  assert.deepEqual((await request('/kos/recall', { query: 'restoredtext' })).result.hits.map(hit => hit.id), ['v3'])
})

test('N1 — same-delta and stale tombstones leave the current revision searchable', async t => {
  const { request, inspectKos } = await fixture(t)
  await request('/kos/upsert', card('v1', 'old_revision_marker', { card_key: 'rev-card', title: 'Rev V1', updated_at: 1000 }))
  const { result } = await request('/kos/sync-delta', {
    upserts: [card('v2', 'new_revision_marker', { card_key: 'rev-card', title: 'Rev V2', updated_at: 2000 })],
    tombstones: [{ id: 'v1', card_key: 'rev-card', superseded_by: 'v2', deleted_at: 2000, updated_at: 2000 }],
  })
  assert.deepEqual([result.upserted, result.tombstoned], [1, 0])
  for (const tombstone of [
    { id: 'v1', card_key: 'rev-card', deleted_at: 2000, updated_at: 2000 },
    { card_key: 'rev-card', superseded_by: 'v2', updated_at: 2000 },
    { card_key: 'rev-card', deleted_at: 1500, updated_at: 1500 },
  ]) {
    assert.equal((await request('/kos/sync-delta', { tombstones: [tombstone] })).result.tombstoned, 0)
  }
  assert.deepEqual(inspectKos(db => db.prepare('SELECT id, deleted_at, superseded_by FROM team_cards WHERE card_key = ?').get('rev-card')),
    { id: 'v2', deleted_at: null, superseded_by: null })
  assert.equal(inspectKos(db => db.prepare('SELECT COUNT(*) FROM team_cards_fts WHERE body MATCH ?').pluck().get('"old_revision_marker"')), 0)
  // Recall ORs the shared revision and marker tokens, so probe the unique old token.
  for (const route of ['/kos/recall', '/prompt-recall']) {
    const { result: current } = await request(route, { query: 'new_revision_marker', namespace: 'team' })
    assert.deepEqual(current.hits.map(hit => hit.id), ['v2'], route)
    assert.deepEqual((await request(route, { query: 'old', namespace: 'team' })).result.hits, [], route)
  }
})

test('B1 — frozen conflicts preserve the body and allow siblings and cursor to advance', async t => {
  const { request, inspectKos } = await fixture(t)
  const frozen = (id, body, updated_at, extra = {}) =>
    card(id, body, { card_key: 'frozen-rule', maturity: 'frozen', updated_at, ...extra })
  const snapshot = () => inspectKos(db => db.prepare('SELECT id, body, body_sha256 FROM team_cards WHERE card_key = ?').get('frozen-rule'))
  await request('/kos/upsert', frozen('f1', 'immutable law', 1000))
  const before = snapshot()
  const { result } = await request('/kos/sync-delta', { cursor: 'c3', upserts: [
    frozen('f1', 'mutated law', 2000),
    frozen('f2', 'revised law', 2000),
    frozen('f1', 'immutable law', 2000, { body_sha256: '0'.repeat(64) }),
    frozen('stale', 'stale law', 500),
    card('frozen-sibling', 'validsibling'),
  ] })
  assert.equal(result.frozenConflicts, 3)
  assert.equal(result.upserted, 1)
  assert.equal(inspectKos(db => db.prepare('SELECT last_cursor FROM sync_meta').pluck().get()), 'c3')
  assert.deepEqual(snapshot(), before)
  for (const [query, ids] of [
    ['immutable', ['f1']], ['mutated revised stale', []], ['validsibling', ['frozen-sibling']],
  ]) {
    const { result: recall } = await request('/kos/recall', { query })
    assert.deepEqual(recall.hits.map(hit => hit.id), ids, query)
  }
  assert.throws(() => inspectKos(db => db.prepare('UPDATE team_cards SET body = ? WHERE id = ?').run('raw rewrite', 'f1')),
    /Frozen team card body is immutable/)
})

test('B2 — W1-1 species parity and recall lanes', async t => {
  const { request } = await fixture(t)
  const cases = [
    ['telemetry', { card_key: 'cron-run-123' }],
    ['telemetry', { card_key: 'cron-digest-2026' }],
    ['telemetry', { species: 'telemetry' }],
    ['telemetry', { species: 'report', metadata: { kos_slug: ' ./folder\\CrOn-RuN-42.MD ' } }],
    ['telemetry', { metadata: { species: 'telemetry' } }],
    ['report', { card_key: 'cron-report-weekly', tags: ['research-lane'] }],
    ['report', { species: 'report', source_file: 'research/by-owner/sample.md' }],
    ['research', { card_key: 'steam-decompose', kos_file: 'steam-decompose.md' }],
    ['research', { slug: 'decompose-init' }],
    ['research', { kos_slug: 'foo-decompose-bar' }],
    ['research', { name: 'steam-l0-top100' }],
    ['research', { source_file: 'research/by-owner/ameng/notes.md' }],
    ['research', { tags: ['owner-workspace'] }],
    ['research', { tags: ['research-lane'] }],
    ['research', { card_key: 'steam-decompose', species: 'knowledge' }],
    ['research', { metadata: { kos_file: ' ././Research\\notes.MD ' }, species: 'normative' }],
    ['research', { metadata: { species: 'research' } }],
    ['normative', { species: 'knowledge' }],
  ]
  assert.equal(classifySpecies({ scope: 'research' }), 'research')
  assert.equal(isRejectedCronKey(' ./path\\cron-digest-2026.md '), true)
  assert.equal(isRejectedCronKey('cron-report-weekly'), false)
  for (const [index, [species, fields]] of cases.entries()) {
    const query = `parityprobe${index}`
    const input = card(`parity-${index}`, query, fields)
    assert.equal(classifySpecies(input), species, query)
    assert.equal(isRejectedCronKey(input), species === 'telemetry', query)
    const { result } = await request('/kos/upsert', input)
    assert.equal(result.rejectedCron, Number(species === 'telemetry'), query)
    for (const route of ['/kos/recall', '/prompt-recall']) {
      for (const includeResearch of [undefined, true]) {
        const { result: recall } = await request(route, { query, namespace: 'team', includeResearch })
        const expected = species === 'telemetry' || (species === 'research' && !includeResearch) ? [] : [species]
        assert.deepEqual(recall.hits.map(hit => hit.species), expected, `${route} ${query}`)
      }
    }
  }
})

test('C — persistent tuple isolation, missing settings, and boot drift', async t => {
  const root = workspace(t)
  const dbPath = join(root, 'cache.db')
  const a = { configured: true, baseHost: 'one.test', model: 'model-one', dim }
  const b = { configured: true, baseHost: 'two.test', model: 'model-two', dim }
  let embedCalls = 0
  let time = 20
  const settings = { dbPath, now: () => time, ttlMs: 10, maxEntries: 2 }
  const cache = openEmbedCache(settings)
  try {
    const lookup = config => cache.getOrEmbed({ config, text: 'same', embedFn: ({ config }) => {
      embedCalls++
      return config === a ? direction(1) : direction(0, 1)
    } })
    const [first, coalesced, distinct] = await Promise.all([lookup(a), lookup(a), lookup(b)])
    assert.deepEqual([first.embedCalls, coalesced.embedCalls, distinct.embedCalls, embedCalls], [1, 0, 1, 2])
    assert.notDeepEqual(first.vector, distinct.vector)
    assert.notEqual(buildEmbedCacheKey({ ...a, text: 'same' }), buildEmbedCacheKey({ ...b, text: 'same' }))
    assert.equal(cache.stats().entries, 2)
  } finally { cache.close() }
  const reopened = openEmbedCache(settings)
  try {
    time++
    assert.deepEqual(reopened.get({ ...a, text: 'ｓａｍｅ' }), Float32Array.from(direction(1)))
    reopened.set({ ...a, text: 'new', vector: direction(1) })
    assert.equal(reopened.get({ ...b, text: 'same' }), null)
    time = 30
    assert.equal(reopened.get({ ...a, text: 'same' }), null)
  } finally { reopened.close() }
  assert.equal(resolveSharedEmbeddingConfig({}).code, 'EMBEDDING_DISABLED')
  for (const overrides of [
    { EMBEDDING_MODEL: '' }, { EMBEDDING_BASE_URL: '' }, { EMBEDDING_BASE_URL: 'file:///embeddings' },
    { EMBEDDING_DIMENSION: '1024.5' },
  ]) {
    const config = resolveSharedEmbeddingConfig({ EMBEDDING_API_KEY: 'fixture', EMBEDDING_MODEL: model,
      EMBEDDING_BASE_URL: 'http://localhost', ...overrides })
    assert.equal(config.code, 'EMBEDDING_CONFIG_MISSING')
    assert.equal(config.failedLoud, true)
  }
  assert.equal(assertModelMetadataCompatibility({ configured: a,
    storedMeta: { embed_base_host: b.baseHost, embed_model: b.model, embed_dim: dim } }).code, 'EMBEDDING_MODEL_MISMATCH')

  const missing = await fixture(t, { missingModel: true, embeddingBaseEnv: 'EMBEDDING_API_BASE_URL' })
  const missingHealth = (await missing.request('/health')).result.embeddingConfig
  assert.equal(missingHealth.configured, false)
  assert.equal(missingHealth.failedLoud, true)
  await missing.request('/kos/upsert', card('missing', 'lexicalmarker'))
  const miss = await missing.request('/prompt-recall', { query: 'lexicalmarker', namespace: 'team' })
  assert.equal(miss.result.embeddingBlindNotice.reason, 'EMBEDDING_CONFIG_MISSING')
  assert.equal(miss.result.teamHits[0].id, 'missing')
  assert.equal(missing.calls.length, 0)
  const drift = await fixture(t, { mismatch: true })
  const health = await drift.request('/health')
  assert.equal(health.result.embeddingConfig.mismatch, true)
  assert.match(drift.logs(), /EMBEDDING_MODEL_MISMATCH/)
  const mismatch = await drift.request('/prompt-recall', { query: 'lexicalmarker', namespace: 'team' })
  assert.equal(mismatch.result.embeddingBlindNotice.reason, 'EMBEDDING_MODEL_MISMATCH')
  assert.equal(mismatch.result.teamHits[0].id, 'mismatch')
  assert.equal(drift.calls.length, 0)
  t.diagnostic(`C: 2 isolated 1024d cache entries, 0 upstream calls on missing config (${miss.ms.toFixed(3)} ms) and boot mismatch (${mismatch.ms.toFixed(3)} ms)`)
})

test('EMBEDDING_API_BASE_URL alone enables vector recall', async t => {
  const { request, calls } = await fixture(t, { embeddingBaseEnv: 'EMBEDDING_API_BASE_URL' })
  const health = (await request('/health')).result.embeddingConfig
  assert.equal(health.configured, true)
  assert.equal(health.failedLoud, false)
  await request('/kos/upsert', card('semantic', 'orchard maintenance', { embedding: direction(1), embed_model: model }))
  const query = 'lexicalmiss'
  const { result } = await request('/prompt-recall', { query, namespace: 'team' })
  assert.deepEqual(result.teamHits.map(hit => hit.id), ['semantic'])
  assert.equal(result.embeddingBlindNotice, null)
  assert.equal(result.embedCalls, 1)
  assert.deepEqual(calls, [{ url: '/v1/embeddings', model, input: query, dimensions: dim, encoding_format: 'float' }])
})

test('D — one shared embedding, warm latency, MMR and budget', async t => {
  const { request, calls, seedPersonal } = await fixture(t)
  seedPersonal('sharedsignal personal evidence for orchard maintenance', 'Orchard maintenance')
  await request('/kos/sync-delta', { upserts: [
    card('semantic-left', 'sharedsignal team deployment procedure', { embedding: direction(1), embed_model: model }),
    card('semantic-right', 'sharedsignal team quality gate', { embedding: direction(1, 0.1), embed_model: model }),
  ] })
  const body = { query: 'sharedsignal', namespace: 'all', channelContext: 'local_session' }
  const cold = await request('/prompt-recall', body)
  assert.deepEqual([calls.length, cold.result.embedCalls, cold.result.embedCacheHit], [1, 1, false])
  assert.deepEqual(calls[0], { url: '/v1/embeddings', model, input: body.query, dimensions: dim, encoding_format: 'float' })
  assert.equal(cold.result.teamHits.length, 1)
  assert.equal(cold.result.personalHits.length, 1)
  assert.doesNotMatch(JSON.stringify(cold.result), /"_vector"|"embedding":/)
  const warm = await request('/prompt-recall', body)
  assert.deepEqual([calls.length, warm.result.embedCalls, warm.result.embedCacheHit], [1, 0, true])
  assert.deepEqual(warm.result.hits, cold.result.hits)
  assert.ok(warm.ms < 80, `warm HTTP: ${warm.ms} ms`)
  assert.ok(warm.result.locationMatchMs < 1)
  const shared = Float32Array.from(direction(1))
  let cacheCalls = 0
  await runUnifiedPromptRecall({
    ...body, embeddingConfig: { configured: true },
    embedCache: { getOrEmbed: () => { cacheCalls++; return { vector: shared, cacheHit: true, embedCalls: 0 } } },
    kosStore: { recallTeam: opts => { assert.equal(opts.queryEmbedding, shared); return { hits: [] } } },
    personalRecallFn: opts => federatedPersonalRecall({
      ...opts, sources: ['mneme'], includeLocations: false,
      mnemeRecallFn: params => { assert.equal(params.queryEmbedding, shared); return [] },
    }),
  })
  assert.equal(cacheCalls, 1)
  const tight = (await request('/prompt-recall', { ...body, budget: 23 })).result
  assert.equal(tight.budgetUsed, 23)
  assert.equal(tight.hits.reduce((total, hit) => total + hit.snippet.length, 0), 23)
  assert.equal(tight.truncated, true)
  t.diagnostic(`D: cold=${cold.ms.toFixed(3)} ms, warm=${warm.ms.toFixed(3)} ms, locations=${warm.result.locationMatchMs.toFixed(3)} ms, upstream 1+0, cosine=0.995037, MMR 2→1, budget 23/23 chars`)
})

test('E — frozen card sidecar and constant-time health', async t => {
  const { request, inspectKos } = await fixture(t)
  const key = '弹窗闪退'
  await request('/kos/sync-delta', { upserts: [
    card('frozen', '初始化完成后重建事件监听器。', { maturity: 'frozen' }),
    card('lexical', '弹窗闪退处理日志。'),
  ] })
  const snapshot = () => inspectKos(db => db.prepare("SELECT body, body_sha256 FROM team_cards WHERE id='frozen'").get())
  const before = snapshot()
  assert.ok(!before.body.includes(key))
  assert.equal((await request('/kos/upsert', card('frozen', 'attempted rewrite'))).result.frozenConflicts, 1)
  assert.equal((await request('/kos/recall', { query: key })).result.hits[0].id, 'lexical')
  for (const count of [1, 2]) {
    assert.equal((await request('/kos/recall-keys', { cardId: 'frozen', queryKey: key })).result.hitCount, count)
  }
  for (const path of ['/kos/recall', '/prompt-recall']) {
    assert.equal((await request(path, { query: key, namespace: 'team' })).result.hits[0].id, 'frozen')
  }
  assert.deepEqual(snapshot(), before)
  const { result, ms } = await request('/health')
  assert.match(result.bundleSha, /^[a-f0-9]{40,64}$/)
  assert.match(result.gitSha, /^[a-f0-9]{40,64}$/)
  assert.equal(result.kosReplica.ready, true)
  assert.equal(result.kosReplica.activeCards, 2)
  assert.ok(result.kosReplica.lastSyncAt > 0)
  assert.equal(result.embeddingConfig.model, model)
  assert.ok(ms < 10, `warm health: ${ms} ms`)
  t.diagnostic(`E: frozen rank 1 on both routes, body+SHA unchanged, hit_count=2, health=${ms.toFixed(3)} ms`)
})
