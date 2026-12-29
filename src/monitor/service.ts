import { KomariDataService } from '../komari/service.js'
import type { ProbeHistoryBuffer } from '../mmwx/history-buffer.js'
import { serverIdentity } from '../mmwx/identity.js'
import type { ProbeOrigin } from '../mmwx/stream-relay.js'
import type { ProbePayload } from '../mmwx/types.js'
import { DEFAULT_ADAPTER_SETTINGS, type NamePart } from '../settings/adapter-settings.js'
import { numericId, toMonitorSnapshot } from './mapper.js'

export class MonitorDataService {
  private historyService: KomariDataService
  private topology = ''
  private topologyVersion = 0

  public constructor(
    private readonly source: Pick<ProbeOrigin, 'fetchProbe' | 'fetchSeries'> & { readonly topologyRevision?: number },
    private readonly history?: ProbeHistoryBuffer,
    private readonly nameParts: () => readonly NamePart[] = () => DEFAULT_ADAPTER_SETTINGS.name_parts,
  ) {
    this.historyService = new KomariDataService(source, undefined, history, nameParts)
  }

  public snapshot(payload: ProbePayload): ReturnType<typeof toMonitorSnapshot> {
    this.syncTopology(payload)
    return toMonitorSnapshot(payload, this.nameParts())
  }

  public async getSnapshot(): Promise<ReturnType<typeof toMonitorSnapshot>> {
    return this.snapshot(await this.source.fetchProbe())
  }

  private syncTopology(payload: ProbePayload): void {
    const topology = JSON.stringify([this.source.topologyRevision, payload.servers.map((server, index) => [serverIdentity(server, index), server.hidden === true])])
    if (topology === this.topology) return
    // 上游序列按下标查询，重排后不能沿用上一份下标缓存。
    this.historyService = new KomariDataService(this.source, undefined, this.history, this.nameParts)
    this.topology = topology
    this.topologyVersion += 1
  }

  public async getHistory(id: string, params: URLSearchParams): Promise<unknown> {
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) throw httpError(400, 'invalid node id')
    const requested = boundedInteger(params.get('hours'), 24, 1, 168)
    const points = boundedInteger(params.get('points'), 600, 60, 1440)
    const series = params.get('series')
    if (series !== null && series !== 'metrics' && series !== 'ping') throw httpError(400, 'invalid series')
    const payload = await this.source.fetchProbe()
    this.snapshot(payload)
    const index = payload.servers.findIndex((server, index) => server.hidden !== true && numericId(serverIdentity(server, index)) === Number(id))
    if (index < 0) throw httpError(404, 'node not found')
    const topologyVersion = this.topologyVersion
    const service = this.historyService
    const days = Math.min(7, Math.max(1, Math.floor(payload.history_days ?? 1) || 1))
    const hours = Math.min(requested, days * 24)
    const range = hours <= 1 ? '1h' : hours <= 6 ? '6h' : hours <= 24 ? '24h' : `${Math.ceil(hours / 24)}d`
    const query = { uuid: `mmwx-${index}`, hours, range }
    // 同一查询共享 Komari 的在途请求和缓存。保留原始桶宽、线路 key 和整窗丢包率，
    // 同时沿用已有的实时缓冲合并及旧版主控兼容逻辑。
    const [load, ping, systemMeta, pingMeta] = await Promise.all([
      series === 'ping' ? undefined : service.getLoadHistory(query.uuid, query),
      series === 'metrics' ? undefined : service.getPingHistory(query),
      series === 'ping' ? undefined : service.getSeries({ server: String(index), range, metric: 'system' }),
      series === 'metrics' ? undefined : service.getSeries({ server: String(index), range, all: '1' }),
    ])
    const current = await this.source.fetchProbe()
    this.syncTopology(current)
    if (this.topologyVersion !== topologyVersion || current.servers[index]?.hidden === true) throw httpError(503, 'node list changed; retry')
    const now = Date.now() / 1000
    const from = now - hours * 3600
    const inRange = (time: string): boolean => Date.parse(time) / 1000 >= from && Date.parse(time) / 1000 <= now
    const metrics = sample((load?.records ?? []).filter(row => inRange(row.time)).map(row => ({
      ts: Math.floor(Date.parse(row.time) / 1000), cpu: row.cpu, mem_used: row.ram,
      disk_used: row.disk, net_rx: row.net_in, net_tx: row.net_out,
      swap_used: row.swap, tcp: row.connections, udp: row.connections_udp, procs: row.process,
    })), points)
    const probes: Record<string, string> = {}
    const loss: Record<string, number> = {}
    const rows: PingPoint[] = []
    const lines = pingMeta?.all_series ?? (pingMeta?.series && 'buckets' in pingMeta.series ? [pingMeta.series] : [])
    const targets = payload.tri_isp?.enabled ? payload.tri_isp.targets ?? [] : []
    const snapshotLines = payload.servers[index].ping ?? []
    const tasks = (ping?.tasks ?? []).map(task => {
      const line = lines[task.id - 1]
      const snapshot = snapshotLines.find(item => line?.key ? item.key === line.key : (item.label || item.name || item.key) === task.name)
      const key = line?.key || snapshot?.key
      const target = key ? targets.find(item => item.key === key) : undefined
      const name = carrierName(target?.label || task.name, target?.isp || line?.isp || snapshot?.isp)
      return { task, line, key, target, name, fallback: snapshot?.tri_fallback ?? line?.tri_fallback }
    })
    const matched = tasks.some(item => item.target)
    // Glyphscape 按数值 ID 从小到大选每个运营商的第一条；主控指定的代表点优先，
    // 一个都没匹配时再按 tri_fallback 选。其他线路保留供详情和自定义筛选使用。
    if (matched) {
      for (const [i, target] of targets.entries()) {
        if (!tasks.some(item => item.target === target)) probes[i + 1] = carrierName(target.label, target.isp)
      }
    }
    const groups = new Map<string, typeof tasks>()
    for (const item of tasks) {
      // 改名后旧历史与新实时帧在 Komari 中会成为两个任务，按主控 key 合回同一条线。
      const identity = item.key ? `key:${item.key}` : `name:${item.task.name}`
      const group = groups.get(identity)
      if (group) group.push(item)
      else groups.set(identity, [item])
    }
    for (const [identity, group] of groups) {
      const { line, target, name, fallback } = group[0]
      const rank = target ? targets.indexOf(target) + 1 : !matched && fallback ? fallback : 0
      const taskId = rank > 0 && !probes[rank] ? rank : 100 + numericId(`ping:${identity}`)
      probes[taskId] = name
      const mapped: PingPoint[] = []
      for (const row of ping?.records ?? []) {
        if (!group.some(item => item.task.id === row.task_id) || !inRange(row.time)) continue
        const latency = row.value !== null && row.value >= 0 ? row.value : null
        const pct = percentage(row.loss)
        // 妙妙屋用 ms=-1,loss=-1 标记空桶；只有实际失败才是 Monitor 的 null 超时。
        if (latency === null && pct === undefined && (row.loss != null || row.value === null)) continue
        mapped.push({ task_id: taskId, ts: Math.floor(Date.parse(row.time) / 1000), latency, loss: pct ?? (latency === null ? 100 : undefined) })
      }
      const total = percentage(line?.loss_pct)
      // 各桶样本数不同，整窗优先使用主控统计；短于上游窗口时只汇总实际返回范围。
      if (total !== undefined && (range === `${hours}h` || hours === Number.parseInt(range) * 24 && range.endsWith('d'))) {
        loss[taskId] = total
      } else {
        const known = mapped.filter(row => row.loss !== undefined)
        if (known.length) loss[taskId] = known.reduce((sum, row) => sum + row.loss!, 0) / known.length
      }
      rows.push(...sample(mapped, points))
    }
    const step = systemMeta?.bucket_sec ?? pingMeta?.bucket_sec
    return { metrics, ping: rows, probes, loss, ...(step && step > 0 ? { step } : {}) }
  }
}

type PingPoint = { task_id: number; ts: number; latency: number | null; loss?: number }

function percentage(raw: number | string | null | undefined): number | undefined {
  if (raw == null || raw === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.min(100, value) : undefined
}

function carrierName(name: string, isp?: string | null): string {
  const carrier = isp === 'telecom' ? '电信' : isp === 'unicom' ? '联通' : isp === 'mobile' ? '移动' : undefined
  return carrier && !name.includes(carrier) ? `${name} · ${carrier}` : name
}

function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode })
}

function boundedInteger(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null) return fallback
  const value = Number(raw)
  if (!raw.trim() || !Number.isFinite(value) || value <= 0) throw httpError(400, 'invalid history query')
  return Math.max(min, Math.min(max, Math.floor(value)))
}

// 仅抽取真实样本，保留首尾；不补点或伪造桶内峰值。
function sample<T>(rows: T[], points: number): T[] {
  if (rows.length <= points) return rows
  return Array.from({ length: points }, (_, i) => rows[Math.round(i * (rows.length - 1) / (points - 1))])
}
