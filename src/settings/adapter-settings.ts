import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type BuiltinNamePartType =
  | 'name'
  | 'flag'
  | 'provider'
  | 'region'
  | 'city'
  | 'group'
  | 'os'
  | 'virt'
  | 'arch'
  | 'tags'
  | 'remark'

export type NamePart =
  | { type: BuiltinNamePartType }
  | { type: 'text'; text: string }

const BUILTIN_NAME_PART_TYPES = new Set<string>([
  'name', 'flag', 'provider', 'region', 'city', 'group', 'os', 'virt', 'arch', 'tags', 'remark',
])

export interface AdapterSettings {
  name_parts: NamePart[]
}

export const MAX_NAME_PARTS = 20
export const MAX_NAME_TEXT_LENGTH = 64
export const DEFAULT_ADAPTER_SETTINGS: AdapterSettings = { name_parts: [{ type: 'name' }] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 })
}

export function normalizeAdapterSettings(input: unknown): AdapterSettings {
  if (!isRecord(input)) throw invalid('设置必须是 JSON 对象')
  const rawParts = input.name_parts
  if (!Array.isArray(rawParts)) throw invalid('name_parts 必须是数组')
  if (rawParts.length < 1) throw invalid('至少保留一个名称片段')
  if (rawParts.length > MAX_NAME_PARTS) throw invalid(`名称片段不能超过 ${MAX_NAME_PARTS} 个`)
  const parts = rawParts.map((item, index): NamePart => {
    if (!isRecord(item) || typeof item.type !== 'string') throw invalid(`第 ${index + 1} 个片段格式无效`)
    if (BUILTIN_NAME_PART_TYPES.has(item.type)) return { type: item.type as BuiltinNamePartType }
    if (item.type === 'text') {
      if (typeof item.text !== 'string') throw invalid(`第 ${index + 1} 个文本片段缺少文本`)
      const text = item.text.trim()
      if (!text) throw invalid(`第 ${index + 1} 个文本片段不能为空`)
      if (text.length > MAX_NAME_TEXT_LENGTH) throw invalid(`自定义文本不能超过 ${MAX_NAME_TEXT_LENGTH} 个字符`)
      return { type: 'text', text }
    }
    throw invalid(`第 ${index + 1} 个片段类型不支持`)
  })
  return { name_parts: parts }
}

export function defaultAdapterSettings(): AdapterSettings {
  return { name_parts: [{ type: 'name' }] }
}

export class FileAdapterSettingsStore {
  public constructor(private readonly filePath: string) {}

  public async read(): Promise<AdapterSettings> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultAdapterSettings()
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('adapter settings file must be valid JSON')
    }
    return normalizeAdapterSettings(parsed)
  }

  public async write(settings: AdapterSettings): Promise<void> {
    const normalized = normalizeAdapterSettings(settings)
    await mkdir(path.dirname(this.filePath), { recursive: true })
    await writeFile(this.filePath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  }
}

export class AdapterSettingsService {
  private settings: AdapterSettings

  public constructor(private readonly store: FileAdapterSettingsStore, initial: AdapterSettings = DEFAULT_ADAPTER_SETTINGS) {
    this.settings = normalizeAdapterSettings(initial)
  }

  public get(): AdapterSettings {
    return { name_parts: this.settings.name_parts.map(part => ({ ...part })) }
  }

  public nameParts(): readonly NamePart[] {
    return this.settings.name_parts
  }

  public async update(input: unknown): Promise<AdapterSettings> {
    const next = normalizeAdapterSettings(input)
    await this.store.write(next)
    this.settings = next
    return this.get()
  }
}
