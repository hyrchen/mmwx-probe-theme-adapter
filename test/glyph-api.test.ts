import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'node:test'
import { createApiRouter } from '../src/http/api.js'
import { createHttpServer } from '../src/http/server.js'
import { KomariDataService } from '../src/komari/service.js'
import { MmwxClient } from '../src/mmwx/client.js'
import { ProbeStreamRelay } from '../src/mmwx/stream-relay.js'
import type { ProbePayload } from '../src/mmwx/types.js'
import { MonitorDataService } from '../src/monitor/service.js'

test('Glyphscape 登录入口、主控显示策略、公开转发链和服务商图片', async t => {
  const payload: ProbePayload = { history_days: 7, show_price: false, servers: [{ name: 'A', renewal_price: 100 }] }
  const requests: string[] = []
  const upstream = http.createServer((req, res) => {
    requests.push(req.url!)
    if (req.url?.includes('provider-logo')) {
      assert.equal(req.headers['x-mmwx-probe-token'], undefined)
      res.writeHead(200, { 'Content-Type': 'image/png' }).end('png')
    } else {
      assert.equal(req.headers['x-mmwx-probe-token'], 'test-token')
      res.end(JSON.stringify(req.url?.endsWith('probe-forward') ? { enabled: true, chains: [{ name: 'A' }] } : payload))
    }
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { upstream.close() })
  const config = { mmwxOrigin: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, probeToken: 'test-token', themeRepo: 'https://github.com/test/theme', themeRef: 'main', themeGitProxy: '', adminToken: '' }
  const client = new MmwxClient(config)
  const source = { repoUrl: config.themeRepo, ref: 'main', themeShort: 'inkpond', themeSettings: { show_price: true, show_cost: true, scene: 'ghost' } }
  const service = new KomariDataService(client, source)
  const hub = new ProbeStreamRelay(client)
  const monitor = new MonitorDataService(client)
  const api = createApiRouter(service, { monitor, themeShort: 'inkpond', upstream: client })
  const reservation = http.createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = (reservation.address() as { port: number }).port
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  const server = createHttpServer(config, { kind: 'monitor', short: 'inkpond', source, directory: '.', indexPath: 'index.html' }, api, hub, undefined, port, monitor)
  await server.listen()
  t.after(() => server.close())
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' })
  assert.equal((await get('/admin/nodes')).headers.get('location'), '/admin')
  assert.equal((await get('/admin/nodes/1')).status, 404)
  assert.equal((await (await get('/api/me')).json() as { history_days: number }).history_days, 7)
  assert.deepEqual(await (await get('/api/themes/inkpond/config')).json(), { show_price: false, show_cost: false, scene: 'ghost' })
  assert.deepEqual(await (await get('/api/forward')).json(), { enabled: true, chains: [{ name: 'A' }] })
  payload.forward = []
  assert.deepEqual(await (await get('/api/forward')).json(), { enabled: true, chains: [] })
  assert.equal(requests.filter(path => path.endsWith('probe-forward')).length, 1)
  assert.equal((await get('/api/provider-logo/bad.png')).status, 404)
  assert.equal(await (await get('/api/provider-logo/1.abcdef.png')).text(), 'png')
  assert.equal(requests.at(-1), '/api/public/provider-logo/1.abcdef.png')
})

test('Komari 保留长期续费、Docker、离线心跳和 IPv6 回程标签', async () => {
  const service = new KomariDataService({ fetchSeries: async () => ({}), fetchProbe: async () => ({
    servers: [{ name: 'A', in_docker: true, last_seen: '2026-01-01T12:00:00Z', online: false, renewal_cycle: 'three_year', return_routes_v6: [{ carrier: 'mobile', route_type: 'CMIN2' }] }],
  }) })
  const [node] = await service.getNodesInformation()
  assert.equal(node.billing_cycle, 1095)
  assert.equal(node.virtualization, 'Docker')
  assert.equal(Date.parse(node.updated_at!), Date.parse('2026-01-01T12:00:00Z'))
  assert.match(node.tags!, /IPv6 移动 CMIN2/)
})
