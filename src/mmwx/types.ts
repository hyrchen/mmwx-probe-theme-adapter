export interface ProbeAppearance {
  theme: string
  color_mode?: 'light' | 'dark' | 'system'
  revision?: string
}

export interface ProbeLicenseBadge {
  name?: string
  display_name?: string
}

export interface ProbeDailyTraffic {
  date?: string | null
  uplink?: number | string | null
  downlink?: number | string | null
  total?: number | string | null
}

export interface ProbeReturnRoute {
  carrier?: 'telecom' | 'unicom' | 'mobile' | string | null
  region?: string | null
  route_type?: string | null
  tested_at?: string | number | null
  name?: string | null
  host?: string | null
  country?: string | null
  latency?: number | string | null
  loss?: number | string | null
}

export interface ProbeConnHistory {
  // 从旧到新，每格 5 分钟；null 代表未采样，不能按零连接处理。
  tcp: (number | null)[]
  udp: (number | null)[]
}

export interface ProbeUnlock {
  service: string
  status: string
  region?: string
  tested_at?: string
}

export interface ProbeForwardChain {
  name: string
  end_to_end_ms: number
  loss_pct: number
  route_hop?: number
  route_policy?: string
  failover_ms?: number
  routes?: Array<{ name: string; via: string[]; latency_ms: number; loss_pct: number; selected: boolean; selected_by?: string[] }>
  groups: Array<{
    name: string
    role: 'entry' | 'mid' | 'exit'
    to_next_ms: number
    loss_pct?: number
    servers: Array<{ name: string; to_next_ms: number; healthy: boolean; loss_pct?: number; route?: string }>
  }>
  bucket_sec: number
  trend: Array<{ ts: number; e2e_ms: number; loss: number }>
  traffic?: {
    days: string[]
    servers: Array<{ name: string; group: string; role: string; daily_gb: number[]; total_gb: number }>
    total_gb: number
  } | null
  availability_24h?: number | null
  jitter_ms?: number | null
  cells?: string
}

export interface ProbePayload {
  enabled?: boolean
  forward?: ProbeForwardChain[]
  show_forward?: boolean
  show_name?: boolean
  block_login?: boolean
  show_price?: boolean
  history_days?: number
  tri_isp?: { enabled?: boolean; targets?: Array<{ isp: string; key: string; label: string }> }
  show_globe?: boolean
  show_daily_trend?: boolean
  show_traffic_hotspots?: boolean
  show_traffic_7d?: boolean
  show_resource_heatmap?: boolean
  show_traffic_quota?: boolean
  show_renewal_timeline?: boolean
  show_health_score?: boolean
  title?: string | null
  logo?: string | null
  icon?: string | null
  appearance?: ProbeAppearance | null
  license_badge?: ProbeLicenseBadge | null
  servers: ProbeServer[]
  updatedAt?: string | number | null
}

export interface ProbeServer {
  id?: string | number
  name?: string | null
  host?: string | null
  cpu_name?: string | null
  cpu_model?: string | null
  virtualization?: string | null
  arch?: string | null
  cpu_cores?: number | string | null
  cpu_physical_cores?: number | string | null
  cpu_threads?: number | string | null
  os?: string | null
  kernel_version?: string | null
  kernel?: string | null
  gpu_name?: string | null
  gpu?: number | string | null
  region?: string | null
  region_country?: string | null
  region_name?: string | null
  region_city?: string | null
  provider_name?: string | null
  provider_url?: string | null
  provider_logo?: string | null
  telecom_paid_peer?: boolean
  in_docker?: boolean
  last_seen?: string | number | null
  conn_history?: ProbeConnHistory
  traffic_unit?: 'binary' | 'decimal' | string | null
  return_routes_v6?: ProbeReturnRoute[] | null
  return_route_hidden?: boolean
  unlocks?: ProbeUnlock[]
  country?: string | null
  revision?: string | null
  online?: boolean | null
  cpu?: number | string | null
  cpu_pct?: number | string | null
  memory?: number | string | null
  mem_used?: number | string | null
  mem_total?: number | string | null
  swap?: number | string | null
  swap_total?: number | string | null
  disk_used?: number | string | null
  disk_total?: number | string | null
  load?: number | string | readonly (number | string | null)[] | null
  loadavg?: string | null
  temp?: number | string | null
  upload?: number | string | null
  upload_speed?: number | string | null
  download?: number | string | null
  download_speed?: number | string | null
  uplink?: number | string | null
  downlink?: number | string | null
  totalUpload?: number | string | null
  totalDownload?: number | string | null
  net_total_up?: number | string | null
  net_total_down?: number | string | null
  trafficPeriod?: string | null
  daily_traffic?: ProbeDailyTraffic[] | null
  traffic_source?: 'xray' | 'system' | string | null
  traffic_used_scope?: 'configured_period' | 'counter_since_reset' | string | null
  traffic_adjustment?: number | string | null
  boot_traffic_up?: number | string | null
  boot_traffic_down?: number | string | null
  boot_traffic_scope?: 'current_boot' | string | null
  cumulative_up?: number | string | null
  cumulative_down?: number | string | null
  cumulative_traffic_scope?: 'current_boot' | string | null
  daily_traffic_scope?: 'configured_period_and_recent_7d' | 'recent_7d' | string | null
  daily_traffic_start?: string | number | null
  daily_traffic_end?: string | number | null
  traffic_stats_mode?: 'both' | 'upload' | 'download' | 'max' | string | null
  traffic_used_up?: number | string | null
  traffic_used_down?: number | string | null
  traffic_used_total?: number | string | null
  traffic_used?: number | string | null
  period_start?: string | number | null
  period_end?: string | number | null
  process?: number | string | null
  // 系统级连接数（**整机**口径，不是代理用户的连接数）。口径由 agent 定：
  // TCP 只数 /proc/net/tcp{,6} 的 ESTABLISHED，UDP 数 /proc/net/udp{,6} 的全部 socket。
  // 老 agent 与非 Linux agent 不上报 → 主控整个省略字段 → 映射层按「省略 > unknown > 0」
  // 兜底，不补 0（0 会与「真的一条连接都没有」混淆）。
  tcp_connections?: number | string | null
  udp_connections?: number | string | null
  uptime?: number | string | null
  weight?: number | string | null
  price?: number | string | null
  billing_cycle?: number | string | null
  auto_renewal?: boolean | null
  currency?: string | null
  expired_at?: string | number | null
  expires_at?: string | number | null
  renewal_price_cny?: number | string | null
  renewal_price?: number | string | null
  renewal_cycle?: 'month' | 'quarter' | 'half_year' | 'year' | 'two_year' | 'three_year' | 'five_year' | 'permanent' | string | null
  renewal_currency?: string
  group?: string | null
  tags?: string | null
  hidden?: boolean | null
  traffic_limit?: number | string | null
  traffic_limit_type?: string | null
  created_at?: string | number | null
  updated_at?: string | number | null
  public_remark?: string | null
  ping?: ProbeBucket[] | null
  return_routes?: ProbeReturnRoute[] | null
  routes?: ProbeReturnRoute[] | null
}

export interface ProbeBucket {
  key?: string | null
  name?: string | null
  label?: string | null
  isp?: string | null
  value?: number | string | null
  loss?: number | string | null
  latency?: number | string | null
  current_ms?: number | string | null
  loss_pct?: number | string | null
  tri_fallback?: number
  buckets?: MmwxProbeSeriesBucket[]
}

export interface SeriesQuery {
  hours?: number | string
  uuid?: string
  server?: number | string
  range?: string
  metric?: string
  all?: number | string
  [key: string]: string | number | boolean | readonly string[] | readonly number[] | undefined
}

export interface ProbeSeriesPayload {
  pings?: ProbePingSeries[]
  systems?: MmwxSystemSeries[]
  success?: boolean
  bucket_sec?: number
  generated_at?: number
  series?: MmwxProbeSeries | MmwxSystemMetricSeries
  all_series?: MmwxProbeSeries[]
}

export interface ProbePingSeries {
  serverId?: string | number
  route?: string | null
  points: ProbeSeriesPoint[]
}

export interface MmwxProbeSeries {
  key?: string | null
  isp?: string | null
  label?: string | null
  current_ms?: number | string | null
  loss_pct?: number | string | null
  tri_fallback?: number
  buckets?: MmwxProbeSeriesBucket[]
}

export interface MmwxProbeSeriesBucket {
  ms?: number | string | null
  loss?: number | string | null
}

export interface MmwxSystemMetricSeries {
  cpu_pct?: MmwxMetricPoint[]
  mem_used?: MmwxMetricPoint[]
  mem_total?: MmwxMetricPoint[]
  swap_used?: MmwxMetricPoint[]
  swap_total?: MmwxMetricPoint[]
  disk_used?: MmwxMetricPoint[]
  disk_total?: MmwxMetricPoint[]
  load1?: MmwxMetricPoint[]
  load5?: MmwxMetricPoint[]
  load15?: MmwxMetricPoint[]
  load?: MmwxMetricPoint[]
  upload_speed?: MmwxMetricPoint[]
  download_speed?: MmwxMetricPoint[]
  traffic_up?: MmwxMetricPoint[]
  traffic_down?: MmwxMetricPoint[]
  cumulative_up?: MmwxMetricPoint[]
  cumulative_down?: MmwxMetricPoint[]
  process?: MmwxMetricPoint[]
  tcp_connections?: MmwxMetricPoint[]
  udp_connections?: MmwxMetricPoint[]
}

export interface MmwxMetricPoint {
  t?: string | number
  timestamp?: string | number
  value?: number | string | null
}

export interface ProbeSeriesPoint {
  timestamp: string | number
  value?: number | string | null
  loss?: number | string | null
}

export interface MmwxSystemSeries {
  serverId?: string | number
  points: MmwxSystemSeriesPoint[]
}

export interface MmwxSystemSeriesPoint {
  timestamp: string | number
  cpu?: number | string | null
  memory?: number | string | null
  load?: number | string | readonly (number | string | null)[] | null
  upload?: number | string | null
  download?: number | string | null
  upload_speed?: number | string | null
  download_speed?: number | string | null
  mem_total?: number | string | null
  swap?: number | string | null
  swap_total?: number | string | null
  disk_used?: number | string | null
  disk_total?: number | string | null
  net_total_up?: number | string | null
  net_total_down?: number | string | null
  cumulative_up?: number | string | null
  cumulative_down?: number | string | null
  traffic_up?: number | string | null
  traffic_down?: number | string | null
  process?: number | string | null
  tcp_connections?: number | string | null
  udp_connections?: number | string | null
}
