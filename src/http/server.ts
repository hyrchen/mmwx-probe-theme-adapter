import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import WebSocket, { WebSocketServer } from 'ws'

import type { AppConfig } from '../config.js'
import { HTTP_PORT } from '../config.js'
import { KomariDataService } from '../komari/service.js'
import type { LoadedTheme } from '../theme/types.js'
import type { ApiRouter } from './api.js'
import { dispatchRpc2, getAdminSessionMe } from './api.js'
import { serveFavicon, serveStatic } from './static.js'
import type { ProbeStreamRelay } from '../mmwx/stream-relay.js'
import { ADAPTER_VERSION } from '../version.js'
import { noopLogger, type Logger } from '../log.js'
import type { MonitorDataService } from '../monitor/service.js'

export interface ServerHandle {
  listen(): Promise<void>
  close(): Promise<void>
}

export function createHttpServer(config: AppConfig, theme: LoadedTheme, api: ApiRouter, hub: ProbeStreamRelay, logger: Logger = noopLogger, listenPort: number = HTTP_PORT, monitor?: MonitorDataService): ServerHandle {
  const snapshotService = new KomariDataService(hub)
  const clientsWss = new WebSocketServer({ noServer: true })
  const streamWss = new WebSocketServer({ noServer: true })
  const clients = new Set<WebSocket>()
  const server = http.createServer(async (request, response) => {
    const startedAt = Date.now()
    const path = new URL(request.url ?? '/', 'http://adapter.local').pathname
    response.once('finish', () => {
      logger.info('HTTP 请求', {
        method: request.method ?? 'GET',
        path,
        status: response.statusCode,
        durationMs: Date.now() - startedAt,
      })
    })
    if (serveHealthcheck(request, response)) return
    if (await api.handle(request, response)) return
    if (serveThemeManifest(theme, request, response)) return
    if (serveAdmin(theme, request, response)) return
    if (await serveFavicon(snapshotService, request, response)) return
    if (await serveStatic(theme.directory, request, response)) return
    return jsonNotFound(response)
  })

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://adapter.local')
    logger.info('WebSocket 请求', { method: request.method ?? 'GET', path: url.pathname })
    if (url.pathname === '/api/ws' && monitor) {
      streamWss.handleUpgrade(request, socket, head, (downstream) => {
        hub.subscribe(downstream, (payload) => monitor.snapshot(payload))
        downstream.on('close', () => hub.unsubscribe(downstream))
        downstream.on('error', () => hub.unsubscribe(downstream))
      })
      return
    }
    if (url.pathname === '/api/rpc2') {
      clientsWss.handleUpgrade(request, socket, head, (ws) => {
        clients.add(ws)
        ws.on('close', () => clients.delete(ws))
        ws.on('message', async (raw) => {
          try {
            const rpc = JSON.parse(raw.toString()) as { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, string | number | boolean | undefined> }
            ws.send(JSON.stringify(await dispatchRpc2(snapshotService, rpc, getAdminSessionMe(request, config.adminToken))))
          } catch {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
          }
        })
      })
      return
    }
    if (url.pathname === '/api/clients') {
      clientsWss.handleUpgrade(request, socket, head, (ws) => {
        clients.add(ws)
        ws.on('close', () => clients.delete(ws))
        ws.on('message', async (raw) => {
          if (raw.toString().trim() !== 'get') return
          const snapshot = await snapshotService.getSnapshot()
          ws.send(JSON.stringify({
            online: snapshot.nodes.some((node) => node.online),
            data: snapshot.nodes,
          }))
        })
      })
      return
    }
    if (url.pathname === '/api/stream') {
      streamWss.handleUpgrade(request, socket, head, (downstream) => {
        hub.subscribe(downstream)
        downstream.on('close', () => hub.unsubscribe(downstream))
        downstream.on('error', () => hub.unsubscribe(downstream))
      })
      return
    }
    socket.destroy()
  })

  return {
    listen: async () => {
      // 测试使用临时端口时只监听回环；生产 8080 保持容器对外监听行为。
      await new Promise<void>((resolve) => server.listen(listenPort, listenPort === HTTP_PORT ? undefined : '127.0.0.1', resolve))
    },
    close: async () => {
      for (const ws of clients) ws.close()
      hub.close()
      await new Promise<void>((resolve) => clientsWss.close(() => resolve()))
      await new Promise<void>((resolve) => streamWss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function serveHealthcheck(request: IncomingMessage, response: ServerResponse): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  const url = new URL(request.url ?? '/', 'http://adapter.local')
  if (url.pathname !== '/ping') return false
  response.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  response.end(request.method === 'HEAD' ? undefined : 'pong')
  return true
}

function serveThemeManifest(theme: LoadedTheme, request: IncomingMessage, response: ServerResponse): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  const url = new URL(request.url ?? '/', 'http://adapter.local')
  const filename = theme.kind === 'monitor' ? 'theme.json' : 'komari-theme.json'
  if (theme.kind === 'monitor') {
    if (url.pathname !== `/themes/${encodeURIComponent(theme.short ?? '')}/${filename}`) return false
  } else if (!/^\/themes\/[^/]+\/komari-theme\.json$/.test(url.pathname)) return false
  if (!theme.manifest) return false
  response.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  response.end(request.method === 'HEAD' ? undefined : JSON.stringify(theme.manifest))
  return true
}

function jsonNotFound(response: ServerResponse): boolean {
  response.writeHead(404, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify({ status: 'error', message: 'not found', data: null }))
  return true
}

function serveAdmin(theme: LoadedTheme, request: IncomingMessage, response: ServerResponse): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false
  const url = new URL(request.url ?? '/', 'http://adapter.local')
  if (url.pathname !== '/admin' && !url.pathname.startsWith('/admin/')) return false
  // Glyphscape 的登录入口指向 Monitor 节点管理页，只转到本地设置，不开放节点管理。
  const monitorLogin = theme.kind === 'monitor' && theme.short === 'inkpond' && /^\/admin\/nodes\/?$/.test(url.pathname)
  if (monitorLogin || url.pathname === '/admin/dashboard' || url.pathname === '/admin/dashboard/') {
    response.writeHead(302, {
      Location: '/admin',
      'Cache-Control': 'no-store',
    })
    response.end()
    return true
  }
  // 仅 /admin 及其尾斜杠形式展示设置页，其余 /admin/* 一律拒绝访问。
  if (url.pathname !== '/admin' && url.pathname !== '/admin/') {
    return jsonNotFound(response)
  }
  const html = adminThemeSettingsHtml(theme)
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  response.end(request.method === 'HEAD' ? undefined : html)
  return true
}

function htmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c')
}

function supportsFrontendThemeManagement(theme: LoadedTheme): boolean {
  const repository = theme.source.repoUrl
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
  if ([
    'stqfdyr/komari-theme-lumina',
    'shanyang242/komari-theme-luminaplus',
    'vaspike/junimo',
  ].includes(repository)) {
    return true
  }
  try {
    return /(?:view=theme-manage|theme-manage)/i.test(readFileSync(theme.indexPath, 'utf8'))
  } catch {
    return false
  }
}

export function adminThemeSettingsHtml(theme: LoadedTheme): string {
  const title = htmlEscape(theme.title ?? theme.short ?? 'Komari Theme')
  const repoUrl = theme.source.repoUrl
  const repoDisplay = repoUrl.replace(/^https:\/\/github\.com\//, '').replace(/\/+$/, '')
  const frontendThemeManagement = supportsFrontendThemeManagement(theme)
  const meta = {
    kind: theme.kind ?? 'komari',
    title: theme.title,
    short: theme.short,
    repoUrl: theme.source.repoUrl,
    ref: theme.source.ref,
    frontendThemeManagement,
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MMWX Probe Theme Adapter Settings</title>
<style>
:root{--bg:#eef2f7;--card:#fff;--ink:#0f172a;--muted:#64748b;--brand:#2563eb;--brand-2:#1d4ed8;--border:#e2e8f0;--accent:#6366f1}
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:linear-gradient(180deg,#eef2f7,#e6ebf3);color:var(--ink);min-height:100vh}
.wrap{max-width:720px;margin:0 auto;padding:40px 20px 64px}
header{margin-bottom:24px}
h1{font-size:24px;font-weight:700;margin:0 0 6px;letter-spacing:-.3px}
.meta{display:flex;flex-wrap:wrap;gap:16px;margin-top:14px;font-size:13px;color:var(--muted)}
.meta b{color:#334155;font-weight:600}
.meta a{color:var(--brand);text-decoration:none;font-weight:500}
.meta a:hover{text-decoration:underline}
.card{background:var(--card);border:1px solid var(--border);border-radius:16px;box-shadow:0 1px 3px rgba(15,23,42,.06),0 8px 24px rgba(15,23,42,.04);overflow:hidden}
.card+.card{margin-top:20px}
.card-head{padding:14px 22px;border-bottom:1px solid var(--border);font-size:15px;font-weight:600;display:flex;align-items:center;gap:8px}
.card-head .dot{width:8px;height:8px;border-radius:50%;background:var(--accent)}
.fields{padding:4px 22px 14px}
.field{padding:10px 0;border-bottom:1px solid #f1f5f9}
.field:last-child{border-bottom:0}
label{display:block;font-weight:600;font-size:14px;margin-bottom:7px}
.hint{font-size:12.5px;color:var(--muted);margin-top:5px;line-height:1.5}
h3{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:#94a3b8;margin:12px 0 4px}
input[type=text],input[type=number],input[type=password],select,textarea{width:100%;padding:9px 12px;border:1px solid var(--border);border-radius:10px;font:inherit;font-size:14px;background:#fbfcfe;color:var(--ink);transition:border-color .15s,box-shadow .15s}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--brand);box-shadow:0 0 0 3px rgba(37,99,235,.15);background:#fff}
textarea{min-height:110px;resize:vertical}
.switch{position:relative;display:inline-block;width:46px;height:26px;flex:none}
.switch input{opacity:0;width:0;height:0}
.slider{position:absolute;cursor:pointer;inset:0;background:#cbd5e1;border-radius:999px;transition:.2s}
.slider:before{content:"";position:absolute;height:20px;width:20px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.2s;box-shadow:0 1px 3px rgba(0,0,0,.2)}
.switch input:checked+.slider{background:var(--brand)}
.switch input:checked+.slider:before{transform:translateX(20px)}
.switch-row{display:flex;align-items:center;justify-content:space-between;gap:16px}
.switch-row label{margin:0}
.actions{padding:16px 22px 20px;text-align:center}
.actions .field{padding:0;border:0;text-align:left;margin-bottom:14px}
.actions .btn+.btn{margin-left:10px}
.btn{display:inline-flex;align-items:center;gap:8px;padding:11px 28px;border:0;border-radius:10px;background:var(--brand);color:#fff;font-weight:600;font-size:14px;cursor:pointer;transition:background .15s,transform .05s}
.btn:hover{background:var(--brand-2)}
.btn:active{transform:translateY(1px)}
.btn:disabled{background:#9ca3af;cursor:not-allowed}
.msg{margin:10px 0 0;font-size:13.5px;font-weight:600}
.msg.ok{color:#059669}.msg.error{color:#dc2626}
.empty{text-align:center;padding:72px 24px;color:#475569}
.empty h2{font-size:20px;margin:0;color:#1e293b}
.empty p{margin:8px 0 0;color:var(--muted);font-size:14px}
.preset-row{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}
.chip-add{border:1px solid var(--border);background:#f8fafc;color:var(--ink);border-radius:999px;padding:7px 12px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;transition:border-color .15s,color .15s,background .15s}
.chip-add:hover{border-color:var(--brand);color:var(--brand);background:#eff6ff}
.add-row{display:flex;gap:8px}
.add-row input{flex:1;min-width:0}
.add-row .btn{padding:9px 16px;flex:none}
.parts{display:flex;flex-wrap:wrap;gap:8px;min-height:44px;padding:8px;border:1px dashed #cbd5e1;border-radius:12px;background:#f8fafc}
.parts-empty{font-size:13px;color:var(--muted);padding:4px 6px}
.part{display:inline-flex;align-items:center;gap:6px;padding:6px 8px 6px 10px;border:1px solid #cbd5e1;border-radius:10px;background:#fff;font-size:13px;font-weight:600;cursor:grab;user-select:none;box-shadow:0 1px 2px rgba(15,23,42,.05)}
.part.dragging{opacity:.45}
.part.drag-over{border-color:var(--brand);box-shadow:0 0 0 3px rgba(37,99,235,.12)}
.part .grip{color:#94a3b8;font-size:12px;letter-spacing:-1px}
.part .part-label{max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.part .part-x{border:0;background:transparent;color:#94a3b8;font-size:16px;line-height:1;cursor:pointer;padding:0 2px;border-radius:6px}
.part .part-x:hover{color:#dc2626;background:#fee2e2}
.preview{border:1px solid var(--border);border-radius:12px;padding:12px 14px;background:#f8fafc}
.preview-card{display:flex;align-items:center;gap:8px;min-height:30px;padding:10px 12px;border:1px solid var(--border);border-radius:10px;background:#fff;font-size:14px;font-weight:700}
.preview-flag{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:18px;padding:0 4px;border-radius:4px;background:#e2e8f0;color:#334155;font-size:10px;font-weight:700;letter-spacing:.4px;flex:none}
.preview-name{min-width:0;overflow-wrap:anywhere}
.preview-raw{margin-top:10px;font-size:12.5px;color:var(--muted);line-height:1.6}
.preview-raw code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;background:#eef2f7;color:#334155;border-radius:6px;padding:2px 6px;white-space:pre-wrap;overflow-wrap:anywhere}
</style>
</head>
<body>
<div class="wrap">
<header>
<h1>MMWX Probe Theme Adapter Settings</h1>
<div class="meta">
<span>版本：<b>${htmlEscape(ADAPTER_VERSION)}</b></span>
<span>当前主题：<b>${title}</b></span>
<span>仓库：<a href="${htmlEscape(repoUrl)}" target="_blank" rel="noreferrer">${htmlEscape(repoDisplay)}</a> @ ${htmlEscape(theme.source.ref)}</span>
</div>
</header>
<div id="app">加载中...</div>
</div>
<script id="theme-meta" type="application/json">${safeJson(meta)}</script>
<script>
const app=document.getElementById("app");
const meta=JSON.parse(document.getElementById("theme-meta").textContent);
const html=(v)=>String(v).replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","'":"&#39;"}[c]));
const label=(v)=>typeof v==="string"?v:v&&typeof v==="object"?(v["zh-CN"]||v.zh||v.en||Object.values(v)[0]||""):"";
const parseOptions=(v)=>Array.isArray(v)?v:String(v||"").split(",").map((x)=>x.trim()).filter(Boolean);
let verified=false;
let nameParts=[{type:"name"}];
let nameSample={name:"🇰🇷 YourIT-ICN",country:"KR",provider:"YourIT",region:"韩国",city:"首尔",group:"IPLC",os:"Debian 12",virt:"KVM",arch:"amd64",tags:"CN2 GIA",remark:"首尔 IPLC 节点"};
let dragIndex=null;
const NAME_PART_LIMIT=20;
const NAME_PART_TYPES=["name","flag","provider","region","city","group","os","virt","arch","tags","remark"];
const NAME_PART_LABELS={name:"节点名称",flag:"国家旗帜",provider:"服务商名称",region:"地区名称",city:"城市",group:"分组",os:"系统",virt:"虚拟化",arch:"架构",tags:"标签",remark:"公开备注"};
async function json(url,init){
 const r=await fetch(url,init);
 const text=await r.text();
 let d=null;
 if(text){try{d=JSON.parse(text)}catch{if(!r.ok)throw new Error("HTTP "+r.status);throw new Error("服务器返回了无效 JSON")}}
 if(!r.ok)throw new Error((d&&d.message)||("HTTP "+r.status));
 return d&&((d.data??d.result)??d);
}
function fieldValue(settings,f){return settings&&Object.prototype.hasOwnProperty.call(settings,f.key)?settings[f.key]:f.default}
function renderField(f,settings){
  if(f.type==="title")return '<h3>'+html(label(f.label??f.name)||"设置")+'</h3>';
 if(f.type==="textbox")return '<p class="hint">'+html(label(f.name)||label(f.help)||"")+'</p>';
 if(!f.key)return "";
  const name=html(label(f.label??f.name)||f.key), help=label(f.help);
 const value=fieldValue(settings,f);
 let control="";
 if(f.type==="switch"||f.type==="boolean"){control='<div class="switch-row"><label>'+name+'</label><label class="switch"><input data-key="'+html(f.key)+'" data-type="switch" type="checkbox" '+(value===true?"checked":"")+'><span class="slider"></span></label></div>'}
 else if(f.type==="select"||f.type==="radio"){control='<label>'+name+'</label><select data-key="'+html(f.key)+'" data-type="value">'+parseOptions(f.options).map((o)=>{const ov=typeof o==="object"?(o.value??o.key??o.label??o.name):o;return '<option value="'+html(ov)+'" '+(String(value)===String(ov)?"selected":"")+'>'+html(typeof o==="object"?label(o.label??o.name)||ov:o)+'</option>'}).join("")+'</select>'}
  else if(f.type==="number"||f.type==="integer"||f.type==="slider"){control='<label>'+name+'</label><input data-key="'+html(f.key)+'" data-type="number" type="number" step="any" '+(f.min!==undefined?'min="'+html(f.min)+'" ':'')+(f.max!==undefined?'max="'+html(f.max)+'" ':'')+'value="'+html(value??0)+'">'}
  else if(meta.kind==="monitor"&&f.type==="text"){control='<label>'+name+'</label><textarea data-key="'+html(f.key)+'" data-type="value">'+html(value??"")+'</textarea>'}
 else if(f.type==="richtext"||f.type==="nodes"||f.type==="pingtasks"){control='<label>'+name+'</label><textarea data-key="'+html(f.key)+'" data-type="'+(f.type==="richtext"?"value":"json")+'">'+html(f.type==="richtext"?(value??""):JSON.stringify(value??[]))+'</textarea>'}
 else{control='<label>'+name+'</label><input type="text" data-key="'+html(f.key)+'" data-type="value" value="'+html(value??"")+'">'}
 return '<div class="field">'+control+(help?'<p class="hint">'+html(help)+'</p>':"")+'</div>';
}
function collect(){
 const out={};
 for(const el of app.querySelectorAll("[data-key]")){
  const key=el.getAttribute("data-key"), type=el.getAttribute("data-type");
  if(type==="switch")out[key]=el.checked;
   else if(type==="number"){if(!el.value.trim()||!el.checkValidity())throw new Error(key+" 的数值不在允许范围内");out[key]=Number(el.value)}
  else if(type==="json"){try{out[key]=JSON.parse(el.value||"[]")}catch{throw new Error(key+" 不是有效 JSON")}}
  else out[key]=el.value;
 }
 return out;
}
function nameCardHtml(){return '<div class="card name-card"><div class="card-head"><span class="dot"></span>节点名称透传</div><div class="fields"><div class="field"><label>组成片段</label><p class="hint" style="margin:-2px 0 10px">选择片段并拖动排序，最终按顺序用空格连接后写入节点 name；点 × 移除。</p><div class="preset-row"><button type="button" class="chip-add" data-add-part="name">+ 节点名称</button><button type="button" class="chip-add" data-add-part="flag">+ 国家旗帜</button><button type="button" class="chip-add" data-add-part="provider">+ 服务商名称</button><button type="button" class="chip-add" data-add-part="region">+ 地区名称</button><button type="button" class="chip-add" data-add-part="city">+ 城市</button><button type="button" class="chip-add" data-add-part="group">+ 分组</button><button type="button" class="chip-add" data-add-part="os">+ 系统</button><button type="button" class="chip-add" data-add-part="virt">+ 虚拟化</button><button type="button" class="chip-add" data-add-part="arch">+ 架构</button><button type="button" class="chip-add" data-add-part="tags">+ 标签</button><button type="button" class="chip-add" data-add-part="remark">+ 公开备注</button></div><div class="add-row"><input id="name-custom-text" type="text" maxlength="64" placeholder="输入自定义文本，例如 · 或前缀"><button type="button" class="btn" id="name-add-text">添加文本</button></div></div><div class="field"><label>片段顺序</label><div class="parts" id="name-parts"></div></div><div class="field"><label>实时示例</label><div class="preview"><div class="preview-card"><span class="preview-flag" id="name-preview-flag">KR</span><span class="preview-name" id="name-preview-text"></span></div><div class="preview-raw">实际传入 name：<code id="name-preview-raw"></code></div></div><p class="hint">示例优先读取主控第一台节点；主题会按节点 country 自绘国旗，若名称里再加「国家旗帜」可能出现重复图标。</p></div></div><div class="actions"><button class="btn" id="save-name" disabled>保存节点名称设置</button><p class="msg" id="name-msg"></p></div></div>'}
function normalizeNameParts(raw){
 const out=[];
 if(Array.isArray(raw)){
  for(const part of raw){
   if(!part||typeof part!=="object"||out.length>=NAME_PART_LIMIT)continue;
   if(NAME_PART_TYPES.indexOf(part.type)>=0)out.push({type:part.type});
   else if(part.type==="text"&&typeof part.text==="string"&&part.text.trim())out.push({type:"text",text:part.text.trim().slice(0,64)});
  }
 }
 return out.length?out:[{type:"name"}];
}
function namePartLabel(part){return part.type==="text"?'文本："'+part.text+'"':(NAME_PART_LABELS[part.type]||part.type)}
function isRegionalIndicator(ch){const cp=ch.codePointAt(0);return cp>=0x1F1E6&&cp<=0x1F1FF}
function cleanServerName(raw,country){
 const name=String(raw||"").trim();
 if(!/^[A-Z]{2}$/.test(country||""))return name;
 const chars=Array.from(name);let i=0;
 while(i<chars.length&&/\\s/.test(chars[i]))i++;
 if(i+1<chars.length&&isRegionalIndicator(chars[i])&&isRegionalIndicator(chars[i+1])){
  i+=2;while(i<chars.length&&/\\s/.test(chars[i]))i++;
  const rest=chars.slice(i).join("").trim();
  if(rest)return rest;
 }
 return name;
}
function flagEmojiFor(country){if(!/^[A-Z]{2}$/.test(country||""))return "";return String.fromCodePoint(0x1F1E6+country.charCodeAt(0)-65,0x1F1E6+country.charCodeAt(1)-65)}
function composeName(parts,sample){
 const country=/^[A-Z]{2}$/.test(sample.country||"")?sample.country:"";
 const clean=cleanServerName(sample.name,country);
 const values=[];
 for(const part of parts){
  let value="";
  if(part.type==="name")value=clean;
  else if(part.type==="flag")value=flagEmojiFor(country);
  else if(part.type==="text")value=String(part.text||"");
  else value=String(sample[part.type]||"").trim();
  if(value)values.push(value);
 }
 return values.join(" ").trim()||clean;
}
async function loadNameSample(){
 try{
  const probe=await json("/api/probe");
  const servers=Array.isArray(probe&&probe.servers)?probe.servers:[];
  const server=servers.find((item)=>item&&item.hidden!==true)||servers[0];
  if(server){
   const country=[server.region_country,server.country,server.region].map((value)=>typeof value==="string"?value.trim().toUpperCase():"").find((value)=>/^[A-Z]{2}$/.test(value))||"";
   const name=(typeof server.name==="string"&&server.name.trim())||(typeof server.host==="string"&&server.host.trim())||"Node 1";
   const textOf=(value)=>typeof value==="string"?value.trim():"";
   return {
    name:name,country:country,
    provider:textOf(server.provider_name),
    region:textOf(server.region_name),
    city:textOf(server.region_city),
    group:textOf(server.group),
    os:textOf(server.os),
    virt:textOf(server.virtualization)||(server.in_docker?"Docker":""),
    arch:textOf(server.arch),
    tags:textOf(server.tags),
    remark:textOf(server.public_remark)
   };
  }
 }catch(e){}
 return {name:"🇰🇷 YourIT-ICN",country:"KR",provider:"YourIT",region:"韩国",city:"首尔",group:"IPLC",os:"Debian 12",virt:"KVM",arch:"amd64",tags:"CN2 GIA",remark:"首尔 IPLC 节点"};
}
function renderNamePreview(){
 const text=composeName(nameParts,nameSample);
 const country=/^[A-Z]{2}$/.test(nameSample.country||"")?nameSample.country:"";
 const flag=document.getElementById("name-preview-flag");
 const preview=document.getElementById("name-preview-text");
 const raw=document.getElementById("name-preview-raw");
 if(flag){flag.textContent=country||"--";flag.style.display=country?"":"none"}
 if(preview)preview.textContent=text;
 if(raw)raw.textContent=text;
}
function renderNameParts(){
 const list=document.getElementById("name-parts");
 if(!list)return;
 if(!nameParts.length)list.innerHTML='<span class="parts-empty">至少保留一项，否则保存时会提示</span>';
 else list.innerHTML=nameParts.map((part,index)=>'<div class="part" draggable="true" data-index="'+index+'"><span class="grip">⋮⋮</span><span class="part-label">'+html(namePartLabel(part))+'</span><button type="button" class="part-x" data-remove="'+index+'" title="移除">×</button></div>').join("");
 for(const el of list.querySelectorAll(".part")){
  el.addEventListener("dragstart",(event)=>{dragIndex=Number(el.getAttribute("data-index"));if(event.dataTransfer){event.dataTransfer.effectAllowed="move";try{event.dataTransfer.setData("text/plain",String(dragIndex))}catch(e){}}el.classList.add("dragging")});
  el.addEventListener("dragend",()=>{dragIndex=null;el.classList.remove("dragging");for(const item of list.querySelectorAll(".part"))item.classList.remove("drag-over")});
  el.addEventListener("dragover",(event)=>{event.preventDefault();if(event.dataTransfer)event.dataTransfer.dropEffect="move";el.classList.add("drag-over")});
  el.addEventListener("dragleave",()=>el.classList.remove("drag-over"));
  el.addEventListener("drop",(event)=>{
   event.preventDefault();
   const to=Number(el.getAttribute("data-index"));
   let from=dragIndex;
   if(from===null&&event.dataTransfer){const raw=event.dataTransfer.getData("text/plain");if(/^\\d+$/.test(raw))from=Number(raw)}
   if(from===null||!Number.isInteger(from)||from<0||from>=nameParts.length||!Number.isInteger(to)||to<0||to>=nameParts.length||from===to){renderNameParts();return}
   const moved=nameParts.splice(from,1)[0];
   nameParts.splice(to,0,moved);
   dragIndex=null;
   renderNameParts();
  });
 }
 for(const button of list.querySelectorAll("[data-remove]")){button.onclick=()=>{nameParts.splice(Number(button.getAttribute("data-remove")),1);renderNameParts()}}
 renderNamePreview();
}
function addNamePart(part,msg){
 if(nameParts.length>=NAME_PART_LIMIT){flash(msg,"error","最多添加 "+NAME_PART_LIMIT+" 个片段");return false}
 nameParts.push(part);renderNameParts();return true;
}
function attachNameEditor(){
 if(!document.getElementById("name-parts"))return;
 const msg=document.getElementById("name-msg");
 for(const button of app.querySelectorAll("[data-add-part]")){
  button.onclick=()=>{const type=button.getAttribute("data-add-part");if(NAME_PART_TYPES.indexOf(type)>=0)addNamePart({type:type},msg)};
 }
 const input=document.getElementById("name-custom-text");
 const addText=()=>{
  const text=(input&&input.value||"").trim();
  if(!text){flash(msg,"error","请输入自定义文本");return}
  if(addNamePart({type:"text",text:text.slice(0,64)},msg)&&input)input.value="";
 };
 const addButton=document.getElementById("name-add-text");
 if(addButton)addButton.onclick=addText;
 if(input)input.onkeydown=(event)=>{if(event.key==="Enter"){event.preventDefault();addText()}};
 const save=document.getElementById("save-name");
 if(save)save.onclick=async()=>{
  try{
   if(!verified)throw new Error("请先验证 ADMIN_TOKEN");
   if(!nameParts.length)throw new Error("至少保留一个名称片段");
   await json("/api/admin/adapter/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name_parts:nameParts})});
   flash(msg,"ok","节点名称设置已保存");
  }catch(e){flash(msg,"error",e.message||e)}
 };
 renderNameParts();
}
async function boot(){
 try{
 const pub=await json("/api/public");
  const theme=meta.kind==="monitor"?meta.short:(pub.theme||meta.short||"current");
  const manifest=await json("/themes/"+encodeURIComponent(theme)+(meta.kind==="monitor"?"/theme.json":"/komari-theme.json")).catch(()=>null);
  const cfg=manifest&&(meta.kind==="monitor"?{type:"managed",data:manifest.config}:manifest.configuration);
 const settings=await json("/api/admin/theme/settings").catch(()=>pub.theme_settings||{});
  const me=await json("/api/me").catch(()=>null);
   verified=Boolean(me&&(me.logged_in||me.authed));
  const adapterSettings=await json("/api/admin/adapter/settings").catch(()=>null);
  nameParts=normalizeNameParts(adapterSettings&&adapterSettings.name_parts);
  nameSample=await loadNameSample();
  if(!cfg){
   app.innerHTML=authCard()+nameCardHtml()+'<div class="card"><div class="empty"><h2>当前主题未声明可配置项</h2>'+(meta.frontendThemeManagement?'<p>当前主题提供前端配置页面，请先完成管理员验证，再访问 <a href="/?view=theme-manage">/?view=theme-manage</a> 进行设置。</p>':"")+'</div></div>';
   attachAuth();
   attachNameEditor();
   return
  }
  const type=String(cfg.type||"managed").toLowerCase();
  if(type==="redirect"){app.innerHTML=authCard()+nameCardHtml()+'<div class="card"><div class="empty"><h2>主题配置使用跳转页面</h2><p><a href="'+html(cfg.data||"#")+'">'+html(cfg.data||"打开")+'</a></p></div></div>';attachAuth();attachNameEditor();return}
  if(type==="raw"){app.innerHTML=authCard()+nameCardHtml()+'<div class="card"><iframe sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" style="width:100%;height:70vh;border:0;display:block" srcdoc="'+html(cfg.data||"")+'"></iframe></div>';attachAuth();attachNameEditor();return}
  const fields=Array.isArray(cfg.data)?cfg.data:[];
  app.innerHTML=authCard()+nameCardHtml()+'<div class="card"><div class="card-head"><span class="dot"></span>主题配置</div><div class="fields">'+fields.map((f)=>renderField(f,settings)).join("")+'</div><div class="actions"><button class="btn" id="save" disabled>保存主题配置</button><p class="msg" id="save-msg"></p></div></div>';
  attachAuth();
  attachSave();
  attachNameEditor();
 }catch(e){app.innerHTML='<div class="card"><div class="empty"><h2>加载失败</h2><p class="msg error">'+html(e.message||e)+'</p></div></div>'}
}
 function authCard(){return '<div class="card"><div class="card-head"><span class="dot"></span>管理员验证</div><div class="actions"><div class="field"><label>ADMIN_TOKEN</label><input id="admin-token" type="password" autocomplete="current-password"></div><button class="btn" id="verify">验证</button><button class="btn" id="logout" disabled>退出登录</button><p class="msg" id="auth-msg"></p></div></div>'}
 function flash(element,className,text){if(!element)return;clearTimeout(element._timer);element.className="msg "+className;element.textContent=text;element._timer=setTimeout(()=>{element.textContent="";element.className="msg"},3000)}
 function updateAuthState(){
  const verify=document.getElementById("verify"), logout=document.getElementById("logout"), save=document.getElementById("save"), saveName=document.getElementById("save-name");
  if(verify)verify.disabled=verified;
  if(logout)logout.disabled=!verified;
  if(save)save.disabled=!verified;
  if(saveName)saveName.disabled=!verified;
 }
 function attachAuth(){
  const button=document.getElementById("verify"), logout=document.getElementById("logout");
  if(!button||!logout){return}
  updateAuthState();
  button.onclick=async()=>{
   const msg=document.getElementById("auth-msg");
   try{
    const token=document.getElementById("admin-token").value.trim();
    if(!token)throw new Error("请输入 ADMIN_TOKEN");
    await json("/api/admin/auth/verify",{method:"POST",headers:{"Authorization":"Bearer "+token}});
    verified=true;
    updateAuthState();
    flash(msg,"ok","验证成功，登录态已建立");
   }catch(e){verified=false;updateAuthState();flash(msg,"error",e.message||e)}
  };
  logout.onclick=async()=>{
   const msg=document.getElementById("auth-msg");
   try{
    await json("/api/admin/auth/logout",{method:"POST"});
    verified=false;
    const token=document.getElementById("admin-token");
    if(token)token.value="";
    updateAuthState();
    flash(msg,"ok","已退出登录");
   }catch(e){flash(msg,"error",e.message||e)}
  };
 }
 function attachSave(){
  const button=document.getElementById("save");
  if(!button)return;
  button.onclick=async()=>{
   const msg=document.getElementById("save-msg");
   try{
    if(!verified)throw new Error("请先验证 ADMIN_TOKEN");
    const body=collect();
    await json("/api/admin/theme/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    flash(msg,"ok","主题配置已保存");
   }catch(e){flash(msg,"error",e.message||e)}
  };
 }
boot();
</script>
</body>
</html>`
}
