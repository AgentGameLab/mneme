#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { resolveDbPath } from '../index.mjs'
import { loadMnemeEnv, resolveMnemeEnvPath } from '../mneme-env.mjs'

const server = fileURLToPath(new URL('../mcp-server.mjs', import.meta.url))
let stopping = false
let child

function stop(signal) {
  stopping = true
  if (!child) return
  if (process.platform === 'win32' && child.connected) {
    child.send({ type: 'shutdown', signal }, error => { if (error) child?.kill() })
  } else {
    child.kill(signal)
  }
  const active = child
  setTimeout(() => active.kill('SIGKILL'), 2000).unref()
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal))
if (process.connected) {
  process.on('message', message => { if (message?.type === 'shutdown') stop('SIGTERM') })
  process.on('disconnect', () => stop('SIGTERM'))
}

async function waitForDirectory(directory, timeout) {
  const deadline = performance.now() + timeout
  let backoff = 25
  while (!stopping) {
    try {
      if ((await stat(directory)).isDirectory()) return
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) throw new Error(`DB directory did not become ready within ${timeout} ms: ${directory}`)
    await delay(Math.min(backoff, remaining))
    backoff = Math.min(backoff * 2, 500)
  }
}

async function supervise(port, dbPathOverride, timeout) {
  const resolvedEnvPath = process.env.MNEME_LOAD_ENV_FILE === '0' ? undefined
    : (!process.env.MNEME_ENV_FILE ? resolveMnemeEnvPath(process.env) : undefined)
  const env = { ...process.env }
  if (resolvedEnvPath && existsSync(resolvedEnvPath)) env.MNEME_ENV_FILE = resolvedEnvPath
  if (dbPathOverride !== undefined) env.TOKENMEM_DB_PATH = dbPathOverride
  const active = spawn(process.execPath, [server, '--transport=http', `--port=${port}`], {
    env,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
  })
  child = active
  let result
  const exited = new Promise(resolveExit => {
    active.once('error', error => {
      result = { code: 1, error }
      resolveExit(result)
    })
    active.once('exit', (code, signal) => {
      result = { code, signal }
      resolveExit(result)
    })
  })
  try {
    const readyBy = performance.now() + timeout
    while (!result && !stopping && performance.now() < readyBy) {
      try {
        const remaining = Math.max(1, Math.ceil(readyBy - performance.now()))
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(Math.min(remaining, 250)),
        })
        const health = await response.json()
        if (response.status === 200 && health.ok === true && health.pid === active.pid && !result) {
          console.error(`[mneme supervisor] healthy on port ${port} (PID ${active.pid})`)
          const exit = await exited
          if (!stopping) console.error(`[mneme supervisor] server exited: ${exit.code ?? exit.signal ?? exit.error?.message}`)
          return stopping ? 0 : exit.code ?? 1
        }
      } catch { /* The listener may still be starting. */ }
      await Promise.race([exited, delay(50)])
    }
    if (stopping) {
      await exited
      return 0
    }
    if (result) {
      console.error(`[mneme supervisor] server exited before readiness: ${result.error?.message ?? result.code ?? result.signal}`)
      return result.code || 1
    }
    console.error(`[mneme supervisor] /health did not become ready within ${timeout} ms`)
    active.kill('SIGKILL')
    await exited
    return 1
  } finally {
    child = null
  }
}

try {
  const { values } = parseArgs({ options: {
    port: { type: 'string', default: '18792' },
    'db-path': { type: 'string' },
    'wait-timeout-ms': { type: 'string', default: '30000' },
    'health-timeout-ms': { type: 'string', default: '15000' },
    'max-restarts': { type: 'string', default: '0' },
  } })
  const number = (key, min, max = 2 ** 31 - 1) => {
    const value = Number(values[key])
    if (!/^\d+$/.test(values[key]) || value < min || value > max) throw new Error(`invalid --${key}`)
    return value
  }
  const port = number('port', 1, 65535)
  const waitTimeout = number('wait-timeout-ms', 0)
  const healthTimeout = number('health-timeout-ms', 1)
  const restarts = number('max-restarts', 0)
  const env = { ...process.env }
  if (process.env.MNEME_LOAD_ENV_FILE !== '0') loadMnemeEnv(env)
  const dbPathOverride = values['db-path'] === undefined ? undefined : resolve(values['db-path'])
  const dbPath = dbPathOverride ?? resolve(resolveDbPath(env))
  await waitForDirectory(dirname(dbPath), waitTimeout)
  for (let attempt = 0; !stopping && attempt <= restarts; attempt++) {
    process.exitCode = await supervise(port, dbPathOverride, healthTimeout)
    if (process.exitCode === 0 || stopping || attempt === restarts) break
    await delay(Math.min(250 * 2 ** attempt, 2000))
  }
} catch (error) {
  console.error(`[mneme supervisor] ${error.message}`)
  process.exitCode = 1
} finally {
  if (process.connected) process.disconnect()
}
