export function normalizedFtsScore(rank, maxMagnitude) {
  const magnitude = Math.abs(Number(rank) || 0)
  const denominator = Number(maxMagnitude) || 0
  if (magnitude === 0 || denominator <= 0) return 0
  return Math.min(1, magnitude / denominator)
}

// Small independent search for evidence that decayed before rank fusion.
// Keep punctuation inside technical names. The FTS tokenizer may split them,
// so verify literal matches on the bounded shortlist before trusting a hit.
function evidenceTerms(text) {
  const source = String(text || '').normalize('NFKC').toLowerCase()
  const terms = new Set((source.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g) || [])
    .filter(t => t.length >= 3 && t.length <= 80 && /[a-z]/.test(t)))
  for (const run of source.match(/[\u3400-\u9fff]+/g) || []) {
    for (let i = 1; i < run.length; i++) terms.add(run.slice(i - 1, i + 1))
  }
  return terms
}

export function lexicalEvidence(db, query, scope) {
  const terms = [...evidenceTerms(String(query).slice(0, 500))].slice(0, 32)
  if (!terms.length) return null
  const match = terms.map(t => `"${t}"`).join(' OR ')
  const pool = db.prepare(`
    SELECT m.rowid, m.summary, m.tags, m.content
      FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
     WHERE memories_fts MATCH ? AND ${scope.sql}
     ORDER BY bm25(memories_fts, 1.0, 2.0, 2.0) LIMIT 64
  `).all(match, ...scope.params)
  const frequencies = new Map()
  const evidence = pool.map(row => {
    const labels = evidenceTerms([row.summary, row.tags].join(' '))
    const body = evidenceTerms(row.content)
    const present = terms.filter(t => labels.has(t) || body.has(t))
    for (const t of present) frequencies.set(t, (frequencies.get(t) || 0) + 1)
    return { rowid: row.rowid, labels, present }
  })
  let bestScore = 0, winner = null
  for (const { rowid, labels, present } of evidence) {
    // Never reserve a slot for just a generic bigram.
    const precise = present.some(t => t.length >= 5 && /[._0-9-]/.test(t) && /[a-z]/.test(t))
    if (!precise && (present.length < 2 || !present.some(t => labels.has(t)))) continue
    const score = present.reduce((total, t) => {
      const weight = 1 + Math.log((1 + pool.length) / (1 + frequencies.get(t)))
      return total + weight * (labels.has(t) ? 1.6 : 1)
    }, 0)
    if (score > bestScore) { bestScore = score; winner = rowid }
  }
  return winner
}
