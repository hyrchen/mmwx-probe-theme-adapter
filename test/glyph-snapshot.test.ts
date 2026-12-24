import assert from 'node:assert/strict'
import { test } from 'node:test'
import { toMonitorNode, toMonitorSnapshot } from '../src/monitor/mapper.js'

test('Glyphscape：缺省字段经过 JSON 序列化后仍可供概览、地图、表格和详情调用', () => {
  const { nodes } = toMonitorSnapshot({ servers: [
    { name: 'A', cpu_threads: 2, in_docker: true, public_remark: '  测试  ', host: 'private.example' },
    { name: 'B', region_country: 'invalid', country: 'jp', loadavg: '0.1 0.2 0.3', cpu_pct: 7.5 },
  ] })
  const [a, b] = JSON.parse(JSON.stringify(nodes))
  assert.equal(a.country.toUpperCase(), '')
  assert.equal(a.currency.toUpperCase(), '')
  assert.equal(a.metrics.cpu.toFixed(1), '0.0')
  assert.deepEqual(a.metrics.load.map(Number), [])
  assert.equal(a.metrics.net_rx + a.metrics.net_tx, 0)
  assert.equal(a.virt, 'Docker')
  assert.equal(a.cpu_cores, 2)
  assert.equal(a.public_remark, '测试')
  assert.equal(a.metrics.tcp, undefined)
  assert.equal(b.country, 'JP')
  assert.deepEqual(b.metrics.load, [0.1, 0.2, 0.3])
  assert.equal(b.metrics.cpu, 7.5)
  assert.deepEqual([a.sort, b.sort], [0, 1])
  assert.doesNotMatch(JSON.stringify(nodes), /private\.example/)
})

test('Glyphscape：使用离线心跳计算离线时长，不能用快照时间伪造最后心跳', () => {
  const { nodes: [seen, never] } = toMonitorSnapshot({ updatedAt: '2026-12-01T00:01:00Z', servers: [
    { name: 'A', online: false, last_seen: '2026-12-01T08:00:00+08:00', mem_total: 123 },
    { name: 'B', online: false },
  ] })
  assert.equal(seen.last_seen, Date.parse('2026-12-01T00:00:00Z') / 1000)
  assert.equal(seen.last_seen_ago, 60)
  assert.equal(seen.metrics, null)
  assert.equal(seen.mem_total, 123)
  assert.equal(never.last_seen, 0)
  assert.equal(never.last_seen_ago, null)
})

test('Glyphscape：按可见节点中最新日期统计今日流量，区分流量进制、计费和开机累计', () => {
  const { nodes: [a, b] } = toMonitorSnapshot({ servers: [
    { name: 'A', traffic_unit: 'decimal', traffic_stats_mode: 'max', traffic_used: 90,
      traffic_used_up: 80, traffic_used_down: 30, boot_traffic_up: 130, cumulative_up: 129,
      boot_traffic_down: 120, cumulative_down: 119, daily_traffic: [
        { date: '2026-12-02', uplink: '23', downlink: 45 }, { date: '2026-12-01', uplink: 11, downlink: 14 },
      ] },
    { name: 'B', daily_traffic: [{ date: '2026-12-01', uplink: 1, downlink: 2 }] },
    { name: 'C', hidden: true, daily_traffic: [{ date: '2026-12-03', uplink: 3, downlink: 4 }] },
  ] })
  assert.deepEqual([a.day_tx, a.day_rx, b.day_tx, b.day_rx], [23, 45, 0, 0])
  assert.deepEqual([a.traffic_base, b.traffic_base], [1000, 1024])
  assert.deepEqual([a.traffic_mode, a.month_used, a.total_tx, a.total_rx], ['max', 90, 130, 120])
})

test('Glyphscape：只对可确定的月周期输出重置规则，保留月末和当地日期', () => {
  const monthly = toMonitorNode({ period_start: '2026-02-28T00:00:00+08:00', period_end: '2026-03-31' }, 0)
  assert.equal(monthly.month_start, '2026-02-28')
  assert.equal(monthly.traffic_reset_day, 31)
  assert.equal(toMonitorNode({ period_start: '2026-01-10', period_end: '2026-04-10' }, 0).traffic_reset_day, undefined)
  assert.equal(toMonitorNode({ period_start: '2026-01-10', period_end: '2026-02-12' }, 0).traffic_reset_day, undefined)
  assert.equal(toMonitorNode({ period_start: '2026-02-30', expires_at: '2026-02-30' }, 0).expires_at, null)
})

test('Glyphscape：多年、永久、原币与仅人民币折算价，不重复换汇并遵守隐藏价格开关', () => {
  const cycles = ['month', 'quarter', 'half_year', 'year', 'two_year', 'three_year', 'five_year', 'permanent']
  assert.deepEqual(cycles.map(renewal_cycle => toMonitorNode({ renewal_cycle }, 0).billing_cycle),
    ['monthly', 'quarterly', 'semiannual', 'yearly', 'biennial', 'triennial', '60m', 'once'])
  const server = { renewal_price: 12, renewal_currency: 'usd', renewal_price_cny: 84, renewal_cycle: 'year', expires_at: '2026-06-01T00:00:00+08:00' }
  const original = toMonitorNode(server, 0)
  assert.deepEqual([original.price, original.currency, original.expires_at], [12, 'USD', '2026-06-01'])
  const converted = toMonitorNode({ ...server, renewal_price: null }, 0)
  assert.deepEqual([converted.price, converted.currency], [84, 'CNY'])
  assert.equal(toMonitorNode({ renewal_price: 12 }, 0).currency, 'CNY')
  const hidden = toMonitorSnapshot({ show_price: false, servers: [{ ...server, name: 'A' }] }).nodes[0]
  assert.deepEqual([hidden.price, hidden.currency, hidden.billing_cycle], [undefined, '', undefined])
})
