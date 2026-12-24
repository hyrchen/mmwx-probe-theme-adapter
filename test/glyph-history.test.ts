import assert from 'node:assert/strict'
import test from 'node:test'
import { ProbeHistoryBuffer } from '../src/mmwx/history-buffer.js'
import type { ProbePayload, ProbeSeriesPayload, SeriesQuery } from '../src/mmwx/types.js'
import { MonitorDataService } from '../src/monitor/service.js'

interface History {
  metrics: Array<Record<string, number>>
  ping: Array<{ task_id: number; ts: number; latency: number | null; loss?: number }>
  probes: Record<string, string>
  loss: Record<string, number>
  step?: number
}

function fixture(payload: ProbePayload, series: ProbeSeriesPayload, history?: ProbeHistoryBuffer) {
  const calls: SeriesQuery[] = []
  const service = new MonitorDataService({
    fetchProbe: async () => payload,
    fetchSeries: async query => { calls.push(query); return series },
  }, history)
  const id = String(service.snapshot(payload).nodes[0].id)
  return { calls, get: (params: string) => service.getHistory(id, new URLSearchParams(params)) as Promise<History> }
}

test('Glyphscape resources retain real bucket width, socket, process and swap readings across seven days', async () => {
  const t = Math.floor(Date.now() / 1000) - 6 * 86400
  const metric = (value: number) => [{ t, value }]
  const { get, calls } = fixture({ history_days: 7, servers: [{ id: 'node' }] }, {
    bucket_sec: 7200, series: {
      cpu_pct: metric(3.5), mem_used: metric(42), disk_used: metric(123), swap_used: metric(0),
      download_speed: metric(16), upload_speed: metric(4), tcp_connections: metric(13), udp_connections: metric(0), process: metric(27),
    },
  })
  const result = await get('series=metrics&hours=168&points=1440')
  assert.deepEqual(result.metrics, [{ ts: t, cpu: 3.5, mem_used: 42, disk_used: 123, swap_used: 0, net_rx: 16, net_tx: 4, tcp: 13, udp: 0, procs: 27 }])
  assert.equal(result.step, 7200)
  assert.deepEqual(result.ping, [])
  assert.deepEqual(calls, [{ server: '0', range: '7d', metric: 'system' }])
  assert.deepEqual((await get('series=metrics&hours=72')).metrics, [])
  assert.equal(calls[1].range, '3d')
})

test('Glyphscape selects configured carriers by key, leaves missing slots empty and respects loss_pct rather than averaging buckets', async () => {
  const payload: ProbePayload = {
    history_days: 4,
    tri_isp: { enabled: true, targets: [
      { isp: 'telecom', key: 'ct', label: '河北' }, { isp: 'unicom', key: 'cu', label: '北京联通' }, { isp: 'mobile', key: 'cm', label: '上海移动' },
    ] },
    servers: [{ id: 'node', ping: [{ key: 'ct', label: '新名称', current_ms: 33, loss_pct: 0 }] }],
  }
  const now = Math.floor(Date.now() / 1000)
  const history = new ProbeHistoryBuffer()
  history.ingest(payload, new Date((now - 1) * 1000))
  const { get, calls } = fixture(payload, {
    generated_at: now - 7200, bucket_sec: 7200, all_series: [
      { key: 'extra', label: '另一电信', buckets: [{ ms: -1, loss: -1 }, { ms: -1, loss: -1 }, { ms: 8, loss: 0 }] },
      { key: 'ct', label: '旧名称', loss_pct: 0.28, buckets: [{ ms: -1, loss: -1 }, { ms: -1, loss: 100 }, { ms: 31, loss: 0 }] },
      { key: 'cm', label: '移动', buckets: [{ ms: -1, loss: -1 }, { ms: -1, loss: -1 }, { ms: 24, loss: 0 }] },
    ],
  }, history)
  const result = await get('series=ping&hours=168&points=60')
  assert.deepEqual(calls, [{ server: '0', range: '4d', all: '1' }])
  assert.equal(result.step, 7200)
  assert.deepEqual(result.metrics, [])
  assert.equal(result.probes[1], '河北 · 电信')
  assert.equal(result.probes[2], '北京联通')
  assert.equal(result.probes[3], '上海移动')
  assert.equal(Object.keys(result.probes).length, 4)
  assert.equal(result.ping.some(row => row.task_id === 2), false)
  assert.deepEqual(result.ping.filter(row => row.task_id === 1).map(row => row.latency), [null, 31, 33])
  assert.equal(result.loss[1], 0.28)
  assert.equal(result.loss[3], 0)
})

test('Glyphscape falls back to marked probes and deduplicates cold history requests', async () => {
  const { get, calls } = fixture({
    servers: [{ id: 'node', ping: [{ key: 'b', label: 'B', isp: 'mobile', tri_fallback: 1 }] }],
    tri_isp: { enabled: true, targets: [{ key: 'other', isp: 'telecom', label: '电信' }] },
  }, {
    generated_at: Math.floor(Date.now() / 1000), bucket_sec: 300, all_series: [
      { key: 'a', label: 'A', tri_fallback: 2, buckets: [{ ms: 19, loss: 0 }] },
      { key: 'b', label: 'B', buckets: [{ ms: 42, loss: 0 }] },
    ],
  })
  const [result] = await Promise.all([get('series=ping&hours=1'), get('series=ping&hours=1')])
  assert.deepEqual(result.probes, { 1: 'B · 移动', 2: 'A' })
  assert.deepEqual(calls, [{ server: '0', range: '1h', all: '1' }])
})
