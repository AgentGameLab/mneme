import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ensureSimpleExtension } from './index.mjs'
import { DAEMON_ENV_MARKERS, detectContradictions, enforcePrivacyPolicy, federatedPersonalRecall, invalidateFederationCache, mergePrivacyContexts, resolveEnvPrivacy } from './lib/personal-federation.mjs'

const canary = 'orchidvaultmarker'
const location = { name: 'archive', path: 'https://archive.invalid', kind: 'url', aliases: ['orchidvault'], notes: canary }
const serverPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const ownerChannel = { 'X-Channel-Context': 'dm_owner', 'X-Caller-Role': 'owner' }

function serverEnv({ root, claude, codex }) {
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, TOKENMEM_DB_PATH: join(root, 'main.db'),
    TOKENMEM_CONV_DB_PATH: join(root, 'conversations.db'), MNEME_CLAUDE_MEMORY_DIRS: claude,
    MNEME_CODEX_MEMORY_DIRS: codex, MNEME_ENV_FILE: join(root, '.env.local'), EMBEDDING_API_KEY: '',
    MNEME_DEFAULT_HOST: 'cc', MNEME_DAEMON_HOSTS: '',
  }
  for (const key of [...DAEMON_ENV_MARKERS,
    'MNEME_NAMESPACE', 'XQQ_MEMORY_NAMESPACE', 'MNEME_CHANNEL_CONTEXT', 'XQQ_CHANNEL_CONTEXT',
    'MNEME_CALLER_ROLE', 'XQQ_CALLER_ROLE',
  ]) delete env[key]
  return env
}

function seedPersonalDb(dbPath) {
  const db = new Database(dbPath)
  try {
    ensureSimpleExtension(db)
    const { lastInsertRowid } = db.prepare('INSERT INTO memories(content, summary) VALUES (?, ?)').run(canary, canary)
    db.prepare('INSERT INTO locations(name, path, kind, aliases, notes) VALUES (?, ?, ?, ?, ?)')
      .run(location.name, location.path, location.kind, JSON.stringify(location.aliases), location.notes)
    return lastInsertRowid
  } finally { db.close() }
}

function accessCount(dbPath) {
  const db = new Database(dbPath, { readonly: true })
  try { return db.prepare('SELECT access_count FROM memories WHERE content = ?').pluck().get(canary) }
  finally { db.close() }
}

function fixtures(t) {
  const root = mkdtempSync(join(tmpdir(), 'mneme-federation-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const claudeProjectsRoot = join(root, 'projects')
  const claude = join(claudeProjectsRoot, 'fixture', 'memory')
  const codex = join(root, 'codex')
  mkdirSync(claude, { recursive: true })
  mkdirSync(join(codex, 'nested'), { recursive: true })
  const claudeFile = join(claude, 'correction.md')
  const codexFile = join(codex, 'nested', 'memory_summary.md')
  const architectureFile = join(claude, 'architecture.md')
  writeFileSync(claudeFile, '---\nname: 织间校正\n---\n织间项目目前在跑，使用端口 19100', 'utf8')
  writeFileSync(architectureFile, 'The cedarbridge architecture has an event journal.', 'utf8')
  writeFileSync(codexFile, `# 摘要\n## 织间状态\n织间项目已经暂停，不再部署\n### 私有配置\n${canary}`, 'utf8')
  writeFileSync(join(codex, 'raw_memories.md'), `dumpmarker ${'x'.repeat(512 * 1024)}`, 'utf8')
  writeFileSync(join(codex, 'oversize.md'), `dumpmarker ${'x'.repeat(1024 * 1024)}`, 'utf8')
  utimesSync(claudeFile, 1_700_000_000, 1_700_000_000)
  utimesSync(codexFile, 1_700_000_010, 1_700_000_010)
  return { root, claude, codex, claudeFile, codexFile, architectureFile, claudeProjectsRoot }
}

function assertBlocked(result, status) {
  assert.equal(result.status, status)
  assert.equal(result.allowed, false)
  assert.equal(result.blockedPersonal, true)
  assert.equal(result.error, status === 403 ? 'personal_memory_forbidden' : null)
  for (const key of ['hits', 'locations', 'contradictions']) assert.deepEqual(result[key], [])
  assert.doesNotMatch(JSON.stringify(result), new RegExp(canary))
}

test('both runtimes can recall the other Markdown source and keep conflicting files intact', async t => {
  const { claudeFile, codexFile, architectureFile, claudeProjectsRoot, codex } = fixtures(t)
  invalidateFederationCache()
  const snapshot = path => [readFileSync(path), statSync(path).mtimeMs]
  const files = [claudeFile, codexFile, architectureFile]
  const before = files.map(snapshot)
  const opts = {
    sources: ['claude_md', 'codex_md'], claudeProjectsRoot,
    env: { MNEME_CODEX_MEMORY_DIRS: `${codex}${delimiter}${codex}` },
  }
  const fromCodex = await federatedPersonalRecall({ ...opts, query: 'cedarbridge', sessionId: 'codex-fixture' })
  assert.equal(fromCodex.hits[0].source, 'claude_md')
  assert.equal(fromCodex.hits[0].path, architectureFile)
  assert.equal(fromCodex.stats.cacheMisses, 3)
  const correction = await federatedPersonalRecall({ ...opts, query: '19100', sessionId: 'codex-fixture' })
  assert.equal(correction.hits[0].path, claudeFile)
  const fromClaude = await federatedPersonalRecall({ ...opts, query: canary, sessionId: 'claude-fixture' })
  assert.equal(fromClaude.hits[0].source, 'codex_md')
  assert.equal(fromClaude.hits[0].section, '私有配置')
  const conflict = await federatedPersonalRecall({ ...opts, query: '织间' })
  assert.deepEqual(new Set(conflict.hits.map(hit => hit.path)), new Set([claudeFile, codexFile]))
  assert.equal(conflict.contradictions.length, 1)
  assert.equal(conflict.contradictions[0].newerSource, 'codex_md')
  assert.ok(conflict.contradictions[0].sharedTerms.includes('织间'))
  assert.deepEqual(conflict.contradictions[0].polarityPair, ['暂停', '在跑'])
  for (const hit of conflict.hits) assert.equal(hit.contradiction.newerSource, 'codex_md')
  assert.deepEqual(files.map(snapshot), before)
  assert.deepEqual([conflict.stats.cacheHits, conflict.stats.cacheMisses], [3, 0])
  assert.deepEqual((await federatedPersonalRecall({ ...opts, query: 'dumpmarker' })).hits, [])
  t.diagnostic(`federation Codex→Claude ${correction.stats.tookMs.toFixed(3)} ms, Claude→Codex ${fromClaude.stats.tookMs.toFixed(3)} ms, conflict ${conflict.stats.tookMs.toFixed(3)} ms`)

  writeFileSync(claudeFile, 'Immediate refresh marker ploverrefresh', 'utf8')
  unlinkSync(architectureFile)
  writeFileSync(join(codex, 'added.md'), 'ploverrefresh appears in both sources', 'utf8')
  const refreshed = await federatedPersonalRecall({ ...opts, query: 'ploverrefresh' })
  assert.deepEqual(new Set(refreshed.hits.map(hit => hit.source)), new Set(['claude_md', 'codex_md']))
  assert.deepEqual([refreshed.stats.cacheHits, refreshed.stats.cacheMisses], [1, 2])
  assert.deepEqual((await federatedPersonalRecall({ ...opts, query: 'cedarbridge' })).hits, [])
  invalidateFederationCache()
  assert.equal((await federatedPersonalRecall({ ...opts, query: 'ploverrefresh' })).stats.cacheMisses, 3)
})

test('privacy matrix rejects before touching any personal source', async t => {
  const unread = () => assert.fail('private source accessed')
  const forbiddenEnv = new Proxy({}, { get: unread })
  const start = performance.now()
  let count = 0
  for (const namespace of ['personal', 'team', 'all', 'invalid']) {
    for (const channelContext of ['local_session', 'dm_owner', 'group_chat', 'team_only', 'public_forum']) {
      for (const callerRole of ['owner', 'member', 'guest', 'unknown', 'invalid']) {
        const policy = enforcePrivacyPolicy({ namespace, channelContext, callerRole })
        if (namespace !== 'invalid' && ['local_session', 'dm_owner'].includes(channelContext) && callerRole === 'owner' && namespace !== 'team') {
          assert.equal(policy.allowed, true)
          continue
        }
        const unknown = namespace === 'invalid' || channelContext === 'public_forum' || callerRole === 'invalid'
        assertBlocked(await federatedPersonalRecall({
          query: canary, namespace, channelContext, callerRole, mnemeRecallFn: unread, locationsFn: unread, env: forbiddenEnv,
        }), !unknown && namespace === 'team' ? 200 : 403)
        count++
      }
    }
  }
  t.diagnostic(`${count} direct privacy denials in ${(performance.now() - start).toFixed(3)} ms`)
})

test('contradictions require a shared subject and matching polarity category', () => {
  const active = { source: 'claude_md', path: '/a.md', id: 'a', content: 'Atlas is running.' }
  const norm = { source: 'codex_md', path: '/b.md', id: 'b', content: 'Atlas must have a checkpoint.' }
  assert.deepEqual(detectContradictions([active, norm, { ...norm, content: 'Helios is stopped.' }]), [])
  const stopped = { ...norm, source: 'claude_md', content: 'Atlas is not running.' }
  assert.equal(detectContradictions([active, stopped]).length, 1)
  assert.equal(detectContradictions([norm, { ...active, content: 'Atlas is forbidden without a checkpoint.' }]).length, 1)
})

test('environment and tool privacy context retain restrictive values and reject untrusted values', () => {
  for (const marker of DAEMON_ENV_MARKERS) {
    const resolved = resolveEnvPrivacy({ [marker]: '1' })
    assert.equal(resolved.daemonSession, true)
    assert.equal(resolved.policy.reason, 'daemon_host_requires_explicit_context')
  }
  const resolved = resolveEnvPrivacy({
    MNEME_NAMESPACE: 'personal', XQQ_MEMORY_NAMESPACE: 'team',
    MNEME_CHANNEL_CONTEXT: 'dm_owner', XQQ_CHANNEL_CONTEXT: 'group_chat',
    MNEME_CALLER_ROLE: 'owner', XQQ_CALLER_ROLE: 'unknown',
  })
  assert.deepEqual(resolved.headers, {
    'X-Memory-Namespace': 'team', 'X-Channel-Context': 'group_chat', 'X-Caller-Role': 'unknown',
  })
  const ownerContext = { namespace: 'personal', channelContext: 'dm_owner', callerRole: 'owner' }
  const merged = mergePrivacyContexts(resolved.context, ownerContext)
  assert.deepEqual(merged.context, resolved.context)
  assert.equal(merged.policy.reason, 'namespace_team_excludes_personal')
  assert.equal(resolveEnvPrivacy({ MNEME_NAMESPACE: 'team', XQQ_CALLER_ROLE: '' }).policy.reason, 'untrusted_context')
  assert.equal(mergePrivacyContexts(resolved.context, { callerRole: null }).policy.reason, 'untrusted_context')
  assert.equal(mergePrivacyContexts(ownerContext, { channelContext: 'team_only' }).policy.status, 403)
})

test('warm HTTP and MCP enforce privacy and return registered locations for the owner', async t => {
  const env = serverEnv(fixtures(t))
  const { TOKENMEM_DB_PATH: dbPath, TOKENMEM_CONV_DB_PATH: convDbPath } = env
  const ownerAuth = { Authorization: 'Bearer tok-owner' }
  const daemonAuth = { Authorization: 'Bearer tok-d' }
  const child = spawn(process.execPath, [serverPath, '--transport=http', '--port=0'], {
    env: {
      ...env, MNEME_AUTH: 'enforce', MNEME_HOST_TOKENS: 'owner=tok-owner,daemon=tok-d,worker=tok-w',
      MNEME_DAEMON_HOSTS: 'worker, custom-worker',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const closed = once(child, 'close')
  try {
    const base = await new Promise((resolve, reject) => {
      let logs = ''
      const timer = setTimeout(() => reject(new Error(`server startup timed out: ${logs}`)), 8_000)
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.on('close', code => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${logs}`)) })
      child.stderr.on('data', chunk => {
        logs += chunk
        const url = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/)
        if (url) {
          clearTimeout(timer)
          if (!logs.includes('[mneme] daemon hosts: [worker, custom-worker]')) reject(new Error('daemon host startup log missing'))
          else resolve(url[1])
        }
      })
    })
    seedPersonalDb(dbPath)
    const request = async (path, body, headers = {}) => {
      const start = performance.now()
      const response = await fetch(`${base}${path}`, {
        method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...ownerAuth, ...headers },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(8_000),
      })
      return [response.status, await response.json(), performance.now() - start]
    }

    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize' }
    const [mcpStatus, mcpDenied] = await request('/mcp', initialize, daemonAuth)
    assert.equal(mcpStatus, 403)
    assertBlocked(mcpDenied, 403)
    assert.equal(mcpDenied.reason, 'daemon_host_requires_explicit_context')
    assert.equal(accessCount(dbPath), 0)

    const warm = await request('/federated-recall', { query: canary })
    assert.deepEqual(new Set(warm[1].hits.map(hit => hit.source)), new Set(['codex_md', 'mneme']))
    assert.equal(accessCount(dbPath), 0)
    const daemonRoutes = [
      ['/recall', { query: 'open orchidvault' }],
      ['/federated-recall', { query: 'open orchidvault' }],
      ['/path?q=orchidvault', undefined],
    ]
    for (const [route, body] of daemonRoutes) {
      const [status, result] = await request(route, body, daemonAuth)
      assert.equal(status, 403)
      assertBlocked(result, 403)
      assert.equal(result.reason, 'daemon_host_requires_explicit_context')
      const [teamStatus, team] = await request(route, body, { ...daemonAuth, 'X-Memory-Namespace': 'team' })
      assert.equal(teamStatus, 200)
      assertBlocked(team, 200)
    }
    const [workerStatus, worker] = await request('/path?q=orchidvault', undefined, { Authorization: 'Bearer tok-w' })
    assert.equal(workerStatus, 403)
    assert.equal(worker.reason, 'daemon_host_requires_explicit_context')
    const denied = []
    for (const route of ['/federated-recall', '/recall']) {
      for (const [body, headers, expected] of [
        [{ namespace: 'team' }, {}, 200],
        [{ channelContext: 'group_chat' }, {}, 403],
        [{ callerRole: 'member' }, {}, 403],
        [{ channel_context: 'team_only' }, {}, 403],
        [{ channelContext: 'public_forum' }, {}, 403],
        [{ channel_context: 'local_session', caller_role: 'owner' }, { 'x-channel-context': 'group_chat' }, 403],
        [{ channelContext: 'local_session', channel_context: null }, {}, 403],
        [{ namespace: 'all' }, { 'x-memory-namespace': 'team' }, 200],
      ]) {
        const [status, result, ms] = await request(route, { query: `${canary} orchidvault`, ...body }, headers)
        assert.equal(status, expected)
        assertBlocked(result, status)
        denied.push(ms)
      }
    }
    for (const path of ['/path?q=orchidvault', '/path/orchidvault', '/locations']) {
      for (const [key, expected] of [['namespace=team', 200], ['channel_context=group_chat', 403], ['caller_role=member', 403]]) {
        const [status, result, ms] = await request(`${path}${path.includes('?') ? '&' : '?'}${key}`)
        assert.equal(status, expected)
        assertBlocked(result, status)
        denied.push(ms)
      }
    }
    assert.equal(accessCount(dbPath), 0)
    for (const [route, body] of daemonRoutes) {
      const [status, result] = await request(route, body, {
        ...daemonAuth, 'X-Channel-Context': 'dm_owner', 'X-Caller-Role': 'owner',
      })
      assert.equal(status, 200)
      assert.equal((result.location || result.locations?.[0])?.name, location.name)
    }
    const matched = await federatedPersonalRecall({
      query: 'open orchidvault', sources: ['mneme'], mnemeRecallFn: () => [], locationsFn: () => [location],
    })
    assert.deepEqual(matched.locations, [location])
    assert.ok(matched.stats.locationMatchMs < 1)
    assert.ok(matched.stats.tookMs < 5)
    const timings = []
    for (let i = 0; i < 9; i++) {
      const [status, result, ms] = await request('/recall', { query: 'open orchidvault' })
      assert.equal(status, 200)
      assert.equal(result.locations[0].name, location.name)
      timings.push(ms)
    }
    const median = samples => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]
    assert.ok(median(timings) < 5, `warm HTTP location samples: ${timings.join(', ')}`)
    assert.equal((await request('/recall', { query: 'orchidvault', include_locations: false }))[1].locations, undefined)
    assert.equal((await request('/recall', { query: '织间', federated: true }))[1].contradictions.length, 1)
    assert.equal((await request('/path/orchidvault'))[1].location.name, location.name)
    t.diagnostic(`HTTP ${denied.length} privacy denials median ${median(denied).toFixed(3)} ms, warm location median ${median(timings).toFixed(3)} ms, direct match ${matched.stats.locationMatchMs.toFixed(3)} ms`)

    const transport = new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { ...daemonAuth, ...ownerChannel } },
    })
    const client = new Client({ name: 'federation-test', version: '1.0.0' })
    await client.connect(transport)
    try {
      const name = 'recall_personal_federated'
      assert.ok((await client.listTools()).tools.some(tool => tool.name === name))
      const [status, missing] = await request('/mcp', {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name, arguments: { query: canary, channel_context: 'dm_owner', caller_role: 'owner' } },
      }, { ...daemonAuth, 'Mcp-Session-Id': transport.sessionId })
      assert.equal(status, 403)
      assertBlocked(missing, 403)
      assert.equal(missing.reason, 'daemon_host_requires_explicit_context')
      const team = await client.callTool({ name, arguments: { query: canary, namespace: 'team' } })
      assertBlocked(team.structuredContent, 200)
      const blocked = await client.callTool({ name, arguments: { query: canary, channel_context: 'group_chat' } })
      assertBlocked(JSON.parse(blocked.content[0].text), 403)
      const allowed = await client.callTool({ name, arguments: { query: canary, sources: ['codex_md'] } })
      assert.equal(allowed.structuredContent.hits[0].source, 'codex_md')
      // Federated recall does not need to open the cold conversation store.
      assert.equal(existsSync(convDbPath), false)
      await assertOwnerTools(client)
    } finally { await client.close() }
  } finally {
    child.kill()
    await closed
  }
})

async function assertOwnerTools(client) {
  const recall = await client.callTool({ name: 'recall_memory', arguments: { query: canary } })
  assert.match(recall.content[0].text, new RegExp(canary))
  const path = await client.callTool({ name: 'resolve_path', arguments: { name_or_alias: location.aliases[0] } })
  assert.ok(path.content[0].text.includes(location.path))
}

for (const [label, channelEnv, denial] of [
  ['group chat', { XQQ_CHANNEL_CONTEXT: 'group_chat', XQQ_CALLER_ROLE: 'member' }, 'group_chat_or_non_owner_blocked'],
  ['missing channel', {}, 'daemon_host_requires_explicit_context'],
  ['owner DM', { XQQ_CHANNEL_CONTEXT: 'dm_owner', XQQ_CALLER_ROLE: 'owner' }],
]) {
  test(`stdio MCP daemon with ${label} enforces personal tool privacy`, async t => {
    const fixture = fixtures(t)
    writeFileSync(fixture.architectureFile, canary, 'utf8')
    const env = serverEnv(fixture)
    const dbPath = env.TOKENMEM_DB_PATH
    const transport = new StdioClientTransport({
      command: process.execPath, args: [serverPath], stderr: 'pipe',
      env: {
        ...env, ...channelEnv, XQQ_DAEMON_SESSION: '1', MNEME_AUTH: 'off', MNEME_HOST_TOKENS: '',
        MNEME_PRIMARY_HOST: 'cc', MNEME_QUARANTINE_HOSTS: '',
      },
    })
    const client = new Client({ name: 'stdio-privacy-test', version: '1.0.0' })
    const callTool = (name, args) => client.callTool({ name, arguments: args })
    let db
    try {
      await client.connect(transport)
      const id = seedPersonalDb(dbPath)
      db = new Database(dbPath)
      const { lastInsertRowid: qid } = db.prepare('INSERT INTO memories_quarantine(content, source_host) VALUES (?, ?)')
        .run(canary, 'fixture-worker')
      const newMemory = { content: 'A fixture memory written through MCP.' }
      if (!denial) {
        await assertOwnerTools(client)
        assert.match((await callTool('store_memory', newMemory)).content[0].text, /^Stored memory /)
        assert.equal(db.prepare('SELECT count(*) FROM memories WHERE content = ?').pluck().get(newMemory.content), 1)
        assert.match((await callTool('review_quarantine', {})).content[0].text, new RegExp(`qid:${qid}[^\\n]*\\n${canary}`))
        const newLocation = { name: 'fixture', path: 'https://fixture.invalid', kind: 'url' }
        const pathByName = db.prepare('SELECT path FROM locations WHERE name = ?').pluck()
        assert.match((await callTool('set_path', newLocation)).content[0].text, /^created fixture /)
        assert.equal(pathByName.get(newLocation.name), newLocation.path)
        assert.equal((await callTool('delete_path', { name: newLocation.name })).content[0].text, 'removed fixture')
        assert.equal(pathByName.get(newLocation.name), undefined)
        return
      }
      const snapshot = () => [
        db.prepare('SELECT * FROM memories ORDER BY rowid').all(),
        db.prepare('SELECT * FROM memories_quarantine ORDER BY qid').all(),
        db.prepare('SELECT * FROM locations ORDER BY name').all(),
      ]
      const before = snapshot()
      for (const [name, args] of [
        ['recall_memory', { query: canary }],
        ['recall_claude_memory', { query: canary }],
        ['recall_by_id', { ids: [id] }],
        ['resolve_path', { name_or_alias: location.aliases[0] }],
        ['list_paths', {}],
        ['get_recall_trace', { trace_id: 'fixture-trace' }],
        ['validate_memory_references', { trace_id: 'fixture-trace', text: canary }],
        ['recall_personal_federated', { query: canary, channel_context: 'dm_owner', caller_role: 'owner' }],
        ['store_memory', { ...newMemory, supersedes: [String(id)] }],
        ['review_quarantine', {}],
        ['resolve_quarantine', { qid, action: 'approve' }],
        ['set_path', { ...location, path: 'https://replacement.invalid', force: true }],
        ['delete_path', { name: location.name }],
      ]) {
        const result = await callTool(name, args)
        assertBlocked(result.structuredContent, 403)
        assert.equal(result.structuredContent.reason, denial, name)
        assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent)
        assert.doesNotMatch(JSON.stringify(result), new RegExp(canary), name)
        assert.deepEqual(snapshot(), before, name)
      }
    } finally {
      db?.close()
      await client.close()
    }
  })
}
