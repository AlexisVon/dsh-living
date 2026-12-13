/** Bounded 2D mood state machine (valence/arousal) with exponential baseline decay and anti-rumination guard. */

const HOUR_MS = 3600000

export const MOOD_DEFAULTS = Object.freeze({
  baseValence: 0.1,
  baseArousal: 0.2,
  halfLifeHours: 15,
  ruminationValence: -0.3,
  ruminationHours: 24,
})

export function createMoodState(now = Date.now()) {
  return {
    valence: MOOD_DEFAULTS.baseValence,
    arousal: MOOD_DEFAULTS.baseArousal,
    updatedAt: now,
    lowValenceSince: null,
  }
}

/** Lazily decay mood toward gentle baseline and evaluate anti-rumination guard. */
export function decayMood(state, now = Date.now(), cfg = MOOD_DEFAULTS) {
  const s = state && typeof state === 'object' ? state : createMoodState(now)
  const elapsedHours = Math.max(0, (now - (Number(s.updatedAt) || now)) / HOUR_MS)
  const k = Math.pow(0.5, elapsedHours / (cfg.halfLifeHours || MOOD_DEFAULTS.halfLifeHours))
  const valence = clamp(cfg.baseValence + (Number(s.valence ?? cfg.baseValence) - cfg.baseValence) * k, -1, 1)
  const arousal = clamp(cfg.baseArousal + (Number(s.arousal ?? cfg.baseArousal) - cfg.baseArousal) * k, 0, 1)
  const lowValenceSince = valence < cfg.ruminationValence
    ? (Number.isFinite(s.lowValenceSince) ? s.lowValenceSince : now)
    : null
  const antiRumination = lowValenceSince != null && (now - lowValenceSince) >= cfg.ruminationHours * HOUR_MS
  return {
    valence: round3(valence),
    arousal: round3(arousal),
    updatedAt: now,
    lowValenceSince,
    antiRumination,
  }
}

/** Apply a bounded delta from an interaction or reflection without any extra LLM call. */
export function nudgeMood(state, { dValence = 0, dArousal = 0, now = Date.now() } = {}, cfg = MOOD_DEFAULTS) {
  const decayed = decayMood(state, now, cfg)
  const valence = clamp(decayed.valence + clamp(Number(dValence) || 0, -0.4, 0.4), -1, 1)
  const arousal = clamp(decayed.arousal + clamp(Number(dArousal) || 0, -0.4, 0.4), 0, 1)
  const lowValenceSince = valence < cfg.ruminationValence
    ? (Number.isFinite(decayed.lowValenceSince) ? decayed.lowValenceSince : now)
    : null
  const antiRumination = lowValenceSince != null && (now - lowValenceSince) >= cfg.ruminationHours * HOUR_MS
  return {
    valence: round3(valence),
    arousal: round3(arousal),
    updatedAt: now,
    lowValenceSince,
    antiRumination,
  }
}

/** One-word mood tag for the situation line; never verbose. */
export function moodLabel(mood) {
  if (!mood) return ''
  const v = Number(mood.valence) || 0
  const a = Number(mood.arousal) || 0
  if (mood.antiRumination) return '低落（已启反反刍缓冲）'
  if (v >= 0.35) return a >= 0.55 ? '轻快活跃' : '舒展'
  if (v <= -0.3) return a >= 0.55 ? '紧绷' : '略低落'
  return a >= 0.55 ? '专注' : '平静'
}

/** Objective salience for McGaugh-style consolidation modulation (zero LLM cost). */
export function computeObjectiveSalience({ surprise = 0, feedback = 0, stakes = 0 } = {}) {
  const s = clamp(Number(surprise) || 0, 0, 1)
  const f = clamp(Number(feedback) || 0, 0, 1)
  const k = clamp(Number(stakes) || 0, 0, 1)
  return round3(clamp(0.4 * s + 0.35 * f + 0.25 * k, 0, 1))
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v))
}

function round3(v) {
  return Math.round(v * 1000) / 1000
}
