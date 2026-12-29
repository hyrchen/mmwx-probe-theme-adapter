import { createHash } from 'node:crypto'
import type { ProbePayload, ProbeServer } from '../mmwx/types.js'
import { serverIdentity } from '../mmwx/identity.js'
import { toKomariNode } from '../komari/mapper.js'
import { formatNodeName, resolveCountry } from '../name-format.js'
import { DEFAULT_ADAPTER_SETTINGS, type NamePart } from '../settings/adapter-settings.js'

export interface MonitorNode {
  id: number
  name: string
  online: boolean
  public: boolean
  metrics: Record<string, number | number[] | undefined> | null
  [key: string]: unknown
}

export function numericId(identity: string): number {
  // 48 位整数在 JS 安全整数范围内；跨启动稳定，不泄露原始 host 或字符串 id。
  return Number.parseInt(createHash('sha256').update(identity).digest('hex').slice(0, 12), 16) + 1
}

function number(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) continue
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function text(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim()
}

function safeHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

// 主题从 adapter 同源读取图标：只接受带内容哈希的 PNG 文件名，统一改写为代理路径。
function providerLogoPath(server: ProbeServer): string | undefined {
  const raw = text(server.provider_logo)
  if (!raw) return undefined
  const pathname = raw.split(/[?#]/, 1)[0]
  const filename = pathname.slice(pathname.lastIndexOf('/') + 1)
  return /^\d{1,10}\.[0-9a-f]{6,64}\.png$/.test(filename) ? `/api/provider-logo/${filename}` : undefined
}

function seconds(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const numeric = number(value)
  const ms = numeric === undefined ? Date.parse(String(value)) : numeric < 1e12 ? numeric * 1000 : numeric
  return Number.isFinite(new Date(ms).getTime()) ? Math.floor(ms / 1000) : undefined
}

// 主控给出的日历日期不应因 RFC3339 时区偏移而跨日。
function calendarDate(value: unknown): string | undefined {
  const date = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})(?:$|T| )/.exec(value)?.[1]
  if (date) {
    const day = new Date(date)
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === date ? date : undefined
  }
  const timestamp = seconds(value)
  return timestamp === undefined ? undefined : new Date(timestamp * 1000).toISOString().slice(0, 10)
}

// 只有相邻月份同一重置日（允许月末截断）才可推断月付流量规则。
function resetDay(start?: string, end?: string): number | undefined {
  if (!start || !end) return undefined
  const [y, m, d] = start.split('-').map(Number)
  const [ey, em, ed] = end.split('-').map(Number)
  if ((ey - y) * 12 + em - m !== 1) return undefined
  const day = Math.max(d, ed)
  const clamped = (year: number, month: number) => Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate())
  return d === clamped(y, m) && ed === clamped(ey, em) ? day : undefined
}

// 与官方 todayTrafficTotal 一致：全体可见节点共用最新一天，不把离线节点的旧日数据加入今日合计。
function latestTrafficDate(servers: ProbeServer[]): string {
  let latest = ''
  for (const server of servers) {
    if (server.hidden) continue
    for (const row of server.daily_traffic ?? []) {
      if (row.date && row.date > latest && calendarDate(row.date) === row.date) latest = row.date
    }
  }
  return latest
}

export function toMonitorNode(
  server: ProbeServer, index: number, updatedAt?: ProbePayload['updatedAt'],
  trafficDate = latestTrafficDate([server]), showPrice = true,
  nameParts: readonly NamePart[] = DEFAULT_ADAPTER_SETTINGS.name_parts,
): MonitorNode {
  const base = toKomariNode(server, index)
  const mode = text(server.traffic_stats_mode, server.traffic_limit_type)
  const trafficMode = ({ both: 'sum', upload: 'up', download: 'down', max: 'max', sum: 'sum', up: 'up', down: 'down' } as Record<string, string>)[mode ?? 'both']
  const periodUp = number(server.traffic_used_up)
  const periodDown = number(server.traffic_used_down)
  const billed = number(server.traffic_used, server.traffic_used_total)
  const hasPeriod = periodUp !== undefined || periodDown !== undefined || billed !== undefined
  let monthTx = hasPeriod ? base.network?.totalUp : undefined
  let monthRx = hasPeriod ? base.network?.totalDown : undefined
  // 仅有调整后的总用量时，仍保证主题聚合结果等于主控计费用量。
  if (billed !== undefined && (periodUp ?? 0) + (periodDown ?? 0) === 0) {
    monthTx = trafficMode === 'down' ? 0 : billed
    monthRx = trafficMode === 'down' ? billed : 0
  }
  // MMWX 的累计计数仅覆盖当前开机周期，不能混用计费周期字段。
  const totalTx = number(server.boot_traffic_up, server.cumulative_up, server.net_total_up, server.totalUpload)
  const totalRx = number(server.boot_traffic_down, server.cumulative_down, server.net_total_down, server.totalDownload)
  const daily = server.daily_traffic?.find(row => row.date === trafficDate)
  const monthStart = calendarDate(server.period_start)
  const renewal = text(server.renewal_cycle)
  const billingCycle = ({
    month: 'monthly', quarter: 'quarterly', half_year: 'semiannual', year: 'yearly',
    two_year: 'biennial', three_year: 'triennial', five_year: '60m', permanent: 'once',
  } as Record<string, string>)[renewal ?? '']
    ?? ({ '-1': 'once', '30': 'monthly', '90': 'quarterly', '180': 'semiannual', '365': 'yearly', '730': 'biennial', '1095': 'triennial', '1825': '60m' } as Record<string, string>)[String(number(server.billing_cycle))]
  // 只有人民币折算价时不能套用原币种，否则主题会二次换汇。
  const original = number(server.price, server.renewal_price)
  const price = original ?? number(server.renewal_price_cny)
  const currency = original === undefined ? 'CNY' : text(server.currency, server.renewal_currency)?.toUpperCase() ?? 'CNY'
  const expiry = calendarDate(server.expired_at ?? server.expires_at)
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const snapshotTime = seconds(updatedAt) ?? Math.floor(now.getTime() / 1000)
  const lastSeen = seconds(server.last_seen) ?? seconds(server.updated_at)
    ?? (server.online === false ? 0 : snapshotTime)
  const country = resolveCountry(server)
  const fallbackName = `Node ${index + 1}`
  const providerName = text(server.provider_name)
  const providerUrl = safeHttpUrl(text(server.provider_url))
  const providerLogo = providerLogoPath(server)
  const name = formatNodeName(nameParts, {
    name: text(server.name) ?? fallbackName,
    fallback: fallbackName,
    country,
    providerName,
  })
  // Glyphscape 直接调用 cpu.toFixed、load.map，并对全站网速求和，不能给这些字段传 undefined。
  const metrics: MonitorNode['metrics'] = server.online === false ? null : {
    cpu: base.cpu ?? 0,
    mem_used: base.ram?.used ?? 0,
    mem_total: base.ram?.total ?? 0,
    disk_used: base.disk?.used ?? 0,
    disk_total: base.disk?.total ?? 0,
    // Monitor 主题要求这些字段为数字；上游缺失时仅在此协议层用 0 占位。
    swap_used: number(server.swap) ?? 0,
    swap_total: number(server.swap_total) ?? 0,
    net_rx: base.network?.down ?? 0,
    net_tx: base.network?.up ?? 0,
    total_rx: totalRx,
    total_tx: totalTx,
    month_rx: monthRx,
    month_tx: monthTx,
    tcp: number(server.tcp_connections),
    udp: number(server.udp_connections),
    procs: number(server.process) ?? 0,
    uptime: number(server.uptime),
    load: [base.load?.load1, base.load?.load5, base.load?.load15].filter((v): v is number => v !== undefined),
  }
  return {
    id: numericId(serverIdentity(server, index)),
    name,
    online: server.online !== false,
    public: server.hidden !== true,
    last_seen: lastSeen,
    last_seen_ago: lastSeen > 0 ? Math.max(0, snapshotTime - lastSeen) : null,
    metrics,
    country: country ?? '',
    group: text(server.group),
    public_remark: text(server.public_remark),
    ...(providerName ? { provider_name: providerName } : {}),
    ...(providerUrl ? { provider_url: providerUrl } : {}),
    ...(providerLogo ? { provider_logo: providerLogo } : {}),
    sort: number(server.weight) ?? index,
    os: text(server.os) ?? '',
    kernel: text(server.kernel_version, server.kernel) ?? '',
    arch: text(server.arch) ?? '',
    virt: text(server.virtualization) ?? (server.in_docker ? 'Docker' : ''),
    cpu_name: text(server.cpu_name, server.cpu_model) ?? '',
    cpu_cores: number(server.cpu_cores, server.cpu_physical_cores, server.cpu_threads) ?? 0,
    mem_total: number(server.mem_total) ?? 0,
    swap_total: number(server.swap_total) ?? 0,
    disk_total: number(server.disk_total) ?? 0,
    price: showPrice ? price : undefined,
    currency: showPrice && price !== undefined ? currency : '',
    billing_cycle: showPrice ? billingCycle : undefined,
    expires_at: expiry ?? null,
    expires_in: expiry ? (Date.parse(expiry) - today) / 86_400_000 : null,
    traffic_base: server.traffic_unit === 'decimal' ? 1000 : 1024,
    traffic_limit: number(server.traffic_limit),
    traffic_mode: trafficMode,
    month_tx: monthTx,
    month_rx: monthRx,
    month_used: billed,
    month_start: monthStart,
    traffic_reset_day: server.traffic_used_scope === 'counter_since_reset' ? undefined : resetDay(monthStart, calendarDate(server.period_end)),
    day_tx: number(daily?.uplink) ?? 0,
    day_rx: number(daily?.downlink) ?? 0,
    total_tx: totalTx,
    total_rx: totalRx,
  }
}

export function toMonitorSnapshot(payload: ProbePayload, nameParts: readonly NamePart[] = DEFAULT_ADAPTER_SETTINGS.name_parts): { nodes: MonitorNode[] } {
  const ids = new Set<number>()
  const trafficDate = latestTrafficDate(payload.servers)
  const nodes = payload.servers.flatMap((server, index) => {
    if (server.hidden === true) return []
    const node = toMonitorNode(server, index, payload.updatedAt, trafficDate, payload.show_price, nameParts)
    if (ids.has(node.id)) throw new Error('MMWX nodes must have distinct id, host or name')
    ids.add(node.id)
    return [node]
  })
  return { nodes }
}
