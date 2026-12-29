import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createApiRouter } from '../src/http/api.js'
import { KomariDataService } from '../src/komari/service.js'
import { toKomariNode, toKomariPublicNodes } from '../src/komari/mapper.js'
import type { ProbePayload } from '../src/mmwx/types.js'
import { toMonitorNode, toMonitorSnapshot } from '../src/monitor/mapper.js'
import { MonitorDataService } from '../src/monitor/service.js'
import { countryFlag, formatNodeName, resolveCountry } from '../src/name-format.js'
import {
  AdapterSettingsService,
  FileAdapterSettingsStore,
  MAX_NAME_PARTS,
  defaultAdapterSettings,
} from '../src/settings/adapter-settings.js'

test('节点名称片段：清理开头国旗并组合名称、旗帜、服务商与自定义文本', () => {
  assert.equal(formatNodeName([{ type: 'name' }], { name: '🇰🇷 YourIT-ICN', country: 'KR' }), 'YourIT-ICN')
  assert.equal(formatNodeName([{ type: 'name' }], { name: '🇰🇷 YourIT-ICN' }), '🇰🇷 YourIT-ICN')
  assert.equal(formatNodeName([{ type: 'name' }], { name: 'SunnyNAS 🇨🇳', country: 'CN' }), 'SunnyNAS 🇨🇳')
  assert.equal(formatNodeName([{ type: 'flag' }, { type: 'name' }], { name: '🇰🇷 YourIT-ICN', country: 'KR' }), '🇰🇷 YourIT-ICN')
  assert.equal(
    formatNodeName([
      { type: 'text', text: '[' },
      { type: 'provider' },
      { type: 'text', text: ']' },
      { type: 'name' },
      { type: 'flag' },
    ], { name: '🇰🇷 YourIT-ICN', country: 'KR', providerName: 'YourIT' }),
    '[ YourIT ] YourIT-ICN 🇰🇷',
  )
  assert.equal(
    formatNodeName([
      { type: 'flag' }, { type: 'region' }, { type: 'city' }, { type: 'name' },
      { type: 'text', text: '/' }, { type: 'provider' },
      { type: 'text', text: '/' }, { type: 'group' },
    ], {
      name: '🇰🇷 YourIT-ICN', country: 'KR', regionName: '韩国', regionCity: '首尔',
      providerName: 'YourIT', group: 'IPLC',
    }),
    '🇰🇷 韩国 首尔 YourIT-ICN / YourIT / IPLC',
  )
  assert.equal(
    formatNodeName([
      { type: 'os' }, { type: 'virt' }, { type: 'arch' }, { type: 'tags' }, { type: 'remark' },
    ], { name: 'Node', os: 'Debian 12', virt: 'KVM', arch: 'amd64', tags: 'CN2 GIA', remark: '首尔 IPLC 节点' }),
    'Debian 12 KVM amd64 CN2 GIA 首尔 IPLC 节点',
  )
  assert.equal(
    formatNodeName([{ type: 'region' }, { type: 'city' }, { type: 'tags' }, { type: 'remark' }, { type: 'name' }], { name: 'SunnyNAS' }),
    'SunnyNAS',
  )
  assert.equal(formatNodeName([{ type: 'provider' }, { type: 'name' }], { name: 'SunnyNAS', providerName: '  ' }), 'SunnyNAS')
  assert.equal(formatNodeName([{ type: 'flag' }, { type: 'name' }], { name: 'SunnyNAS' }), 'SunnyNAS')
  assert.equal(formatNodeName([{ type: 'name' }], { name: '🇰🇷', fallback: 'Node 1', country: 'KR' }), 'Node 1')
  assert.equal(countryFlag('KR'), '🇰🇷')
  assert.equal(countryFlag(''), '')
  assert.equal(resolveCountry({ region_country: 'invalid', country: 'jp' }), 'JP')
})

test('监控与 Komari 映射都按配置输出名称，默认去掉重复国旗', () => {
  const payload: ProbePayload = {
    servers: [{
      name: '🇰🇷 YourIT-ICN',
      region_country: 'KR',
      provider_name: 'YourIT',
      cpu: 1,
    }],
  }
  assert.equal(toMonitorSnapshot(payload).nodes[0].name, 'YourIT-ICN')
  const custom = [{ type: 'flag' as const }, { type: 'text' as const, text: '·' }, { type: 'name' as const }, { type: 'provider' as const }]
  assert.equal(toMonitorSnapshot(payload, custom).nodes[0].name, '🇰🇷 · YourIT-ICN YourIT')
  assert.equal(toMonitorNode(payload.servers[0], 0, undefined, undefined, true, custom).name, '🇰🇷 · YourIT-ICN YourIT')
  assert.equal(toKomariNode(payload.servers[0], 0).name, 'YourIT-ICN')
  assert.equal(toKomariNode(payload.servers[0], 0, custom).name, '🇰🇷 · YourIT-ICN YourIT')
  assert.equal(toKomariPublicNodes(payload, custom)[0].name, '🇰🇷 · YourIT-ICN YourIT')

  const richPayload: ProbePayload = {
    servers: [{
      name: '🇰🇷 YourIT-ICN', region_country: 'KR', provider_name: 'YourIT',
      region_name: '韩国', region_city: '首尔', group: 'IPLC', os: 'Debian 12',
      virtualization: 'KVM', arch: 'amd64', tags: 'CN2 GIA', public_remark: '首尔 IPLC 节点',
    }],
  }
  const all: Parameters<typeof toMonitorSnapshot>[1] = [
    { type: 'flag' }, { type: 'region' }, { type: 'city' }, { type: 'name' },
    { type: 'provider' }, { type: 'group' }, { type: 'os' }, { type: 'virt' },
    { type: 'arch' }, { type: 'tags' }, { type: 'remark' },
  ]
  const expected = '🇰🇷 韩国 首尔 YourIT-ICN YourIT IPLC Debian 12 KVM amd64 CN2 GIA 首尔 IPLC 节点'
  assert.equal(toMonitorSnapshot(richPayload, all).nodes[0].name, expected)
  assert.equal(toKomariNode(richPayload.servers[0], 0, all).name, expected)
  assert.equal(toKomariPublicNodes(richPayload, all)[0].name, expected)
  // in_docker 在虚拟化缺失时作为 virt 兜底，与 Monitor 的 virt 字段保持一致。
  const docker = { name: 'Docker Node', in_docker: true }
  assert.equal(toMonitorSnapshot({ servers: [docker] }, [{ type: 'virt' }, { type: 'name' }]).nodes[0].name, 'Docker Docker Node')
  assert.equal(toKomariNode(docker, 0, [{ type: 'virt' }, { type: 'name' }]).name, 'Docker Docker Node')
})

test('适配器设置校验、落盘与默认值', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'adapter-name-settings-'))
  try {
    const filePath = path.join(directory, 'adapter-settings.json')
    const store = new FileAdapterSettingsStore(filePath)
    assert.deepEqual(await store.read(), defaultAdapterSettings())
    assert.deepEqual(defaultAdapterSettings(), { name_parts: [{ type: 'name' }] })

    const service = new AdapterSettingsService(store)
    await assert.rejects(service.update({ name_parts: [] }), /至少保留一个名称片段/)
    await assert.rejects(service.update({ name_parts: Array.from({ length: MAX_NAME_PARTS + 1 }, () => ({ type: 'name' })) }), /不能超过/)
    await assert.rejects(service.update({ name_parts: [{ type: 'text', text: '   ' }] }), /不能为空/)
    await assert.rejects(service.update({ name_parts: [{ type: 'text', text: 'x'.repeat(65) }] }), /64/)
    await assert.rejects(service.update({ name_parts: [{ type: 'unknown' }] }), /类型不支持/)
    await assert.rejects(service.update({ name_parts: [{ type: 'name' }, null] }), /格式无效/)
    await assert.rejects(service.update(null), /JSON 对象/)
    assert.deepEqual(service.get(), { name_parts: [{ type: 'name' }] })

    const saved = await service.update({
      name_parts: [{ type: 'flag' }, { type: 'text', text: ' · ' }, { type: 'name' }, { type: 'provider' }],
    })
    const expected = {
      name_parts: [{ type: 'flag' }, { type: 'text', text: '·' }, { type: 'name' }, { type: 'provider' }],
    }
    assert.deepEqual(saved, expected)
    assert.deepEqual(service.get(), expected)
    assert.deepEqual(await store.read(), expected)
    assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), expected)

    assert.deepEqual(await new FileAdapterSettingsStore(filePath).read(), expected)

    const extended = {
      name_parts: [
        { type: 'region' }, { type: 'city' }, { type: 'group' }, { type: 'os' },
        { type: 'virt' }, { type: 'arch' }, { type: 'tags' }, { type: 'remark' },
      ],
    }
    assert.deepEqual(await service.update(extended), extended)
    assert.deepEqual(await store.read(), extended)

    await assert.rejects(
      new FileAdapterSettingsStore(filePath).write({ name_parts: [] } as never),
      /至少保留一个名称片段/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('保存节点名称设置后，Monitor 与 Komari 服务立即生效', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'adapter-name-live-'))
  try {
    const store = new FileAdapterSettingsStore(path.join(directory, 'adapter-settings.json'))
    const settings = new AdapterSettingsService(store)
    const payload: ProbePayload = {
      servers: [{ id: 1, name: '🇰🇷 YourIT-ICN', region_country: 'KR', provider_name: 'YourIT' }],
    }
    const source = { fetchProbe: async () => payload, fetchSeries: async () => ({}) }
    const nameParts = () => settings.nameParts()
    const monitor = new MonitorDataService(source, undefined, nameParts)
    const komari = new KomariDataService(source, undefined, undefined, nameParts)

    assert.equal((await monitor.getSnapshot()).nodes[0].name, 'YourIT-ICN')
    assert.equal((await komari.getNodesInformation())[0].name, 'YourIT-ICN')
    assert.equal((await komari.getSnapshot()).nodes[0].name, 'YourIT-ICN')

    await settings.update({ name_parts: [{ type: 'provider' }, { type: 'name' }] })
    assert.equal((await monitor.getSnapshot()).nodes[0].name, 'YourIT YourIT-ICN')
    assert.equal((await komari.getNodesInformation())[0].name, 'YourIT YourIT-ICN')
    assert.deepEqual((await komari.getNodes()), { 'mmwx-0': (await komari.getNodesInformation())[0] })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('节点名称设置接口要求管理员会话，校验后即时更新 /api/nodes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'adapter-name-api-'))
  const store = new FileAdapterSettingsStore(path.join(directory, 'adapter-settings.json'))
  const adapterSettings = new AdapterSettingsService(store)
  const payload: ProbePayload = {
    updatedAt: '2026-12-29T00:00:00Z',
    servers: [{ id: 1, name: '🇰🇷 YourIT-ICN', region_country: 'KR', provider_name: 'YourIT' }],
  }
  const fakeService = {
    getThemeSettings: async () => ({}),
    getPublicSettings: async () => ({ sitename: 'Test', record_preserve_time: 24 }),
    getMe: async () => ({ logged_in: false }),
  } as unknown as KomariDataService
  const monitor = new MonitorDataService(
    { fetchProbe: async () => payload, fetchSeries: async () => ({}) },
    undefined,
    () => adapterSettings.nameParts(),
  )
  const router = createApiRouter(fakeService, {
    adminToken: 'admin-secret',
    monitor,
    adapterSettings,
  })
  const server = http.createServer((request, response) => {
    void router.handle(request, response)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  try {
    const initial = await fetch(`${base}/api/admin/adapter/settings`)
    assert.equal(initial.status, 200)
    assert.deepEqual(await initial.json(), {
      status: 'success',
      message: 'success',
      data: { name_parts: [{ type: 'name' }] },
    })
    const unauth = await fetch(`${base}/api/admin/adapter/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name_parts: [{ type: 'flag' }] }),
    })
    assert.equal(unauth.status, 401)

    const login = await fetch(`${base}/api/admin/auth/verify`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-secret' },
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const headers = { Cookie: cookie, 'Content-Type': 'application/json' }

    const bad = await fetch(`${base}/api/admin/adapter/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name_parts: [] }),
    })
    assert.equal(bad.status, 400)
    assert.equal((await bad.json() as { status: string }).status, 'error')

    const saved = await fetch(`${base}/api/admin/adapter/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name_parts: [{ type: 'flag' }, { type: 'name' }, { type: 'provider' }] }),
    })
    assert.equal(saved.status, 200)
    assert.deepEqual(await saved.json(), {
      status: 'success',
      message: 'success',
      data: { name_parts: [{ type: 'flag' }, { type: 'name' }, { type: 'provider' }] },
    })
    const nodes = await (await fetch(`${base}/api/nodes`)).json() as { nodes: Array<{ name: string }> }
    assert.equal(nodes.nodes[0].name, '🇰🇷 YourIT-ICN YourIT')
    assert.deepEqual(
      JSON.parse(await readFile(path.join(directory, 'adapter-settings.json'), 'utf8')),
      { name_parts: [{ type: 'flag' }, { type: 'name' }, { type: 'provider' }] },
    )
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})
