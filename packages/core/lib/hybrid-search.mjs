/** Mid-speed local hybrid search: FTS5-CJK + vector cosine RRF + 2-step PPR, zero subagent tokens. */

import { cosine, decodeVector, queryText } from './embed.mjs'
import { tokenizeCue } from './text.mjs'

const RRF_K = 60
const PPR_ALPHA = 0.5
const PPR_SEEDS = 5

export async function hybridMemorySearch({
  store,
  query,
  embedder = null,
  embedConfig = null,
  from = null,
  to = null,
  includeHistorical = false,
  limit = 8,
} = {}) {
  const q = String(query ?? '').trim()
  if (q === '') throw new RangeError('search.query 必填')
  const topK = Math.max(1, Math.min(20, Math.round(Number(limit) || 8)))

  const catalog = buildCatalog(store, { from, to, includeHistorical })
  const scores = new Map()
  const why = new Map()
  const addScore = (key, delta, reason) => {
    scores.set(key, (scores.get(key) ?? 0) + delta)
    if (!why.has(key)) why.set(key, new Set())
    why.get(key).add(reason)
  }

  // Channel 1: FTS5 BM25 (CJK bigram indexed)
  const ftsHits = store.searchMemory(q, { kinds: ['episode', 'fact', 'event'], limit: 40 })
  let ftsRank = 0
  for (const hit of ftsHits) {
    const key = `${hit.kind}:${hit.id}`
    if (!catalog.has(key)) continue
    ftsRank += 1
    addScore(key, 1 / (RRF_K + ftsRank), 'fts')
  }

  // Fallback lexical scan over catalog when FTS5 misses short/unindexed entries
  if (ftsRank < topK) {
    const tokens = tokenizeCue(q, 24)
    if (tokens.length > 0) {
      const lexRanked = []
      for (const [key, item] of catalog) {
        const lower = item.text.toLowerCase()
        let hits = 0
        for (const token of tokens) if (lower.includes(token)) hits += 1
        if (hits > 0) lexRanked.push({ key, hits })
      }
      lexRanked.sort((a, b) => b.hits - a.hits)
      lexRanked.slice(0, 30).forEach((row, index) => {
        if (!why.get(row.key)?.has('fts')) addScore(row.key, 0.8 / (RRF_K + index + 1), 'lex')
      })
    }
  }

  // Channel 2: Local vector cosine over all-history vectors
  let usedVector = false
  if (embedder && embedConfig?.model) {
    try {
      const [qVec] = await embedder.embed({
        url: embedConfig.url,
        model: embedConfig.model,
        input: queryText(q),
        timeoutMs: Math.min(embedConfig.timeoutMs ?? 30000, 10000),
      })
      const rows = store.listMemoryVectors({ model: embedConfig.model, limit: 50000 })
      const vecRanked = []
      for (const row of rows) {
        const key = `${row.kind || row.source}:${row.id}`
        if (!catalog.has(key)) continue
        const sim = cosine(qVec, decodeVector(row.vector))
        if (sim > 0.25) vecRanked.push({ key, sim })
      }
      vecRanked.sort((a, b) => b.sim - a.sim)
      vecRanked.slice(0, 40).forEach((row, index) => {
        addScore(row.key, 1 / (RRF_K + index + 1), 'vec')
      })
      usedVector = true
    } catch {
      // Degrade silently to lexical + graph; caller still gets results.
    }
  }

  // Channel 3: 2-step lightweight PPR over memory_edges from top seeds
  const seeds = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, PPR_SEEDS)
  if (seeds.length > 0 && typeof store.listMemoryEdges === 'function') {
    let frontier = new Map(seeds.map(([key, score]) => [key, score]))
    for (let step = 0; step < 2; step += 1) {
      const next = new Map()
      for (const [key, mass] of frontier) {
        const [kind, id] = splitKey(key)
        const edges = store.listMemoryEdges({ kind, id }) ?? []
        if (edges.length === 0) continue
        const share = (mass * PPR_ALPHA) / edges.length
        for (const edge of edges) {
          const targetKey = `${edge.otherKind}:${edge.otherId}`
          if (!catalog.has(targetKey)) continue
          const weight = share * (Number(edge.confidence) || 0.5)
          if (weight <= 1e-5) continue
          next.set(targetKey, (next.get(targetKey) ?? 0) + weight)
          addScore(targetKey, weight * 0.5, `ppr:${edge.relation}`)
        }
      }
      frontier = next
      if (frontier.size === 0) break
    }
  }

  const ranked = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK)
    .map(([key, score]) => {
      const item = catalog.get(key)
      return {
        kind: item.kind,
        id: item.id,
        ts: item.ts,
        text: item.text,
        ...(item.factStatus ? { status: item.factStatus } : {}),
        ...(item.validUntil ? { validUntil: item.validUntil } : {}),
        score: Math.round(score * 10000) / 10000,
        why: [...(why.get(key) ?? [])],
      }
    })

  return {
    ok: true,
    query: q,
    usedVector,
    totalCandidates: catalog.size,
    results: ranked,
  }
}

function buildCatalog(store, { from, to, includeHistorical }) {
  const catalog = new Map()
  const inRange = (ts) => {
    if (Number.isFinite(from) && ts < from) return false
    if (Number.isFinite(to) && ts > to) return false
    return true
  }
  for (const ep of store.listEpisodes({ limit: 5000, order: 'desc' })) {
    if (!inRange(ep.tsStart)) continue
    const text = [ep.title, ep.summary].filter(Boolean).join('：').slice(0, 400)
    catalog.set(`episode:${ep.id}`, { kind: 'episode', id: ep.id, ts: ep.tsStart, text })
  }
  for (const fact of store.listFacts({ status: includeHistorical ? null : 'active', limit: 5000 })) {
    const ts = fact.lastSeen ?? fact.firstSeen
    if (!inRange(ts)) continue
    const text = `${fact.subject} ${fact.predicate} ${fact.object}`.trim().slice(0, 400)
    catalog.set(`fact:${fact.id}`, {
      kind: 'fact',
      id: fact.id,
      ts,
      text,
      factStatus: fact.factStatus ?? 'active',
      validUntil: fact.validUntil ?? null,
    })
  }
  for (const jr of store.listJournalEntries({ limit: 2000 })) {
    if (!inRange(jr.ts)) continue
    catalog.set(`journal:${jr.id}`, { kind: 'journal', id: jr.id, ts: jr.ts, text: String(jr.text ?? '').slice(0, 400) })
  }
  return catalog
}

function splitKey(key) {
  const idx = key.indexOf(':')
  return idx < 0 ? [key, ''] : [key.slice(0, idx), key.slice(idx + 1)]
}
