import type { MmwxMetricPoint, MmwxProbeSeries, MmwxSystemMetricSeries, MmwxSystemSeries, MmwxSystemSeriesPoint, ProbeBucket, ProbePingSeries, ProbePayload, ProbeSeriesPayload, ProbeServer } from '../mmwx/types.js'
import { formatNodeName, resolveCountry } from '../name-format.js'
import { DEFAULT_ADAPTER_SETTINGS, type NamePart } from '../settings/adapter-settings.js'
import type {
  KomariLoad,
  KomariLoadRecord,
  KomariLoadRecords,
  KomariNetwork,
  KomariNode,
  KomariNodeStatus,
  KomariNodeStatusMap,
  KomariPublicNode,
  KomariRecord,
  KomariPingRecord,
  KomariPingRecordTask,
  KomariPingRecords,
  LoadHistory,
  LoadHistoryRecord,
  PingHistory,
  PingTask,
} from './types.js'

function numberOrUndefined(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : undefined
}

function firstFinite(values: readonly unknown[]): number | undefined {
  for (const value of values) {
    const numeric = numberOrUndefined(value)
    if (numeric !== undefined) return numeric
  }
  return undefined
}

function loadAverage(value: ProbeServer['load'] | ProbeServer['loadavg'] | MmwxSystemSeriesPoint['load']): KomariLoad | undefined {
  const load: KomariLoad = {}
  if (Array.isArray(value)) {
    const [load1, load5, load15] = value.map(numberOrUndefined)
    if (load1 !== undefined) load.load1 = load1
    if (load5 !== undefined) load.load5 = load5
    if (load15 !== undefined) load.load15 = load15
  } else if (typeof value === 'string' && value.trim().includes(' ')) {
    const [load1, load5, load15] = value.trim().split(/\s+/).map(numberOrUndefined)
    if (load1 !== undefined) load.load1 = load1
    if (load5 !== undefined) load.load5 = load5
    if (load15 !== undefined) load.load15 = load15
  } else {
    const load1 = numberOrUndefined(value)
    if (load1 !== undefined) load.load1 = load1
  }
  return Object.keys(load).length > 0 ? load : undefined
}

// 妙妙屋主控页面展示的「已用流量」是计费周期用量（traffic_used，已含 traffic_adjustment
// 并按主控统计模式计算），而 Komari 语义的 totalUp/totalDown 是开机累计计数器，两者口径不同。
// 这里把计费用量按统计模式分摊回上下行两个方向，保证主题聚合后的合计与主控显示一致：
// - both（默认）：按 traffic_used_up : traffic_used_down 比例缩放，使 up + down === traffic_used
// - upload / download：计费方向直接取 traffic_used，另一方向保持原始周期用量
// - max：较大方向取 traffic_used（另一方向不超过它），保证 max(up, down) === traffic_used
function periodTrafficUpDown(server: ProbeServer): { up: number; down: number } | undefined {
  const rawUp = numberOrUndefined(server.traffic_used_up)
  const rawDown = numberOrUndefined(server.traffic_used_down)
  const billed = firstFinite([server.traffic_used, server.traffic_used_total])
  if (rawUp === undefined && rawDown === undefined && billed === undefined) return undefined
  const up = rawUp ?? 0
  const down = rawDown ?? 0
  const mode = stringOrDefault(server.traffic_stats_mode, 'both').toLowerCase()
  if (mode === 'upload') return { up: billed ?? up, down }
  if (mode === 'download') return { up, down: billed ?? down }
  if (mode === 'max') {
    if (billed === undefined) return { up, down }
    if (up >= down) return { up: billed, down: Math.min(down, billed) }
    return { up: Math.min(up, billed), down: billed }
  }
  if (billed === undefined) return { up, down }
  const rawSum = up + down
  if (rawSum <= 0) return { up, down }
  const factor = billed / rawSum
  return { up: up * factor, down: down * factor }
}

function network(server: ProbeServer): KomariNetwork | undefined {
  const result: KomariNetwork = {}
  const up = firstFinite([server.upload, server.upload_speed])
  const down = firstFinite([server.download, server.download_speed])
  const periodTraffic = periodTrafficUpDown(server)
  const totalUp = periodTraffic?.up ?? firstFinite([server.totalUpload, server.net_total_up, server.cumulative_up, server.traffic_used_up])
  const totalDown = periodTraffic?.down ?? firstFinite([server.totalDownload, server.net_total_down, server.cumulative_down, server.traffic_used_down])
  const total = numberOrUndefined(server.traffic_used_total)
  const uplink = numberOrUndefined(server.uplink)
  const downlink = numberOrUndefined(server.downlink)
  if (up !== undefined) result.up = up
  if (down !== undefined) result.down = down
  if (totalUp !== undefined) result.totalUp = totalUp
  if (totalDown !== undefined) result.totalDown = totalDown
  if (total !== undefined) result.total = total
  if (uplink !== undefined) result.uplink = uplink
  if (downlink !== undefined) result.downlink = downlink
  return Object.keys(result).length > 0 ? result : undefined
}

function resource(used: unknown, total: unknown): { used?: number; total?: number } | undefined {
  const result: { used?: number; total?: number } = {}
  const usedValue = numberOrUndefined(used)
  const totalValue = numberOrUndefined(total)
  if (usedValue !== undefined) result.used = usedValue
  if (totalValue !== undefined) result.total = totalValue
  return Object.keys(result).length > 0 ? result : undefined
}

function trafficPeriod(server: ProbeServer): string | undefined {
  const explicit = server.trafficPeriod?.trim()
  if (explicit) return explicit
  if (server.period_start && server.period_end) return `${server.period_start}/${server.period_end}`
  return undefined
}

function nodeName(server: ProbeServer, index: number, parts: readonly NamePart[] = DEFAULT_ADAPTER_SETTINGS.name_parts): string {
  const fallback = server.host?.trim() || `MMWX Node ${index + 1}`
  return formatNodeName(parts, {
    name: server.name?.trim() || fallback,
    fallback,
    country: resolveCountry(server),
    providerName: typeof server.provider_name === 'string' ? server.provider_name : undefined,
  })
}

export function toKomariNode(server: ProbeServer, index: number, nameParts: readonly NamePart[] = DEFAULT_ADAPTER_SETTINGS.name_parts): KomariNode {
  const node: KomariNode = {
    uuid: `mmwx-${index}`,
    name: nodeName(server, index, nameParts),
    online: server.online !== false,
  }
  const region = server.region?.trim() || server.country?.trim()
  const cpu = firstFinite([server.cpu, server.cpu_pct])
  const memory = firstFinite([server.memory, server.mem_used])
  const ram = resource(firstFinite([server.memory, server.mem_used]), server.mem_total)
  const disk = resource(server.disk_used, server.disk_total)
  const load = loadAverage(server.load ?? server.loadavg)
  const mappedNetwork = network(server)
  if (region) node.region = region
  if (cpu !== undefined) node.cpu = cpu
  if (memory !== undefined) node.memory = memory
  if (ram) node.ram = ram
  if (disk) node.disk = disk
  if (load) node.load = load
  if (mappedNetwork) node.network = mappedNetwork
  const tags = mergeTags(stringOrUndefined(server.tags), routeTags(server))
  if (tags) node.tags = tags
  const mappedTrafficPeriod = trafficPeriod(server)
  if (mappedTrafficPeriod) node.traffic_period = mappedTrafficPeriod
  return node
}

export function toKomariRecord(server: ProbeServer, index: number, now: Date): KomariRecord {
  const record: KomariRecord = {
    uuid: `mmwx-${index}`,
    online: server.online !== false,
    updated_at: now.toISOString(),
  }
  const cpu = firstFinite([server.cpu, server.cpu_pct])
  const ram = resource(firstFinite([server.memory, server.mem_used]), server.mem_total)
  const disk = resource(server.disk_used, server.disk_total)
  const load = loadAverage(server.load ?? server.loadavg)
  const mappedNetwork = network(server)
  if (cpu !== undefined) record.cpu = { usage: cpu }
  if (ram) record.ram = ram
  if (disk) record.disk = disk
  if (load) record.load = load
  if (mappedNetwork) record.network = mappedNetwork
  return record
}

function bucketValue(bucket: ProbeBucket): number | null {
  return firstFinite([bucket.value, bucket.latency, bucket.current_ms]) ?? null
}

export function toPingHistory(servers: ProbeServer[], now: Date): PingHistory {
  const tasksByName = new Map<string, PingTask>()
  const records = servers.flatMap((server, index) => {
    const client = `mmwx-${index}`
    return (server.ping ?? []).map((bucket) => {
      const name = bucket.name?.trim() || bucket.label?.trim() || bucket.key?.trim() || `Ping ${tasksByName.size + 1}`
      let task = tasksByName.get(name)
      if (!task) {
        task = { id: tasksByName.size + 1, name, clients: [], default_on: true, type: 'icmp', interval: 30 }
        tasksByName.set(name, task)
      }
      if (!task.clients.includes(client)) task.clients.push(client)
      return {
        task_id: task.id,
        time: now.toISOString(),
        value: bucketValue(bucket),
        client,
      }
    })
  })

  return {
    count: records.length,
    records,
    tasks: [...tasksByName.values()],
    basic_info: { clients: servers.map((_, index) => `mmwx-${index}`) },
  }
}

export function toPingSeriesHistory(payload: ProbeSeriesPayload, serverIndexValue = 0): PingHistory {
  if (payload.all_series || payload.series) {
    return toMmwxProbePingHistory(payload, serverIndexValue)
  }
  return toLegacyPingSeriesHistory(payload.pings ?? [])
}

function toLegacyPingSeriesHistory(pings: readonly ProbePingSeries[]): PingHistory {
  const tasksByName = new Map<string, PingTask>()
  const clients = new Set<string>()
  const records = pings.flatMap((series) => {
    const client = `mmwx-${serverIndex(series.serverId)}`
    clients.add(client)
    const name = series.route?.trim() || `Ping ${tasksByName.size + 1}`
    let task = tasksByName.get(name)
    if (!task) {
      task = { id: tasksByName.size + 1, name, clients: [], default_on: true, type: 'icmp', interval: 30 }
      tasksByName.set(name, task)
    }
    if (!task.clients.includes(client)) task.clients.push(client)
    return series.points.map((point) => ({
      task_id: task.id,
      time: new Date(point.timestamp).toISOString(),
      value: firstFinite([point.value]) ?? null,
      loss: firstFinite([point.loss]) ?? null,
      client,
    }))
  }).sort((left, right) => {
    const timeDiff = new Date(left.time).getTime() - new Date(right.time).getTime()
    if (timeDiff !== 0) return timeDiff
    if (left.task_id !== right.task_id) return left.task_id - right.task_id
    return left.client.localeCompare(right.client)
  })

  return {
    count: records.length,
    records,
    tasks: [...tasksByName.values()],
    basic_info: { clients: [...clients].sort() },
  }
}

function toMmwxProbePingHistory(payload: ProbeSeriesPayload, serverIndexValue: number): PingHistory {
  const bucketSec = numberOrUndefined(payload.bucket_sec) ?? 300
  const generatedAt = numberOrUndefined(payload.generated_at) ?? Math.floor(Date.now() / 1000)
  const series = payload.all_series ?? (isProbeSeries(payload.series) ? [payload.series] : [])
  const client = `mmwx-${serverIndexValue}`
  const tasks = series.map((item, index): PingTask => ({
    id: index + 1,
    name: item.label?.trim() || item.key?.trim() || `Ping ${index + 1}`,
    clients: [client],
    default_on: true,
    type: 'icmp',
    interval: 30,
  }))
  const maxBuckets = Math.max(0, ...series.map((item) => item.buckets?.length ?? 0))
  const baseTime = generatedAt - (generatedAt % bucketSec)
  const records = series.flatMap((item, taskIndex) => (item.buckets ?? []).map((bucket, index) => ({
    task_id: taskIndex + 1,
    time: new Date((baseTime - (maxBuckets - 1 - index) * bucketSec) * 1000).toISOString(),
    value: numberOrUndefined(bucket.ms) ?? null,
    loss: numberOrUndefined(bucket.loss) ?? null,
    client,
  }))).sort((left, right) => {
    const timeDiff = new Date(left.time).getTime() - new Date(right.time).getTime()
    if (timeDiff !== 0) return timeDiff
    return left.task_id - right.task_id
  })

  return {
    count: records.length,
    records,
    tasks,
    basic_info: { clients: [client] },
  }
}

function serverIndex(serverId: string | number | undefined): number {
  const numeric = numberOrUndefined(serverId)
  return numeric !== undefined && numeric >= 0 ? Math.trunc(numeric) : 0
}

export function toLoadHistory(series: MmwxSystemSeries): LoadHistory {
  const client = `mmwx-${serverIndex(series.serverId)}`
  const records = series.points
    .map((point): LoadHistoryRecord => {
      const record: LoadHistoryRecord = { client, time: new Date(point.timestamp).toISOString() }
      const cpu = numberOrUndefined(point.cpu)
      const ram = numberOrUndefined(point.memory)
      const load = loadAverage(point.load)?.load1
      const netOut = numberOrUndefined(point.upload)
      const netIn = numberOrUndefined(point.download)
      if (cpu !== undefined) record.cpu = cpu
      if (ram !== undefined) record.ram = ram
      if (load !== undefined) record.load = load
      if (netOut !== undefined) record.net_out = netOut
      if (netIn !== undefined) record.net_in = netIn
      return record
    })
    .sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime())

  return { count: records.length, records }
}

export function toSystemMetricHistory(series: MmwxSystemMetricSeries, serverIndexValue: number): LoadHistory {
  const byTime = new Map<number, LoadHistoryRecord>()
  const applyMetric = (points: readonly MmwxMetricPoint[] | undefined, assign: (record: LoadHistoryRecord, value: number) => void): void => {
    for (const point of points ?? []) {
      const timestamp = metricTimestamp(point)
      const value = numberOrUndefined(point.value)
      if (timestamp === undefined || value === undefined) continue
      const existing = byTime.get(timestamp) ?? { client: `mmwx-${serverIndexValue}`, time: new Date(timestamp * 1000).toISOString() }
      assign(existing, value)
      byTime.set(timestamp, existing)
    }
  }

  applyMetric(series.cpu_pct, (record, value) => { record.cpu = value })
  applyMetric(series.mem_used, (record, value) => { record.ram = value })
  applyMetric(series.load1 ?? series.load, (record, value) => { record.load = value })
  applyMetric(series.mem_total, (record, value) => { record.mem_total = value })
  applyMetric(series.swap_used, (record, value) => { record.swap = value })
  applyMetric(series.swap_total, (record, value) => { record.swap_total = value })
  applyMetric(series.disk_used, (record, value) => { record.disk = value })
  applyMetric(series.disk_total, (record, value) => { record.disk_total = value })
  applyMetric(series.upload_speed, (record, value) => { record.net_out = value })
  applyMetric(series.download_speed, (record, value) => { record.net_in = value })
  applyMetric(series.cumulative_up ?? series.traffic_up, (record, value) => { record.net_total_up = value })
  applyMetric(series.cumulative_down ?? series.traffic_down, (record, value) => { record.net_total_down = value })
  applyMetric(series.process, (record, value) => { record.process = value })
  applyMetric(series.tcp_connections, (record, value) => { record.connections = value })
  applyMetric(series.udp_connections, (record, value) => { record.connections_udp = value })

  const records = [...byTime.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, record]) => record)
  return { count: records.length, records }
}

const NEVER_EXPIRES = '0001-01-01T00:00:00.000Z'

function stringOrDefault(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) return trimmed
  }
  return fallback
}

function stringOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function dateTimeOrDefault(value: unknown, fallback: Date): string {
  if (value === null || value === undefined || value === '') return fallback.toISOString()
  if (typeof value === 'number') {
    const timestamp = value > 1e12 ? value : value * 1000
    return new Date(timestamp).toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return fallback.toISOString()
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) {
      const timestamp = numeric > 1e12 ? numeric : numeric * 1000
      return new Date(timestamp).toISOString()
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return fallback.toISOString()
}

function dateTimeOrUndefined(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  if (typeof value === 'number') {
    const timestamp = value > 1e12 ? value : value * 1000
    return new Date(timestamp).toISOString()
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric)) {
      const timestamp = numeric > 1e12 ? numeric : numeric * 1000
      return new Date(timestamp).toISOString()
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return undefined
}

function regionLabel(server: ProbeServer): string {
  return server.region_country?.trim()
    || server.country?.trim()
    || server.region?.trim()
    || server.region_name?.trim()
    || server.region_city?.trim()
    || ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizePublicRemark(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (isRecord(parsed) && (isRecord(parsed.billingDataMod) || isRecord(parsed.planDataMod))) {
      return trimmed
    }
  } catch {
    // 普通备注不是 JSON 时，按 Nezha 的 planDataMod.extra 兼容格式返回。
  }
  return JSON.stringify({ planDataMod: { extra: trimmed } })
}

function publicRemark(server: ProbeServer): string | undefined {
  return normalizePublicRemark(server.public_remark)
    || normalizePublicRemark(server.provider_name)
    || normalizePublicRemark(server.host)
    || undefined
}

export function toKomariPublicNodes(payload: ProbePayload, nameParts: readonly NamePart[] = DEFAULT_ADAPTER_SETTINGS.name_parts): KomariPublicNode[] {
  return payload.servers.map((server, index) => {
    const node: KomariPublicNode = {
      uuid: `mmwx-${index}`,
      name: nodeName(server, index, nameParts),
      cpu_name: stringOrDefault(server.cpu_name ?? server.cpu_model, 'unknown'),
      virtualization: stringOrDefault(server.virtualization, server.in_docker ? 'Docker' : 'unknown'),
      arch: stringOrDefault(server.arch, 'unknown'),
      cpu_cores: numberOrUndefined(server.cpu_cores) ?? 0,
      os: stringOrDefault(server.os, 'unknown'),
      kernel_version: stringOrDefault(server.kernel_version ?? server.kernel, 'unknown'),
      gpu_name: stringOrDefault(server.gpu_name, 'unknown'),
      region: regionLabel(server),
      mem_total: numberOrUndefined(server.mem_total) ?? 0,
      disk_total: numberOrUndefined(server.disk_total) ?? 0,
      price: payload.show_price === false ? 0 : renewalPrice(server),
      billing_cycle: numberOrUndefined(server.billing_cycle) ?? renewalCycleDays(server.renewal_cycle),
      currency: renewalCurrency(server),
      expired_at: isEmptyDateValue(server.expired_at ?? server.expires_at)
        ? NEVER_EXPIRES
        : dateTimeOrDefault(server.expired_at ?? server.expires_at, new Date(0)),
      traffic_limit: numberOrUndefined(server.traffic_limit) ?? 0,
      traffic_limit_type: trafficLimitType(server),
    }
    const cpuPhysicalCores = numberOrUndefined(server.cpu_physical_cores)
    const swapTotal = numberOrUndefined(server.swap_total)
    const weight = numberOrUndefined(server.weight)
    const autoRenewal = server.auto_renewal === true ? true : undefined
    const group = stringOrUndefined(server.group)
    const tags = mergeTags(stringOrUndefined(server.tags), routeTags(server))
    const hidden = server.hidden === true ? true : undefined
    const createdAt = dateTimeOrUndefined(server.created_at)
    const updatedAt = dateTimeOrUndefined(server.updated_at ?? server.last_seen)
    const remark = publicRemark(server)
    if (cpuPhysicalCores !== undefined) node.cpu_physical_cores = cpuPhysicalCores
    if (swapTotal !== undefined) node.swap_total = swapTotal
    if (weight !== undefined) node.weight = weight
    if (autoRenewal !== undefined) node.auto_renewal = autoRenewal
    if (group !== undefined) node.group = group
    if (tags !== undefined) node.tags = tags
    if (hidden !== undefined) node.hidden = hidden
    if (createdAt !== undefined) node.created_at = createdAt
    if (updatedAt !== undefined) node.updated_at = updatedAt
    if (remark !== undefined) node.public_remark = remark
    return node
  })
}

function renewalCycleDays(cycle: unknown): number {
  const raw = typeof cycle === 'string' ? cycle.trim().toLowerCase() : ''
  switch (raw) {
    case 'month': return 30
    case 'quarter': return 90
    case 'half_year': return 180
    case 'year': return 365
    case 'two_year': return 730
    case 'three_year': return 1095
    case 'five_year': return 1825
    case 'permanent': return -1
    default: return 30
  }
}

function renewalPrice(server: ProbeServer): number {
  const price = firstFinite([server.renewal_price, server.renewal_price_cny, server.price])
  return price === undefined ? 0 : Math.round(price * 100) / 100
}

function renewalCurrency(server: ProbeServer): string {
  const explicit = server.currency?.trim()
  if (explicit) return explicit
  if (numberOrUndefined(server.renewal_price) !== undefined) {
    return currencySymbol(server.renewal_currency)
  }
  if (numberOrUndefined(server.renewal_price_cny) !== undefined) return '¥'
  return '$'
}

function currencySymbol(code: unknown): string {
  const normalized = typeof code === 'string' ? code.trim().toUpperCase() : ''
  const symbols: Record<string, string> = {
    CNY: '¥', USD: '$', HKD: 'HK$', EUR: '€', GBP: '£',
    JPY: '¥', RUB: '₽', CHF: '₣', INR: '₹', VND: '₫', THB: '฿',
    CAD: 'CA$',
  }
  return symbols[normalized] ?? (normalized || '$')
}

const CARRIER_LABELS: Record<string, string> = {
  telecom: '电信',
  unicom: '联通',
  mobile: '移动',
}

const PREMIUM_ROUTES = new Set(['CN2 GIA', 'CTG GIA', '9929', '10099', 'CMIN2'])

function routeTags(server: ProbeServer): string[] {
  if (server.return_route_hidden) return []
  const v4 = server.return_routes ?? server.routes ?? []
  return [...v4, ...(server.return_routes_v6 ?? [])]
    .map((route, index) => {
      const carrier = CARRIER_LABELS[route.carrier ?? ''] ?? route.carrier ?? ''
      const routeType = stringOrUndefined(route.route_type)
      if (!routeType) return undefined
      const label = [index >= v4.length ? 'IPv6' : '', carrier, routeType].filter(Boolean).join(' ')
      const color = PREMIUM_ROUTES.has(routeType.toUpperCase()) ? 'gold' : 'blue'
      return `${label}<${color}>`
    })
    .filter((tag): tag is string => tag !== undefined)
}

function mergeTags(original: string | undefined, extra: string[]): string | undefined {
  const parts: string[] = []
  if (original) parts.push(original)
  for (const tag of extra) {
    if (!parts.includes(tag)) parts.push(tag)
  }
  return parts.length > 0 ? parts.join(';') : undefined
}

function trafficLimitType(server: ProbeServer): string {
  const raw = stringOrDefault(server.traffic_limit_type ?? server.traffic_stats_mode, 'max').toLowerCase()
  if (raw === 'both') return 'sum'
  if (raw === 'upload') return 'up'
  if (raw === 'download') return 'down'
  return raw || 'max'
}

function isEmptyDateValue(value: unknown): boolean {
  return value === null || value === undefined || value === ''
}

export function toKomariNodeStatusMap(payload: ProbePayload, now = new Date()): KomariNodeStatusMap {
  return Object.fromEntries(payload.servers.map((server, index) => [ `mmwx-${index}`, toKomariNodeStatus(server, index, now) ]))
}

export function toKomariNodeStatus(server: ProbeServer, index: number, now = new Date()): KomariNodeStatus {
  const load = loadAverage(server.load ?? server.loadavg)
  const periodTraffic = periodTrafficUpDown(server)
  const status: KomariNodeStatus = {
    client: `mmwx-${index}`,
    time: dateTimeOrDefault(server.updated_at ?? server.last_seen, now),
    cpu: firstFinite([server.cpu, server.cpu_pct]) ?? 0,
    gpu: numberOrUndefined(server.gpu),
    ram: firstFinite([server.memory, server.mem_used]) ?? 0,
    ram_total: numberOrUndefined(server.mem_total) ?? 0,
    swap: numberOrUndefined(server.swap),
    swap_total: numberOrUndefined(server.swap_total),
    load: load?.load1 ?? 0,
    load5: load?.load5 ?? 0,
    load15: load?.load15 ?? 0,
    temp: numberOrUndefined(server.temp),
    disk: numberOrUndefined(server.disk_used) ?? 0,
    disk_total: numberOrUndefined(server.disk_total) ?? 0,
    net_in: firstFinite([server.download, server.download_speed]) ?? 0,
    net_out: firstFinite([server.upload, server.upload_speed]) ?? 0,
    net_total_up: periodTraffic?.up ?? firstFinite([server.net_total_up, server.totalUpload, server.cumulative_up, server.traffic_used_up]) ?? 0,
    net_total_down: periodTraffic?.down ?? firstFinite([server.net_total_down, server.totalDownload, server.cumulative_down, server.traffic_used_down]) ?? 0,
    net_total_out: periodTraffic?.up ?? firstFinite([server.net_total_up, server.totalUpload, server.cumulative_up, server.traffic_used_up]) ?? 0,
    net_total_down_alt: periodTraffic?.down ?? firstFinite([server.net_total_down, server.totalDownload, server.cumulative_down, server.traffic_used_down]) ?? 0,
    process: numberOrUndefined(server.process),
    connections: numberOrUndefined(server.tcp_connections),
    connections_udp: numberOrUndefined(server.udp_connections),
    online: server.online !== false,
    uptime: numberOrUndefined(server.uptime) ?? 0,
  }
  return status
}

export function toKomariRecentStatusRecords(payload: ProbePayload, now = new Date()): KomariNodeStatus[] {
  return payload.servers.map((server, index) => toKomariNodeStatus(server, index, now))
}

function enrichLoadRecord(record: LoadHistoryRecord): KomariLoadRecord {
  return {
    client: record.client,
    time: record.time,
    cpu: record.cpu ?? 0,
    ram: record.ram ?? 0,
    ram_total: record.mem_total ?? 0,
    swap: record.swap,
    swap_total: record.swap_total,
    load: record.load ?? 0,
    disk: record.disk ?? 0,
    disk_total: record.disk_total ?? 0,
    net_in: record.net_in ?? 0,
    net_out: record.net_out ?? 0,
    net_total_up: record.net_total_up ?? 0,
    net_total_down: record.net_total_down ?? 0,
    process: record.process,
    connections: record.connections,
    connections_udp: record.connections_udp,
  }
}

export function toKomariLoadRecords(history: LoadHistory): KomariLoadRecords {
  return {
    count: history.count,
    records: history.records.map(enrichLoadRecord),
    has_gpu_data: false,
    gpu_devices: [],
  }
}

function summarisePingTask(task: PingTask, records: PingHistory['records']): KomariPingRecordTask {
  const taskRecords = records.filter((record) => record.task_id === task.id)
  const values = taskRecords
    .map((record) => record.value)
    .filter((value): value is number => typeof value === 'number' && value >= 0)
  const total = taskRecords.length
  const failed = taskRecords.filter((record) => typeof record.value !== 'number' || record.value < 0).length
  const min = values.length > 0 ? Math.min(...values) : 0
  const max = values.length > 0 ? Math.max(...values) : 0
  const avg = values.length > 0 ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0
  return {
    id: task.id,
    name: task.name,
    type: task.type,
    interval: task.interval,
    default_on: task.default_on,
    total,
    loss: total > 0 ? Math.round((failed / total) * 100) : 0,
    min,
    max,
    avg,
  }
}

export function toKomariPingRecords(history: PingHistory): KomariPingRecords {
  const records: KomariPingRecord[] = history.records.map((record) => ({
    task_id: record.task_id,
    time: record.time,
    value: typeof record.value === 'number' ? record.value : -1,
    client: record.client,
  }))
  return {
    count: history.count,
    records,
    tasks: history.tasks.map((task) => summarisePingTask(task, records)),
    basic_info: history.basic_info,
  }
}

function metricTimestamp(point: MmwxMetricPoint): number | undefined {
  const raw = point.t ?? point.timestamp
  const numeric = numberOrUndefined(raw)
  if (numeric !== undefined) return Math.trunc(numeric)
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return Math.trunc(parsed / 1000)
  }
  return undefined
}

function isProbeSeries(value: unknown): value is MmwxProbeSeries {
  return typeof value === 'object' && value !== null && Array.isArray((value as { buckets?: unknown }).buckets)
}
