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
}

export function formatNodeName(parts: readonly NamePart[], context: NodeNameContext): string {
  const country = context.country && /^[A-Z]{2}$/.test(context.country) ? context.country : undefined
  const rawName = context.name.trim()
  const cleanedName = country
    ? rawName.replace(LEADING_COUNTRY_FLAG, '').trim() || context.fallback?.trim() || rawName
    : rawName
  const pieces = parts.flatMap(part => {
    const value = part.type === 'name' ? cleanedName
      : part.type === 'flag' ? countryFlag(country)
      : part.type === 'provider' ? context.providerName?.trim() ?? ''
      : part.text
    return value ? [value] : []
  })
  return pieces.join(' ').trim() || cleanedName
}
