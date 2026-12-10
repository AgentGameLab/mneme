import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const defaultEnvPath = fileURLToPath(new URL('../.env.local', import.meta.url))

export function loadMnemeEnv(env = process.env) {
  const envPath = env.MNEME_ENV_FILE || defaultEnvPath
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
