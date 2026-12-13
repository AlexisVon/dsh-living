/** Memory layers, lazy decay and the demotion threshold (ARCHITECTURE §7). */

import { MEMORY_DEFAULTS } from './memory-config.mjs'

const DAY_MS = 86400000
const PERMANENT_HALF_LIFE_DAYS = 3650
const FSRS_FACTOR = 19 / 81
const FSRS_DECAY = -0.5

export const DEMOTE_STRENGTH = MEMORY_DEFAULTS.demoteStrength

export const FSRS_DEFAULTS = Object.freeze({
  s0L2: 7,
  s0L3: 60,
  s0L4: 365,
  s0Topic: 3,
  gamma: 1.0,
  maxStability: 3650,
  rifFactor: 0.92,
})

export const LAYERS = Object.freeze({
  L2: { id: 'L2', name: '情节记忆' },
  L3: { id: 'L3', name: '语义记忆' },
  L4: { id: 'L4', name: '程序记忆' },
  L5: { id: 'L5', name: '自传式记忆', permanent: true },
})

const PROCEDURAL_HINTS = [
  '必须', '不要', '别用', '注意', '经验', '踩坑', '步骤', '先', '然后', '写法',
  '参数', '命令', '接口', '配置', '环境变量', '端口', '路径', '字段', '报错', '失败时',
]
const PROCEDURAL_STRONG = /(经验|必须|不要|别用|踩坑|步骤|写法|报错|失败时)/

export function isProcedural(text) {
  const t = String(text ?? '')
  if (PROCEDURAL_STRONG.test(t)) return true
  let hits = 0
  for (const hint of PROCEDURAL_HINTS) if (t.includes(hint)) hits += 1
  return hits >= 3
}

export function classifyLayer(item) {
  const kind = String(item?.kind ?? '')
  if (kind === 'event' || kind === 'episode' || kind === 'topic') return 'L2'
  if (kind === 'message' || kind === 'notice' || kind === 'change') return 'L2'
  if (kind === 'person') return 'L3'
  if (kind === 'fact') return isProcedural(item?.text) ? 'L4' : 'L3'
  if (kind === 'self' || kind === 'identity') return 'L5'
  return 'L3'
}

export function halfLifeDays(item, params = MEMORY_DEFAULTS) {
  if (String(item?.kind) === 'topic') return params.halfLifeTopic
  if (Number.isFinite(item?.halfLifeDays) && item.halfLifeDays > 0) return item.halfLifeDays
  const layer = LAYERS[classifyLayer(item)]
  if (layer?.permanent) return PERMANENT_HALF_LIFE_DAYS
  if (layer?.id === 'L2') return params.halfLifeL2
  if (layer?.id === 'L3') return params.halfLifeL3
  if (layer?.id === 'L4') return params.halfLifeL4
  return params.halfLifeL2
}

export function isPermanent(item) {
  return item?.permanent === true || LAYERS[item?.layer]?.permanent === true
}

export function initialStability(item, params = MEMORY_DEFAULTS) {
  if (Number.isFinite(item?.stability) && item.stability > 0) return item.stability
  if (String(item?.kind) === 'topic') {
    return FSRS_DEFAULTS.s0Topic * (params.halfLifeTopic / MEMORY_DEFAULTS.halfLifeTopic)
  }
  const layer = LAYERS[classifyLayer(item)]
  if (layer?.permanent) return FSRS_DEFAULTS.maxStability
  const scale = Number.isFinite(item?.importance) ? 0.6 + 0.8 * clamp(item.importance, 0, 1) : 1
  if (layer?.id === 'L2') return FSRS_DEFAULTS.s0L2 * (params.halfLifeL2 / MEMORY_DEFAULTS.halfLifeL2) * scale
  if (layer?.id === 'L3') return FSRS_DEFAULTS.s0L3 * (params.halfLifeL3 / MEMORY_DEFAULTS.halfLifeL3) * scale
  if (layer?.id === 'L4') return FSRS_DEFAULTS.s0L4 * (params.halfLifeL4 / MEMORY_DEFAULTS.halfLifeL4)
  return FSRS_DEFAULTS.s0L2
}

/** FSRS-4.5 power-law retrievability R(t, S) = (1 + (19/81) * t / S)^(-0.5). */
export function retrievability(days, stability) {
  if (!Number.isFinite(stability) || stability <= 0) return 0
  if (!Number.isFinite(days) || days <= 0) return 1
  return Math.pow(1 + FSRS_FACTOR * (days / stability), FSRS_DECAY)
}

/** FSRS spacing gain: negligible at R≈0.99, strongest when actively recalled near forgetting. */
export function nextStability(stability, currentR, { gamma = FSRS_DEFAULTS.gamma, maxStability = FSRS_DEFAULTS.maxStability } = {}) {
  const s = Math.max(1, Number(stability) || FSRS_DEFAULTS.s0L2)
  const r = clamp(Number(currentR), 0.01, 1)
  const gain = 1 + gamma * Math.pow(s, -0.2) * (Math.exp(1 - r) - 1)
  return clamp(s * gain, 1, maxStability)
}

/** Exposure fatigue breaks the Matthew effect when L0 injects an item repeatedly without active use. */
export function exposureFatigueFactor(exposedStreak) {
  const streak = Math.max(0, Number(exposedStreak) || 0)
  return streak >= 3 ? Math.pow(0.7, streak - 2) : 1
}

export function decayedStrength(entry, now, params = MEMORY_DEFAULTS) {
  const strength0 = clamp(Number(entry?.strength0 ?? params.strength0), 0, params.strengthCap)
  if (isPermanent(entry)) return strength0
  const anchorTs = entry?.lastActiveTs ?? entry?.lastTs ?? entry?.ts ?? now
  const days = Math.max(0, (now - anchorTs) / DAY_MS)
  const baseStability = Number.isFinite(entry?.stability) && entry.stability > 0
    ? entry.stability
    : initialStability(entry, params) * (1 + 0.5 * Math.log(1 + Math.max(0, Number(entry?.rehearsal) || 0)))
  return clamp(strength0 * retrievability(days, baseStability), 0, params.strengthCap)
}

export function recencyScore(item, now, params = MEMORY_DEFAULTS) {
  const days = Math.max(0, (now - (item.lastTs ?? item.ts ?? now)) / DAY_MS)
  return Math.exp(-days / halfLifeDays(item, params))
}

export function rehearsalScore(rehearsal) {
  return Math.min(1, Math.log(1 + Math.max(0, Number(rehearsal) || 0)) / Math.log(11))
}

export function isDemotionCandidate(entry, now, threshold = MEMORY_DEFAULTS.demoteStrength, params = MEMORY_DEFAULTS) {
  return !isPermanent(entry) && decayedStrength(entry, now, params) < threshold
}

export function layerName(id) {
  const layer = LAYERS[id]
  return layer ? `${layer.id} ${layer.name}` : String(id ?? '')
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}
