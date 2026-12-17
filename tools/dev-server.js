#!/usr/bin/env node
/* ==========================================================================
   本地调试服务器（仅开发用）
   ---------------------------------------------------------------------------
   本地没有 Cloudflare 运行时，这里用 Node 复刻 Worker 的两条逻辑：
   /p 抓取代理、/api/img 封面代理，其余请求当静态文件返回。
   用法：node tools/dev-server.js  然后打开 http://127.0.0.1:5199
   ========================================================================== */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 5199);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const SYNC_FILE = path.join(__dirname, '..', 'data', 'sync-dev.json');
const SYNC_LIMIT = 20 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, Object.assign({ 'access-control-allow-origin': '*' }, headers));
  res.end(body);
}

async function proxy(req, res, url) {
  const target = req.method === 'POST' ? (req.headers['x-target'] || '') : (url.searchParams.get('u') || '');
  let u;
  try { u = new URL(target); } catch (e) { return send(res, 400, 'bad target'); }
  if (!/^http(s)?:/.test(u.protocol)) return send(res, 400, 'bad target');

  const headers = {
    'user-agent': UA,
    referer: url.searchParams.get('r') || u.origin + '/',
    accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9'
  };
  let body;
  if (req.method === 'POST') {
    headers['content-type'] = req.headers['x-target-type'] || 'application/x-www-form-urlencoded';
    body = await readBody(req);
  }
  try {
    const up = await fetch(u.toString(), { method: req.method, headers, body, redirect: 'follow' });
    const buf = Buffer.from(await up.arrayBuffer());
    send(res, up.status, buf, {
      'content-type': up.headers.get('content-type') || 'text/html; charset=utf-8',
      'x-final-url': up.url || u.toString(),
      'cache-control': 'no-store'
    });
  } catch (e) {
    send(res, 502, 'proxy error: ' + e.message);
  }
}

async function image(res, url) {
  const target = url.searchParams.get('u');
  let u;
  try { u = new URL(target); } catch (e) { return send(res, 400, 'bad target'); }
  try {
    const up = await fetch(u.toString(), { headers: { 'user-agent': UA, referer: u.origin + '/', accept: 'image/*' } });
    if (!up.ok) return send(res, 404, '');
    const buf = Buffer.from(await up.arrayBuffer());
    send(res, 200, buf, { 'content-type': up.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=86400' });
  } catch (e) { send(res, 502, ''); }
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > SYNC_LIMIT + 1024) { req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/* 云同步：和 worker/index.js 同一套接口，落盘到 data/sync-dev.json 模拟 KV */
function syncStore() {
  try { return JSON.parse(fs.readFileSync(SYNC_FILE, 'utf8')); } catch (e) { return {}; }
}
function syncSave(v) {
  fs.mkdirSync(path.dirname(SYNC_FILE), { recursive: true });
  fs.writeFileSync(SYNC_FILE, JSON.stringify(v));
}
async function sync(req, res, url) {
  const j = (o, s = 200) => send(res, s, JSON.stringify(o), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  if (req.method === 'OPTIONS') {
    return send(res, 204, '', { 'access-control-allow-methods': 'GET,PUT,DELETE,OPTIONS', 'access-control-allow-headers': 'x-sync-code,content-type' });
  }
  const code = String(req.headers['x-sync-code'] || '').trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(code)) return j({ error: 'bad-code', message: '同步码 4-64 位，只能用字母、数字、下划线、短横线' }, 400);
  const sub = url.pathname.replace(/^\/api\/sync\/?/, '');
  const db = syncStore();
  const k = s => `u:${code}:${s}`;

  if (!sub || sub === 'meta') return j(db[k('index')] || { updatedAt: 0, books: {} });

  if (sub === 'state') {
    if (req.method === 'GET') return j(db[k('state')] || { updatedAt: 0, data: null });
    if (req.method === 'PUT') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      db[k('state')] = body; syncSave(db);
      return j({ ok: true, updatedAt: body.updatedAt || Date.now() });
    }
    return j({ error: 'method' }, 405);
  }

  if (sub === 'space') {
    if (req.method !== 'DELETE') return j({ error: 'method' }, 405);
    const pre = `u:${code}:`;
    let deleted = 0;
    const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 500);
    for (const bid of ids) {
      if (!/^[A-Za-z0-9_-]{3,80}$/.test(bid)) continue;
      if (db[pre + 'book:' + bid] !== undefined) { delete db[pre + 'book:' + bid]; deleted++; }
    }
    for (const k of [pre + 'index', pre + 'state']) if (db[k] !== undefined) { delete db[k]; deleted++; }
    for (const k of Object.keys(db)) if (k.startsWith(pre)) { delete db[k]; deleted++; }
    syncSave(db);
    const left = Object.keys(db).filter(k => k.startsWith(pre)).length;
    return j({ ok: true, deleted, left });
  }

  if (sub === 'book') {
    const id = url.searchParams.get('id') || '';
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(id)) return j({ error: 'bad-id' }, 400);
    if (req.method === 'GET') {
      const v = db[k('book:' + id)];
      if (!v) return j({ error: 'not-found' }, 404);
      return send(res, 200, JSON.stringify(v), { 'content-type': 'application/json; charset=utf-8' });
    }
    if (req.method === 'PUT') {
      const raw = (await readBody(req)).toString('utf8');
      if (raw.length > SYNC_LIMIT) return j({ error: 'too-large', message: '这一份数据超过 20MB' }, 413);
      const body = JSON.parse(raw || '{}');
      db[k('book:' + id)] = body;
      const idx = db[k('index')] || { books: {} };
      idx.books = idx.books || {};
      idx.books[id] = { title: body.title || '', author: body.author || '', chapters: (body.chapters || []).length, chars: Number(body.chars || 0), updatedAt: body.updatedAt || Date.now() };
      idx.updatedAt = Date.now();
      db[k('index')] = idx; syncSave(db);
      return j({ ok: true, chapters: idx.books[id].chapters });
    }
    if (req.method === 'DELETE') {
      delete db[k('book:' + id)];
      const idx = db[k('index')] || { books: {} };
      if (idx.books) delete idx.books[id];
      idx.updatedAt = Date.now();
      db[k('index')] = idx; syncSave(db);
      return j({ ok: true });
    }
    return j({ error: 'method' }, 405);
  }
  return j({ error: 'not-found' }, 404);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/p') return proxy(req, res, url);
  if (url.pathname === '/api/img') return image(res, url);
  if (url.pathname.startsWith('/api/sync')) return sync(req, res, url);

  const file = path.join(ROOT, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
  if (!file.startsWith(ROOT)) return send(res, 403, 'forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'not found');
    send(res, 200, buf, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  });
}).listen(PORT, () => console.log('dev server: http://127.0.0.1:' + PORT));
