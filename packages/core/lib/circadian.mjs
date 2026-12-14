/**
 * Zero-token dynamic wake scheduler:
 * Borbély two-process (Process C × Process S + refractory) + subcritical Hawkes + Zeigarnik open-loop tension.
 */

const HOUR_MS = 3600000
const MIN_MS = 60000

export const CIRCADIAN_DEFAULTS = Object.freeze({
  deepNightRate: 0.05,   // 02:00–06:00 deep trough (/hour)
  coldRate: 0.15,        // other cold ranges (/hour)
  normalRate: 0.42,      // normal awake (/hour)
  hotRate: 0.60,         // hot ranges (/hour)
  refracMinutes: 25,     // post-wake refractory time constant
  hawkesAlpha: 0.9,      // excitation amplitude (/hour)
  hawkesBeta: 1.5,       // decay rate (/hour); branching ratio 0.6 < 1
  hawkesWindowHours: 6,
  zeigarnikPerLoop: 0.2, // tension per unscheduled open_loop (/hour)
  zeigarnikCap: 0.45,    // bounded ceiling (/hour)
})

function inRanges(hour, ranges = []) {
  for (const [start, end] of ranges) {
    if (start <= end) {
      if (hour >= start && hour < end) return true
    } else if (hour >= start || hour < end) {
      return true
    }
  }
  return false
}

/** Local fractional hour in [0, 24). */
export function localHour(nowMs, tzOffsetMinutes = -new Date().getTimezoneOffset()) {
  const shifted = new Date(nowMs + tzOffsetMinutes * MIN_MS)
  return shifted.getUTCHours() + shifted.getUTCMinutes() / 60
}

/** Compute instantaneous wake intensity lambda(t) in events/hour and component breakdown. */
export function computeWakeIntensity({
  nowMs,
  tzOffsetMinutes = -new Date().getTimezoneOffset(),
  hotRanges = [[6, 8], [12, 14], [18, 24]],
  coldRanges = [[0, 6]],
  normalExpected = null,
  lastWakeAt = null,
  budgetRatio = 0,
  recentInteractionTs = [],
  openLoops = [],
  cfg = CIRCADIAN_DEFAULTS,
} = {}) {
  const hour = localHour(nowMs, tzOffsetMinutes)
  const isDeepNight = hour >= 2 && hour < 6
  const isHot = inRanges(hour, hotRanges)
  const isCold = inRanges(hour, coldRanges)

  // Process C: circadian pacemaker scaled by configured activity preset (0.1 = standard)
  let circ = cfg.normalRate
  if (isDeepNight && !isHot) circ = cfg.deepNightRate
  else if (isHot) circ = cfg.hotRate
  else if (isCold) circ = cfg.coldRate
  const parsedExpected = normalExpected == null ? null : Number(normalExpected)
  const activityScale = parsedExpected != null && Number.isFinite(parsedExpected)
    ? (parsedExpected <= 0 ? 0 : Math.min(2.5, Math.max(0.5, parsedExpected / 0.1)))
    : 1
  circ *= activityScale

  // Process S: homeostatic budget pressure
  const ratio = Math.min(1, Math.max(0, Number(budgetRatio) || 0))
  const gHomeo = Math.max(0.2, 1 - 0.7 * ratio)

  // Refractory inhibition right after a wake
  let gRefrac = 1
  if (Number.isFinite(lastWakeAt) && nowMs > lastWakeAt) {
    const dtMin = (nowMs - lastWakeAt) / MIN_MS
    gRefrac = 1 - Math.exp(-dtMin / (cfg.refracMinutes || 25))
  } else if (Number.isFinite(lastWakeAt) && nowMs <= lastWakeAt) {
    gRefrac = 0
  }

  // Subcritical Hawkes self-excitation from recent interactions
  let hawkes = 0
  const maxAgeMs = cfg.hawkesWindowHours * HOUR_MS
  for (const ts of recentInteractionTs) {
    if (!Number.isFinite(ts) || ts >= nowMs) continue
    const ageMs = nowMs - ts
    if (ageMs > maxAgeMs) continue
    hawkes += cfg.hawkesAlpha * Math.exp(-cfg.hawkesBeta * (ageMs / HOUR_MS))
  }

  // Zeigarnik tension from unscheduled open_loops (silenced during deep night)
  const gateCirc = isDeepNight && !isHot ? 0 : 1
  const activeLoops = Array.isArray(openLoops) ? openLoops.filter((loop) => loop && !loop.scheduled) : []
  let rawZeigarnik = 0
  for (const loop of activeLoops) {
    const w = Math.min(1.5, Math.max(0.3, Number(loop.weight) || 1))
    rawZeigarnik += cfg.zeigarnikPerLoop * w
  }
  const zeigarnik = Math.min(cfg.zeigarnikCap, rawZeigarnik) * gateCirc

  const base = circ + hawkes + zeigarnik
  const lambda = base * gRefrac * gHomeo
  return {
    lambda,
    circ,
    hawkes,
    zeigarnik,
    gRefrac,
    gHomeo,
    topLoop: activeLoops[0] ?? null,
  }
}

/** One Bernoulli tick step over dtMs; returns wake decision or null. */
export function sampleDynamicWake(input, { dtMs = 30000, rng = Math.random } = {}) {
  const info = computeWakeIntensity(input)
  const dtHours = Math.max(0, Number(dtMs) || 0) / HOUR_MS
  if (dtHours <= 0 || info.lambda <= 0) return null
  const prob = 1 - Math.exp(-info.lambda * dtHours)
  if (rng() >= prob) return null

  const total = info.circ + info.hawkes + info.zeigarnik
  let wakeSource = 'circadian'
  let wakeHint = null
  if (total > 0) {
    const u = rng() * total
    if (u < info.zeigarnik && info.topLoop) {
      wakeSource = 'zeigarnik'
      const summary = String(info.topLoop.summary ?? info.topLoop.note ?? '').trim().slice(0, 60)
      wakeHint = summary ? `你隐约挂念着尚未排期的未竟事项：${summary}` : '你隐约挂念着一件尚未排期的未竟事项。'
    } else if (u < info.zeigarnik + info.hawkes) {
      wakeSource = 'hawkes'
      wakeHint = '刚结束不久的互动还有余温，看看是否有需要跟进或记一笔的地方。'
    }
  }
  return {
    action: 'wake',
    trigger: 'auto',
    detail: {
      wakeSource,
      wakeHint,
      lambda: Math.round(info.lambda * 1000) / 1000,
      prob: Math.round(prob * 10000) / 10000,
    },
  }
}
