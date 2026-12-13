import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DAEMON_ENV_MARKERS } from '../lib/personal-federation.mjs'

async function runRecall(t, hits, prompt = '看下为何耗这么多token', {
  locations, stateDir, env = {}, requests = [], status = 200, toolInput, args = [],
} = {}) {
  const ownsState = !stateDir
  stateDir ??= mkdtempSync(join(tmpdir(), 'mneme-relevance-'))
  const server = createServer((req, res) => {
    requests.push(req.headers)
    req.resume()
    req.on('end', () => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ hits, locations }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); if (ownsState) rmSync(stateDir, { recursive: true, force: true }) })
  const childEnv = {
    ...process.env, HOME: stateDir, USERPROFILE: stateDir,
    MNEME_ENV_FILE: join(stateDir, '.env.local'), MNEME_WARN_LOG_PATH: join(stateDir, 'warnings.jsonl'),
    MNEME_DB_PATH: join(stateDir, 'fixture.db'), TOKENMEM_DB_PATH: join(stateDir, 'fixture.db'),
    MNEME_HOST_TOKEN: '', EMBEDDING_API_KEY: '',
  }
  for (const key of [...DAEMON_ENV_MARKERS,
    'MNEME_NAMESPACE', 'XQQ_MEMORY_NAMESPACE', 'MNEME_CHANNEL_CONTEXT', 'XQQ_CHANNEL_CONTEXT',
    'MNEME_CALLER_ROLE', 'XQQ_CALLER_ROLE',
  ]) delete childEnv[key]
  const hook = fileURLToPath(new URL(toolInput ? './tool-recall-pre.mjs' : './prompt-recall.mjs', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook, ...args], {
      env: {
        ...childEnv, ...env, MNEME_HTTP_URL: `http://127.0.0.1:${server.address().port}/recall`,
        MNEME_STATE_DIR: stateDir,
      },
      timeout: 5000,
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', data => stdout += data)
    child.stderr.on('data', data => stderr += data)
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) { reject(new Error(`hook exited ${code}: ${stderr}`)); return }
      resolve(stdout)
    })
    child.stdin.end(JSON.stringify({ session_id: 'relevance-test', prompt, ...toolInput }))
  })
}

const hit = (id, content, extra = {}) => ({ id, content, importance: 8, ...extra })

test('skip-prefix excludes only matching user input before any transport or state change', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mneme-skip-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const cli = join(stateDir, 'cli.mjs')
  const marker = join(stateDir, 'called')
  writeFileSync(cli, "import {writeFileSync} from 'node:fs'; writeFileSync(process.env.MARKER, '')")
  const requests = []
  const options = { stateDir, requests, args: ['--skip-prefix=', '--skip-prefix=[auto]', '--skip-prefix=bot='],
    env: { MNEME_INDEX_PATH: cli, MARKER: marker } }
  const hits = [hit(7, 'service port settings')]
  for (const prefix of ['[auto]', 'bot=', '\uFEFF <system-reminder>note</system-reminder>\n  [auto]']) {
    assert.equal(await runRecall(t, hits, prefix + ' service port settings', options), '')
  }
  assert.equal(requests.length, 0)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(join(stateDir, '.mneme-prompt-recall-injected-relevance-test.json')), false)
  assert.match(await runRecall(t, hits, 'service port settings for [auto]', options), /\[id:7 /)
  assert.equal(requests.length, 1) // Legacy endpoint has no receipt token.
})

test('mixed-format duplicate ids count only once within and across prompts', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mneme-duplicates-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const hits = [7, '7', 8, 9, 10].map(id => hit(id, 'service port settings'))
  const run = () => runRecall(t, hits, 'service port settings', { stateDir })
  const ids = text => [...text.matchAll(/\[id:(\d+) /g)].map(m => Number(m[1]))
  assert.deepEqual(ids(await run()), [7, 8, 9])
  assert.deepEqual(ids(await run()), [10])
  assert.equal(await run(), '')
})

test('several unrelated search hits are not relevance evidence', async t => {
  const stdout = await runRecall(t, [
    hit(101, '分段视频切点要留悬念，不在论述收尾处断开'),
    hit(102, '波动区间很大的量应明确表达不确定性'),
    hit(103, '视频片尾和音乐衔接不顺畅，要检查转场'),
  ])
  assert.equal(stdout, '')
})

test('daemon recall requires explicit trusted context before HTTP or CLI', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mneme-hook-privacy-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const cli = join(stateDir, 'cli.mjs')
  const spawned = join(stateDir, 'cli-spawned')
  writeFileSync(cli, "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.TEST_CLI_SPAWNED, '')\n", 'utf8')
  const requests = []
  const options = {
    stateDir, requests, locations: [{ name: 'design', path: '/private/art' }],
    env: { MNEME_INDEX_PATH: cli, TEST_CLI_SPAWNED: spawned, MNEME_WARN_LOG_PATH: join(stateDir, 'warnings.jsonl') },
  }
  const run = (env, status) => runRecall(t, [hit(4, '美术路径在内部目录')], '美术路径在哪', {
    ...options, status, env: { ...options.env, ...env },
  })

  for (const env of [
    { DAEMON_SESSION: '1' },
    { CRON_TASK_ID: 'x' },
    { FEISHU_CHAT_ID: 'oc_1', MNEME_CALLER_ROLE: 'owner' },
    { DAEMON_SESSION: '1', MNEME_CHANNEL_CONTEXT: '' },
    { MNEME_CHANNEL_CONTEXT: 'group_chat' },
    { MNEME_CHANNEL_CONTEXT: 'dm_owner', XQQ_CHANNEL_CONTEXT: 'group_chat' },
    { XQQ_MEMORY_NAMESPACE: 'team' },
  ]) assert.equal(await run(env), '')
  assert.equal(requests.length, 0)
  assert.equal(existsSync(spawned), false)

  assert.equal(await run({}, 403), '')
  assert.equal(await run({}, 403), '')
  assert.equal(await run({}, 401), '')
  assert.equal(existsSync(spawned), false)
  assert.equal(await run({}, 503), '')
  assert.equal(existsSync(spawned), true)
  const warnings = readFileSync(options.env.MNEME_WARN_LOG_PATH, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(warnings.map(({ reason, err }) => ({ reason, err })), [
    { reason: 'http_auth_denied', err: 'HTTP 403' },
    { reason: 'http_fallback', err: 'HTTP 503' },
  ])
  assert.ok(existsSync(join(stateDir, '.mneme-prompt-recall-http_auth_denied')))
  assert.ok(existsSync(join(stateDir, '.mneme-prompt-recall-http_fallback')))

  const allowed = await run({
    FEISHU_CHAT_ID: 'oc_1', XQQ_MEMORY_NAMESPACE: 'personal',
    MNEME_CHANNEL_CONTEXT: 'dm_owner', XQQ_CALLER_ROLE: 'owner',
  })
  assert.equal(requests.length, 5)
  assert.equal(requests.at(-1)['x-memory-namespace'], 'personal')
  assert.equal(requests.at(-1)['x-channel-context'], 'dm_owner')
  assert.equal(requests.at(-1)['x-caller-role'], 'owner')
  assert.match(allowed, /\[id:4 /)
  assert.match(allowed, /\/private\/art/)
})

test('tool recall blocks daemon reads before alias lookup or HTTP and forwards verified owner headers', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mneme-tool-hook-privacy-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const cli = join(stateDir, 'cli.mjs')
  const spawned = join(stateDir, 'cli-spawned')
  writeFileSync(cli, "import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.TEST_CLI_SPAWNED, '')\n", 'utf8')
  const requests = []
  const run = (env, pattern) => runRecall(t, [hit(9, 'Tool recall fixture')], undefined, {
    stateDir, requests, env: { MNEME_INDEX_PATH: cli, TEST_CLI_SPAWNED: spawned, XQQ_DAEMON_SESSION: '1', ...env },
    toolInput: { tool_name: 'Grep', tool_input: { pattern } },
  })
  assert.equal(await run({}, 'privatealias'), '')
  assert.equal(await run({ XQQ_CHANNEL_CONTEXT: 'group_chat', XQQ_CALLER_ROLE: 'member' }, 'privatealias'), '')
  assert.equal(requests.length, 0)
  assert.equal(existsSync(spawned), false)

  const stdout = await run({
    XQQ_MEMORY_NAMESPACE: 'personal', XQQ_CHANNEL_CONTEXT: 'dm_owner', XQQ_CALLER_ROLE: 'owner',
  }, 'fixture.query')
  assert.match(stdout, /Tool recall fixture/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0]['x-memory-namespace'], 'personal')
  assert.equal(requests[0]['x-channel-context'], 'dm_owner')
  assert.equal(requests[0]['x-caller-role'], 'owner')
  assert.equal(existsSync(spawned), false)
})

test('one directly relevant hit survives without a count heuristic', async t => {
  const stdout = await runRecall(t, [hit(1, 'Codex token 消耗由长上下文和重复轮询放大')])
  assert.match(stdout, /\[id:1 /)
})

test('filter individual hits, including weak vector matches', async t => {
  const stdout = await runRecall(t, [
    hit(1, 'Codex token 消耗由长上下文和重复轮询放大', { vec_distance: 0.4 }),
    hit(2, '片尾剪辑要丝滑', { vec_distance: 0.9 }),
  ])
  assert.match(stdout, /\[id:1 /)
  assert.doesNotMatch(stdout, /\[id:2 /)
})

test('CJK topics and tag-only evidence remain recallable', async t => {
  const stdout = await runRecall(t, [hit(3, '正文说明', { tags: ['端口'] })], '端口配置在哪')
  assert.match(stdout, /\[id:3 /)
})

test('location-only responses inject once per session', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'mneme-hook-location-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const options = { locations: [{ name: 'design', path: '/fixture/art' }], stateDir }
  const first = await runRecall(t, [], '美术路径在哪', options)
  const context = JSON.parse(first).hookSpecificOutput.additionalContext
  assert.equal(context, '📍 [mneme locations]\n- design: /fixture/art')
  assert.equal(await runRecall(t, [], '美术路径在哪', options), '')
})
