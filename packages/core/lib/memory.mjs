/** L0 assembly: hot summaries plus cold low-fidelity clues, under a token budget. */

import { estimateTokens, overlapScore, tokenizeCue } from './text.mjs'
import { classifyLayer, decayedStrength } from './layers.mjs'
import { recall } from './recall.mjs'
import { MEMORY_DEFAULTS } from './memory-config.mjs'

export const L0_DEFAULT_TOKENS = 800
export const COLD_CLUE_MAX = 3

/** Authored-finite event sources that may become memory; operational logs stay in the ledger. */
export const MEMORY_EVENT_KINDS = Object.freeze(['message', 'notice', 'agent_mark', 'import'])

const JOURNAL_ITEM_LIMIT = 2000

/** Authored-finite markers for self-referential memory-system logs; such items stay recallable but never outrank real memories. */
const META_HINTS = Object.freeze([
  '元记忆',
  '自检',
  '校准',
  '记忆整合',
  '记忆系统',
  '记忆检索',
  '记忆注入',
  '注入精简',
  '记忆区',
  '抽样查询',
  'recall 排序',
  'recall 检索',
  'recall 捞',
  'memory.items',
  'lastConsolidationAt',
  'raw_pending',
  'persona_evolve',
])

export function isMetaMemory(text) {
  const value = String(text ?? '').toLowerCase()
  return META_HINTS.some((hint) => value.includes(hint.toLowerCase()))
}

/** Only the strong field decides: an episode title / fact subject (or a self-written mark) is a system log. */
function metaFor(kind, title, text) {
  if (kind === 'episode' || kind === 'fact') return isMetaMemory(title)
  if (kind === 'agent_mark') return isMetaMemory(text)
  return false
}

export function collectMemoryItems(store, {
  now = Date.now(),
  since = null,
  limit = 500,
  excludeJournalDate = null,
  includeConsolidated = false,
  includeHistoricalFacts = false,
} = {}) {
  const stabilities = typeof store.listMemoryStabilities === 'function' ? store.listMemoryStabilities() : new Map()
  const attachStability = (item) => {
    const state = stabilities.get(`${item.kind}:${item.id}`)
    if (!state) return item
    return {
      ...item,
      stability: state.stability,
      lastActiveTs: state.lastActiveTs,
      exposedStreak: state.exposedStreak,
    }
  }
  const items = []
  for (const event of store.listEvents({ since, kinds: MEMORY_EVENT_KINDS, onlyUnconsolidated: !includeConsolidated, limit, order: 'desc' })) {
    const imported = event.kind === 'import' || event.source === 'import'
    const body = event.payload?.text ?? JSON.stringify(event.payload ?? {})
    const replyTo = event.payload?.meta?.reply_to
    const text = replyTo ? `${body}（回复目标: ${replyTo}）` : body
    items.push(attachStability({
      id: event.id,
      kind: imported ? 'fact' : event.kind,
      layer: imported ? 'L3' : classifyLayer({ kind: event.kind, text }),
      text,
      ts: event.ts,
      lastTs: event.ts,
      source: event.source,
      confidence: imported ? 0.6 : 0.75,
      importance: Number(event.payload?.importance) || 0.3,
      arousal: Number(event.payload?.arousal) || 0,
      affect: event.payload?.affect,
      facets: store.getFacets(event.kind === 'import' ? 'fact' : event.kind, event.id),
      eventRefs: imported ? [] : [event.id],
      drivesAction: !imported,
      origin: imported ? 'import' : 'observed',
      meta: metaFor(imported ? 'fact' : event.kind, undefined, text),
    }))
  }
  const normalizedJournalRefs = new Set(store.listJournalRawIds())
  for (const episode of store.listEpisodes({ limit, order: 'desc' })) {
    const text = [episode.title, episode.summary].filter(Boolean).join('：')
    items.push(attachStability({
      id: episode.id,
      kind: 'episode',
      layer: 'L2',
      title: episode.title ?? null,
      text,
      ts: episode.tsStart,
      lastTs: episode.tsEnd ?? episode.tsStart,
      source: 'episode',
      confidence: 0.8,
      importance: Number(episode.importance) || 0.3,
      facets: store.getFacets('episode', episode.id),
      eventRefs: episode.eventIds,
      drivesAction: true,
      origin: 'observed',
      meta: metaFor('episode', episode.title, text),
    }))
  }
  for (const fact of store.listFacts({ status: includeHistoricalFacts ? null : 'active', limit })) {
    const text = `${fact.subject} ${fact.predicate} ${fact.object}`.trim()
    items.push(attachStability({
      id: fact.id,
      kind: 'fact',
      layer: classifyLayer({ kind: 'fact', text }),
      title: fact.subject ?? null,
      text,
      ts: fact.lastSeen ?? fact.firstSeen,
      lastTs: fact.lastSeen ?? fact.firstSeen,
      source: fact.source,
      confidence: fact.confidence,
      importance: 0.5,
      facets: store.getFacets('fact', fact.id),
      eventRefs: fact.eventIds,
      drivesAction: true,
      origin: 'observed',
      meta: metaFor('fact', fact.subject, text),
      factStatus: fact.factStatus ?? 'active',
      validFrom: fact.validFrom ?? null,
      validUntil: fact.validUntil ?? null,
    }))
  }
  for (const entry of store.listJournalEntries({ limit: JOURNAL_ITEM_LIMIT })) {
    if (since != null && entry.ts < since) continue
    if (excludeJournalDate && entry.date === excludeJournalDate) continue
    if (normalizedJournalRefs.has(entry.id)) continue
    items.push(attachStability({
      id: entry.id,
      kind: 'journal',
      layer: 'L5',
      text: entry.text,
      ts: entry.ts,
      lastTs: entry.ts,
      source: 'journal',
      confidence: 1,
      importance: 0.55,
      facets: { when: [entry.date] },
      eventRefs: [],
      drivesAction: true,
      origin: 'journal',
      recallChannels: ['R1', 'R5', 'R6', 'R8'],
    }))
  }
  return items
}

/** Recall, then pack the result into the L0 text. */
export function selectL0({
  items,
  cue = {},
  cold = [],
  budgetTokens = L0_DEFAULT_TOKENS,
  topK = null,
  channels = [],
  mood = {},
  now = Date.now(),
  rng = Math.random,
  includeImports = false,
  edgesFor = null,
  tzOffsetMinutes = null,
  params = MEMORY_DEFAULTS,
}) {
  const eligible = includeImports ? items : items.filter((item) => item.source !== 'import')
  const limit = topK ?? params.l0TopK
  const result = recall({ items: eligible, cue, mood, channels, topK: limit, now, rng, params })
  expandGraph(result, eligible, edgesFor, { limit, now, enabled: channels.length === 0 || channels.includes('G1'), params })
  const coldest = coldestCueHit(eligible, result.recalled, cue, now, params)
  const cuedCold = filterColdByCue(cold, cue)
  const l0 = buildL0({ recalled: result.recalled, partialHits: result.partialHits, cold: cuedCold, coldest, budgetTokens, now, tzOffsetMinutes, params })
  return { ...l0, recall: result }
}

/** G1: one-hop graph expansion from the recall seeds. Edges are derived data. */
export function expandGraph(result, items, edgesFor, { limit = 8, maxSeeds = 5, now = Date.now(), enabled = true, params = MEMORY_DEFAULTS } = {}) {
  if (!enabled || !result || typeof edgesFor !== 'function' || !result.recalled?.length) return result
  const byKey = new Map(items.map((item) => [`${item.kind}:${item.id}`, item]))
  const seen = new Set(result.recalled.map((item) => `${item.kind}:${item.id}`))
  const added = []
  for (const seed of result.recalled.slice(0, maxSeeds)) {
    for (const edge of edgesFor(seed.kind, seed.id) ?? []) {
      const key = `${edge.otherKind}:${edge.otherId}`
      if (seen.has(key)) continue
      const item = byKey.get(key)
      if (!item || item.suppressed || item.meta) continue
      const score = Math.min(0.6, (Number(seed.score) || 0.3) * (Number(edge.confidence) || 0.5) * 0.7)
      if (score <= 0.02) continue
      seen.add(key)
      added.push({
        id: item.id,
        kind: item.kind,
        layer: item.layer,
        text: item.text,
        ts: item.ts,
        lastTs: item.lastTs,
        score,
        strength: item.strength ?? decayedStrength(item, now, params),
        why: [`G1:${edge.relation}`],
        drivesAction: item.drivesAction !== false,
      })
    }
  }
  if (added.length === 0) return result
  result.recalled = [...result.recalled, ...added].sort((left, right) => right.score - left.score).slice(0, Math.max(1, limit))
  result.debug = { ...(result.debug ?? {}), graphExpanded: added.length }
  return result
}

export function buildL0({
  recalled = [],
  partialHits = [],
  cold = [],
  coldest = null,
  budgetTokens = L0_DEFAULT_TOKENS,
  now = Date.now(),
  tzOffsetMinutes = null,
  params = MEMORY_DEFAULTS,
}) {
  const coldRows = []
  const coldLabels = new Set()
  for (const row of cold) {
    const label = String(row?.label20 || row?.keyword || '').trim()
    if (label === '' || coldLabels.has(label)) continue
    coldLabels.add(label)
    coldRows.push(row)
    if (coldRows.length >= params.coldClueMax) break
  }
  const coldLines = coldRows.map((row) => formatCold(row, tzOffsetMinutes))
  const coldCost = coldLines.reduce((sum, line) => sum + estimateTokens(`${line}\n`), 0)
  const coldestLine = coldest ? formatEntry(coldest, tzOffsetMinutes) : null
  const reserve = coldestLine ? estimateTokens(`${coldestLine}\n`) : 0
  const available = Math.max(0, budgetTokens - coldCost - reserve)

  const entries = []
  const lines = []
  let used = 0
  for (const entry of recalled) {
    const line = formatEntry(entry, tzOffsetMinutes)
    const cost = estimateTokens(`${line}\n`)
    if (used + cost > available) break
    entries.push(entry)
    lines.push(line)
    used += cost
  }
  if (coldestLine && !entries.some((entry) => entry.id === coldest?.id) && used + reserve <= available) {
    entries.push(coldest)
    lines.push(coldestLine)
    used += reserve
  }

  const parts = []
  if (lines.length) parts.push(lines.join('\n'))
  if (coldLines.length) parts.push(`冷区线索（低保真，不得作为行动依据）：\n${coldLines.join('\n')}`)
  const text = parts.join('\n\n')
  return {
    text,
    tokens: estimateTokens(text),
    entries: entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      text: entry.text,
      ts: entry.ts ?? null,
      lastTs: entry.lastTs ?? null,
      why: entry.why ?? [],
      drivesAction: entry.drivesAction !== false && (entry.fidelity ?? 1) >= 0.7,
    })),
    partialHits,
    coldCount: coldLines.length,
    truncated: entries.length < recalled.length,
  }
}

function localDate(ts, tzOffsetMinutes) {
  const tz = tzOffsetMinutes ?? -new Date().getTimezoneOffset()
  return new Date(ts + tz * 60000).toISOString().slice(0, 10)
}

const KIND_LABELS = Object.freeze({
  fact: '事实',
  episode: '经历',
  journal: '日记',
})

export function formatEntry(entry, tzOffsetMinutes = null) {
  const date = Number.isFinite(entry.ts) ? localDate(entry.ts, tzOffsetMinutes) : '—'
  const text = String(entry.text ?? '').replace(/\s+/g, ' ').trim()
  const label = KIND_LABELS[entry.kind]
  return label ? `- [${date} ${label}] ${text}` : `- [${date}] ${text}`
}

/** Zero-token check for which injected L0 entries were actually used in the agent's reply. */
export function detectUsedL0Entries(entries = [], responseText = '') {
  const reply = String(responseText ?? '').toLowerCase()
  if (!reply || !entries.length) return []
  const used = []
  for (const entry of entries) {
    const tokens = tokenizeCue(entry.text ?? '', 24).filter((t) => t.length >= 2)
    if (!tokens.length) continue
    let hits = 0
    for (const token of tokens) {
      if (reply.includes(token)) hits += 1
      if (hits >= 2) break
    }
    if (hits >= 2 || (tokens.length === 1 && hits === 1)) used.push(entry)
  }
  return used
}
export function filterColdByCue(cold = [], cue = {}) {
  const tokens = tokenizeCue([cue?.text ?? '', ...(cue?.entities ?? [])].join(' '))
  if (!tokens.length || !cold.length) return []
  return cold.filter((row) => {
    const haystack = [row?.keyword, row?.label20].filter(Boolean).join(' ')
    return overlapScore(tokens, haystack) > 0
  })
}

export function formatCold(row, tzOffsetMinutes = null) {
  const date = Number.isFinite(row.lastTs) ? localDate(row.lastTs, tzOffsetMinutes).slice(0, 7) : '很久以前'
  const label = row.label20 || row.keyword || '某事'
  return `- 你隐约记得（${date}）：${label} —— 细节已不可考`
}

export function coldestCueHit(items, recalled, cue, now, params = MEMORY_DEFAULTS) {
  const recalledIds = new Set(recalled.map((entry) => entry.id))
  const tokens = tokenizeCue([cue.text ?? '', ...(cue.entities ?? [])].join(' '))
  if (!tokens.length) return null
  let coldest = null
  let coldestStrength = Infinity
  for (const item of items) {
    if (recalledIds.has(item.id)) continue
    const haystack = [item.text, item.source, item.target].filter(Boolean).join(' ')
    if (overlapScore(tokens, haystack) <= 0.08) continue
    const strength = item.strength ?? decayedStrength(item, now, params)
    if (strength < coldestStrength) {
      coldest = item
      coldestStrength = strength
    }
  }
  return coldest
}
