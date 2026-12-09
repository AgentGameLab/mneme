#!/usr/bin/env node
import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { resolveDbPath } from '../index.mjs'
import { detectBrokenLocations } from '../memory-health.mjs'

function run() {
  const { values } = parseArgs({ options: {
    audit: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
    map: { type: 'string' }, set: { type: 'string', multiple: true }, db: { type: 'string' },
    'allow-missing': { type: 'boolean' }, format: { type: 'string', default: 'json' },
  } })
  if (values.apply && (values.audit || values['dry-run'])) throw new Error('choose --audit, --dry-run or --apply')
  if (!['json', 'text'].includes(values.format)) throw new Error('format must be json or text')
  const db = new Database(values.db || resolveDbPath(), { readonly: !values.apply, fileMustExist: true })
  try {
    if (values.audit) {
      const audit = detectBrokenLocations(db)
      if (values.format === 'json') return console.log(JSON.stringify(audit))
      if (audit.available === false) return console.log('locations table unavailable')
      console.log(`${audit.broken_count} broken / ${audit.checked} checked (${audit.total} total)`)
      for (const row of audit.broken) console.log(`${row.name} [${row.kind}] ${row.path}`)
      return
    }
    const mapping = values.map ? JSON.parse(readFileSync(values.map, 'utf8')) : {}
    if (!mapping || Array.isArray(mapping) || typeof mapping !== 'object') throw new Error('--map must contain a JSON object of names to paths')
    const entries = new Map(Object.entries(mapping))
    for (const entry of values.set || []) {
      const equals = entry.indexOf('=')
      if (equals <= 0) throw new Error('--set expects name=path')
      entries.set(entry.slice(0, equals).trim(), entry.slice(equals + 1))
    }
    const repair = () => {
      if (!entries.size) return { dryRun: !values.apply, changes: [], unchanged: 0 }
      const lookup = db.prepare('SELECT path, kind FROM locations WHERE name = ?')
      const changes = []
      let unchanged = 0
      for (const [name, path] of entries) {
        if (!name.trim() || typeof path !== 'string' || !path.trim()) throw new Error('expected nonempty names and paths')
        const row = lookup.get(name)
        if (!row) throw new Error(`unknown location: ${name}`)
        if (!values['allow-missing'] && row.kind !== 'url' && !/^https?:\/\//i.test(path) && !existsSync(path)) {
          throw new Error(`target does not exist for location: ${name}`)
        }
        if (row.path === path) unchanged++
        else changes.push({ name, oldPath: row.path, path })
      }
      if (values.apply) {
        const update = db.prepare('UPDATE locations SET path = ?, updated_at = ? WHERE name = ?')
        const now = Date.now()
        for (const row of changes) update.run(row.path, now, row.name)
      }
      return { dryRun: !values.apply, changes, unchanged }
    }
    const result = values.apply ? db.transaction(repair).immediate() : db.transaction(repair)()
    if (values.format === 'json') return console.log(JSON.stringify(result))
    console.log(`${result.dryRun ? 'planned' : 'applied'} ${result.changes.length} change(s), ${result.unchanged} unchanged`)
    for (const row of result.changes) console.log(`${row.name} ${row.oldPath} -> ${row.path}`)
  } finally {
    db.close()
  }
}

try {
  run()
} catch (error) {
  console.error(`location repair failed: ${error.message}`)
  process.exitCode = 1
}
