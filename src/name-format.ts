import type { ProbeServer } from './mmwx/types.js'
import type { NamePart } from './settings/adapter-settings.js'

// 与 MMWX displayServerName 一致：只把名称开头的两位区域指示符视为旧国旗。
const LEADING_COUNTRY_FLAG = /^\s*[\u{1F1E6}-\u{1F1FF}]{2}\s*/u

export function resolveCountry(server: Pick<ProbeServer, 'region_country' | 'country' | 'region'>): string | undefined {
  for (const value of [server.region_country, server.country, server.region]) {
    if (typeof value !== 'string') continue
    const code = value.trim().toUpperCase()
    if (/^[A-Z]{2}$/.test(code)) return code
  }
  return undefined
}

export function countryFlag(code: string | undefined): string {
  if (!code || !/^[A-Z]{2}$/.test(code)) return ''
  return String.fromCodePoint(...[...code].map(char => 0x1F1E6 + char.charCodeAt(0) - 65))
}

export interface NodeNameContext {
  name: string
  fallback?: string
  country?: string
  providerName?: string
  regionName?: string
  regionCity?: string
  group?: string
  os?: string
  virt?: string
  arch?: string
  tags?: string
  remark?: string
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

// 各协议映射共用同一套字段提取，避免名称片段在 Monitor 与 Komari 之间出现口径差异。
export function serverNameContext(server: ProbeServer, name: string, fallback?: string): NodeNameContext {
  return {
    name,
    fallback,
    country: resolveCountry(server),
    providerName: clean(server.provider_name),
    regionName: clean(server.region_name),
    regionCity: clean(server.region_city),
    group: clean(server.group),
    os: clean(server.os),
    virt: clean(server.virtualization) || (server.in_docker ? 'Docker' : ''),
    arch: clean(server.arch),
    tags: clean(server.tags),
    remark: clean(server.public_remark),
  }
}

export function formatNodeName(parts: readonly NamePart[], context: NodeNameContext): string {
  const country = context.country && /^[A-Z]{2}$/.test(context.country) ? context.country : undefined
  const rawName = context.name.trim()
  const cleanedName = country
    ? rawName.replace(LEADING_COUNTRY_FLAG, '').trim() || context.fallback?.trim() || rawName
    : rawName
  const pieces = parts.flatMap(part => {
    let value: string
    switch (part.type) {
      case 'name': value = cleanedName; break
      case 'flag': value = countryFlag(country); break
      case 'provider': value = clean(context.providerName); break
      case 'region': value = clean(context.regionName); break
      case 'city': value = clean(context.regionCity); break
      case 'group': value = clean(context.group); break
      case 'os': value = clean(context.os); break
      case 'virt': value = clean(context.virt); break
      case 'arch': value = clean(context.arch); break
      case 'tags': value = clean(context.tags); break
      case 'remark': value = clean(context.remark); break
      case 'text': value = part.text; break
    }
    return value ? [value] : []
  })
  return pieces.join(' ').trim() || cleanedName
}
