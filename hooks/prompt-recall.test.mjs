import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

async function runRecall(t, hits, prompt = '看下为何耗这么多token', {
  locations, stateDir, env = {}, requests = [], status = 200,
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
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./prompt-recall.mjs', import.meta.url))], {
      env: {
        ...process.env, ...env, MNEME_HTTP_URL: `http://127.0.0.1:${server.address().port}/recall`,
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
    child.stdin.end(JSON.stringify({ session_id: 'relevance-test', prompt }))
  })
}

const hit = (id, content, extra = {}) => ({ id, content, importance: 8, ...extra })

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
  assert.equal(existsSync(spawned), false)

  const allowed = await run({
    FEISHU_CHAT_ID: 'oc_1', XQQ_MEMORY_NAMESPACE: 'personal',
    MNEME_CHANNEL_CONTEXT: 'dm_owner', XQQ_CALLER_ROLE: 'owner',
  })
  assert.equal(requests.length, 2)
  assert.equal(requests[1]['x-memory-namespace'], 'personal')
  assert.equal(requests[1]['x-channel-context'], 'dm_owner')
  assert.equal(requests[1]['x-caller-role'], 'owner')
  assert.match(allowed, /\[id:4 /)
  assert.match(allowed, /\/private\/art/)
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
