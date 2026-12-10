import assert from 'node:assert/strict'
import test from 'node:test'
import { parseHostTokens, resolveAuthMode, resolveHost } from './auth.mjs'

test('MCP enforce mode uses the bearer credential to bind the caller host', () => {
  const tokens = parseHostTokens('owner=fixture-owner,worker=fixture-worker')
  const options = { mode: resolveAuthMode('enforce', tokens), defaultHost: 'owner' }
  assert.deepEqual(resolveHost('Bearer fixture-worker', tokens, options), {
    ok: true, host: 'worker', authed: true,
  })
  for (const authorization of [undefined, 'Bearer fixture-unmapped']) {
    const auth = resolveHost(authorization, tokens, options)
    assert.equal(auth.ok, false)
    assert.equal(auth.host, null)
    assert.equal(auth.authed, false)
  }
})

test('MCP soft mode preserves the default host for unauthenticated clients', () => {
  const tokens = parseHostTokens('worker=fixture-worker')
  const auth = resolveHost(undefined, tokens, { mode: resolveAuthMode(undefined, tokens), defaultHost: 'cc' })
  assert.equal(auth.ok, true)
  assert.equal(auth.host, 'cc')
  assert.equal(auth.authed, false)
})
