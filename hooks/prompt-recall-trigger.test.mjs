import test from 'node:test'
import assert from 'node:assert/strict'

import { matchLocationsInPrompt, shouldTriggerPromptRecall } from './prompt-recall-trigger.mjs'

test('creative and founder domains trigger recall while pure acknowledgements do not', () => {
  for (const prompt of ['文案风格怎么定', '美术色调和概念图怎么验收', '游戏玩法设计和卡牌机制', '新项目命名策略', 'A梦对视觉验收的偏好标准', '文案']) {
    assert.equal(shouldTriggerPromptRecall(prompt), true, prompt)
  }
  for (const prompt of ['好的', 'ok', '收到', '谢谢', '推进', '嗯嗯', 'got it', '可以，谢谢', '继续', 'OK!']) {
    assert.equal(shouldTriggerPromptRecall(prompt), false, prompt)
  }
})

test('location aliases use separator boundaries, longest match and name deduplication', t => {
  const db = { name: 'storage', path: '/fixture/db', aliases: ['db', '数据库'] }
  const design = { name: 'design', path: '/fixture/design', aliases: ['美术资产'] }
  const locations = [db, design, { ...design, aliases: ['美术'] }]
  assert.deepEqual(matchLocationsInPrompt('debug build', locations), [])
  assert.deepEqual(matchLocationsInPrompt('打开 db_tools 或美术资产库', locations), [design, db])
  assert.deepEqual(matchLocationsInPrompt('数据库和美术资产', locations, { limit: 1 }), [design])
  const larger = [...locations, ...Array.from({ length: 250 }, (_, i) => ({ name: `work-${i}`, aliases: [`key-${i}`] }))]
  matchLocationsInPrompt('打开 db_tools', larger)
  const start = performance.now()
  const result = matchLocationsInPrompt('打开 db_tools', larger)
  const tookMs = performance.now() - start
  assert.deepEqual(result, [db])
  assert.ok(tookMs < 1, `matching took ${tookMs} ms`)
  t.diagnostic(`253 locations matched in ${tookMs.toFixed(3)} ms`)
})

test('memory diagnostics reach the live prompt hook', () => {
  assert.equal(
    shouldTriggerPromptRecall('正好测试下KOS和Mneme和memory现在的召回和注入逻辑，之前尤其是KOS的recall一直欠佳'),
    true,
  )
  assert.equal(shouldTriggerPromptRecall('mneme recall 一直欠佳，排查一下'), true)
  assert.equal(shouldTriggerPromptRecall('跨项目记忆为什么没有注入'), true)
})

test('short steering and long pasted text stay outside the gate', () => {
  assert.equal(shouldTriggerPromptRecall('推进'), false)
  assert.equal(shouldTriggerPromptRecall('召回'.repeat(751)), false)
})

test('only user-authored text reaches the trigger and the query', async () => {
  const { userPromptText } = await import('./prompt-recall-trigger.mjs')
  // App notice prepended to a real prompt: the notice goes, the prompt stays.
  assert.equal(
    userPromptText('<system-reminder>\nThe user started background task X ("fix daemon restart")\n</system-reminder>\nwhy is recall noisy'),
    'why is recall noisy',
  )
  // Background-agent reports and other sessions' messages are not user input,
  // even though they are full of the nouns the triggers look for.
  assert.equal(userPromptText('<task-notification>\n<result>daemon config path port restart</result>\n</task-notification>'), '')
  assert.equal(userPromptText('<cross-session-message from="x">where is the config</cross-session-message>'), '')
  assert.equal(shouldTriggerPromptRecall(userPromptText('<task-notification>how to restart the daemon</task-notification>')), false)
  // Plain prompts pass through untouched.
  assert.equal(userPromptText('  how to restart the daemon '), 'how to restart the daemon')
  assert.equal(userPromptText(undefined), '')
  // A truncated reminder is not user input either.
  assert.equal(userPromptText('<system-reminder>\nThe user started task X and the text was cut'), '')
})
