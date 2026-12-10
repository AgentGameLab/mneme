import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function resolveMnemeEnvPath(env = process.env, opts = {}) {
  if (typeof env.MNEME_ENV_FILE === 'string' && env.MNEME_ENV_FILE !== '') return env.MNEME_ENV_FILE

  const defaultEnvPath = fileURLToPath(new URL('../.env.local', opts.moduleUrl ?? import.meta.url))
  if (existsSync(defaultEnvPath)) return defaultEnvPath

  const argv1 = opts.argv1 ?? process.argv[1]
  const dirs = [argv1 ? dirname(resolve(argv1)) : null, resolve(opts.cwd ?? process.cwd())]
  const checked = new Set([defaultEnvPath])
  for (const dir of dirs) {
    if (!dir) continue
    for (const repoDir of [dir, dirname(dir)]) {
      if (!existsSync(resolve(repoDir, 'mcp-server.mjs'))) continue
      const candidate = resolve(repoDir, '../.env.local')
      if (checked.has(candidate)) continue
      checked.add(candidate)
      if (existsSync(candidate)) return candidate
    }
  }
  return defaultEnvPath
}

export function loadMnemeEnv(env = process.env, opts = {}) {
  const envPath = resolveMnemeEnvPath(env, opts)
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*?)\r?$/)
    if (!match) continue
    const [, key, rawValue] = match
    const value = rawValue.trim()
    if (env[key] === undefined) {
      env[key] = value
    } else if (value === '' && !['TOKENMEM_DB_PATH', 'TOKENMEM_CONV_DB_PATH'].includes(key)) {
      // An empty file value can withdraw a setting such as MNEME_QUARANTINE_HOSTS.
      delete env[key]
    }
  }
}
