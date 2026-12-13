import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStore } from '../lib/store.mjs'
import { createRuntime } from '../lib/runtime.mjs'
import { collectMemoryItems } from '../lib/memory.mjs'
import { hybridMemorySearch } from '../lib/hybrid-search.mjs'
import { buildMemoryPrompt, parseMemoryExtraction } from '../lib/memory-extract.mjs'

const NOW = Date.UTC(2026, 10, 17, 2) // 10:00 UTC+8
const HOUR = 3600000

async function setup(t, opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'living-p0p1-'))
  const store = createStore({ path: join(home, 'life.db'), now: () => opts.now ?? NOW })
  t.after(async () => {
    await store.close()
    rmSync(home, { recursive: true, force: true })
  })
  const rt = createRuntime({
    home,
    store,
    now: () => opts.now ?? NOW,
    tzOffsetMinutes: 480,
    config: { tzOffsetMinutes: 480, ...(opts.config ?? {}) },
    runner: opts.runner ?? (async () => ({ tokens: 0, text: '', sessionId: 's1' })),
    extractMemory: opts.extractMemory ?? null,
    rotateSession: opts.rotateSession ?? (async () => {}),
    rng: () => 0.99,
  })
  return { home, store, rt, service: rt.service() }
}

test('P0：prelude 日内冻结不含今日 journal；readJournal 按需可读', async (t) => {
  const { store, service } = await setup(t)
  await store.setPersonaDoc({ kind: 'charter', text: '保持克制', updatedAt: NOW })
  await store.appendJournalEntry({ id: 'jr1', date: '2026-11-17', ts: NOW, text: '今天去修了显卡' })

  const pre = service.prelude()
  assert.match(pre, /保持克制/)
  assert.doesNotMatch(pre, /今天去修了显卡/, '今日 journal 不进入静态 prelude，避免破坏前缀缓存')

  const read = service.readJournal({ date: '2026-11-17' })
  assert.equal(read.count, 1)
  assert.equal(read.entries[0].text, '今天去修了显卡')
})

test('P0 CLS：原始事件在夜睡巩固后退居只读档案层，不再进入 L0 召回池', async (t) => {
  const { store, rt } = await setup(t)
  await store.appendEvent({ id: 'ev_raw', ts: NOW - HOUR, kind: 'message', source: 'bili', payload: { text: '聊了显卡散热' } })
  assert.ok(collectMemoryItems(store, { now: NOW }).some((item) => item.id === 'ev_raw'))

  await rt.consolidate('night', NOW)
  assert.ok(!collectMemoryItems(store, { now: NOW }).some((item) => item.id === 'ev_raw'), '巩固后退出 L0 召回池')
  assert.ok(collectMemoryItems(store, { now: NOW, includeConsolidated: true }).some((item) => item.id === 'ev_raw'), '原始档案仍可追溯')
})

test('P1 双时态冲突：夜间隐式替代旧事实并建 contradicts 边，L0 只召回 active', async (t) => {
  const { store, rt } = await setup(t, {
    extractMemory: async ({ segments, existingFacts }) => {
      assert.ok(existingFacts.some((f) => f.id === 'fact_bike'), '应传入相关存量事实供冲突裁决')
      const rawId = segments[0].id
      return {
        ok: true,
        tokens: 10,
        items: [{
          kind: 'fact',
          subject: '主人',
          predicate: '通勤方式',
          object: '坐地铁',
          confidence: 0.9,
          tsStart: NOW,
          tsEnd: NOW,
          rawRef: rawId,
          facets: { who: ['主人'] },
        }],
        edges: [],
        resolutions: [{ oldId: 'fact_bike', action: 'supersede', newIndex: 0, reason: '把车卖了改坐地铁' }],
        tsFixed: 0,
      }
    },
  })
  await store.upsertFact({
    id: 'fact_bike',
    subject: '主人',
    predicate: '通勤方式',
    object: '骑自行车',
    firstSeen: NOW - 10 * 86400000,
    lastSeen: NOW - 10 * 86400000,
  })
  await store.appendRawSegment({
    id: 'raw_commute',
    kind: 'night',
    tsStart: NOW - HOUR,
    tsEnd: NOW,
    payload: { source: 'session', messages: [{ role: 'user', ts: NOW, text: '我把自行车卖了，以后通勤坐地铁' }] },
  })

  await rt.consolidate('night', NOW)

  const oldFact = store.listFacts({ limit: 20 }).find((f) => f.id === 'fact_bike')
  assert.equal(oldFact.factStatus, 'superseded')
  assert.ok(oldFact.validUntil != null)
  assert.ok(oldFact.supersededBy != null)

  const activeItems = collectMemoryItems(store, { now: NOW })
  assert.ok(!activeItems.some((item) => item.id === 'fact_bike'), '已失效事实不进 L0')
  assert.ok(activeItems.some((item) => item.text.includes('坐地铁')), '新事实进入 L0')
})

test('P1 memory-extract：prompt 包含存量事实且解析 resolutions', () => {
  const segs = [{ id: 'raw_1', kind: 'night', tsStart: 100, tsEnd: 200, payload: { messages: [] } }]
  const existingFacts = [{ id: 'fact_old', subject: '主人', predicate: '住在', object: '市区' }]
  const prompt = buildMemoryPrompt({ segments: segs, existingFacts })
  assert.match(prompt, /存量有效事实/)
  assert.match(prompt, /fact_old/)

  const parsed = parseMemoryExtraction(JSON.stringify({
    items: [{ kind: 'fact', subject: '主人', predicate: '住在', object: '郊区', raw: 'raw_1' }],
    edges: [],
    resolutions: [
      { old_id: 'fact_old', action: 'supersede', new_index: 0, reason: '搬家了' },
      { old_id: 'fact_unknown', action: 'supersede', new_index: 0 },
    ],
  }), { segments: segs, existingFacts })
  assert.equal(parsed.resolutions.length, 1)
  assert.equal(parsed.resolutions[0].oldId, 'fact_old')
  assert.equal(parsed.resolutions[0].newIndex, 0)
})

test('P1 中速混合检索：FTS5 + 2-step PPR 多跳关联 + 双时态过滤', async (t) => {
  const { store } = await setup(t)
  await store.upsertFact({ id: 'f_old', subject: '主人', predicate: '喜欢', object: '喝美式', factStatus: 'superseded', validUntil: NOW - HOUR })
  await store.upsertFact({ id: 'f_now', subject: '主人', predicate: '喜欢', object: '喝拿铁', factStatus: 'active' })
  await store.appendEpisode({ id: 'ep_hop1', tsStart: NOW - HOUR, title: '买咖啡豆', summary: '给拿铁挑了深烘豆' })
  await store.appendEpisode({ id: 'ep_hop2', tsStart: NOW - 2 * HOUR, title: '磨豆机故障', summary: '刀盘卡住了需要清理' })
  await store.appendMemoryEdge({
    id: 'e1',
    fromKind: 'fact',
    fromId: 'f_now',
    relation: 'related_to',
    toKind: 'episode',
    toId: 'ep_hop1',
    confidence: 0.9,
  })
  await store.appendMemoryEdge({
    id: 'e2',
    fromKind: 'episode',
    fromId: 'ep_hop1',
    relation: 'causes',
    toKind: 'episode',
    toId: 'ep_hop2',
    confidence: 0.9,
  })

  const active = await hybridMemorySearch({ store, query: '主人 拿铁', includeHistorical: false })
  assert.ok(active.results.some((r) => r.id === 'f_now'))
  assert.ok(!active.results.some((r) => r.id === 'f_old'), '默认过滤 superseded 事实')
  assert.ok(active.results.some((r) => r.id === 'ep_hop2'), '2-step PPR 应把两跳关联的磨豆机情节带出')

  const hist = await hybridMemorySearch({ store, query: '美式', includeHistorical: true })
  assert.ok(hist.results.some((r) => r.id === 'f_old' && r.status === 'superseded'))
})

test('P1 FSRS 反马太效应：被动曝光只增 exposedStreak，主动使用才提升稳定性', async (t) => {
  const { store, rt } = await setup(t, {
    runner: async () => ({ tokens: 0, outcome: 'ok', text: '我记得显卡散热坏了要换风扇', sessionId: 's1' }),
  })
  await store.upsertFact({ id: 'f_gpu', subject: '电脑', predicate: '故障', object: '显卡散热坏了' })
  await store.upsertFact({ id: 'f_unused', subject: '天气', predicate: '预报', object: '明天有小雨' })
  await store.appendEvent({ id: 'ev1', ts: NOW, kind: 'message', source: 'bili', payload: { text: '显卡散热和天气' } })

  await rt.tick()
  const usedState = store.getMemoryStability('fact', 'f_gpu')
  const unusedState = store.getMemoryStability('fact', 'f_unused')
  assert.ok(usedState != null)
  assert.equal(usedState.exposedStreak, 0, '主动使用后清零曝光连续计数')
  if (unusedState) {
    assert.ok(unusedState.exposedStreak >= 1, '未被使用的条目仅累计曝光计数')
  }
})
