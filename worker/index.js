/* ==========================================================================
   愉阅 · Cloudflare Worker
   ---------------------------------------------------------------------------
   职责三件，规则引擎仍然跑在浏览器里（见 public/engine.js）：
     1. /p      抓取代理：给第三方站点补 UA / Referer，把原始字节透传回来
                GET  /p?u=<目标URL>&r=<Referer>
                POST /p?r=<Referer>  目标地址放在请求头 x-target
     2. /api/img 封面代理：按图片域名补 Referer，绕开防盗链
     3. /api/sync 云同步：本地 TXT 与阅读进度存 KV（绑定 YUYUE_SYNC）
                以请求头 x-sync-code 作为同步码，所有键按同步码隔离
   其余请求全部交给静态资源（wrangler 的 assets 绑定）。
   ========================================================================== */
export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === '/p') return proxyPage(req, url);
    if (url.pathname === '/api/img') return proxyImage(url);
    if (url.pathname.startsWith('/api/sync')) return handleSync(req, url, env);
    return env.ASSETS.fetch(req);
  }
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const SYNC_LIMIT = 20 * 1024 * 1024;

/* 只代理公网 http(s)，避免被当成内网探测工具 */
function safeTarget(raw) {
  let u;
  try { u = new URL(raw); } catch (e) { return null; }
  if (!/^http(s)?:/.test(u.protocol)) return null;
  const h = u.hostname;
  if (/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[?::1\]?)/.test(h)) return null;
  if (/\.(local|internal)$/.test(h)) return null;
  return u;
}

function cors(headers = {}) {
  return Object.assign({
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'x-final-url, content-type'
  }, headers);
}

/* ---------------------------- 云同步（KV） ---------------------------- */
function jsonOut(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: cors({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  });
}

async function handleSync(req, url, env) {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: cors({
        'access-control-allow-methods': 'GET,PUT,DELETE,OPTIONS',
        'access-control-allow-headers': 'x-sync-code,content-type',
        'access-control-max-age': '86400'
      })
    });
  }
  const kv = env.YUYUE_SYNC;
  if (!kv) return jsonOut({ error: 'sync-not-configured', message: 'Worker 还没绑定 KV：请创建 YUYUE_SYNC 命名空间并重新部署' }, 503);

  const code = String(req.headers.get('x-sync-code') || '').trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(code)) return jsonOut({ error: 'bad-code', message: '同步码 4-64 位，只能用字母、数字、下划线、短横线' }, 400);

  const key = s => `u:${code}:${s}`;
  const sub = url.pathname.replace(/^\/api\/sync\/?/, '');

  const readJson = async () => {
    const len = Number(req.headers.get('content-length') || 0);
    if (len > SYNC_LIMIT) throw new Error('too-large');
    const raw = await req.text();
    if (raw.length > SYNC_LIMIT) throw new Error('too-large');
    return JSON.parse(raw);
  };
  const putIndex = async (idx) => {
    idx.updatedAt = Date.now();
    await kv.put(key('index'), JSON.stringify(idx));
    return idx;
  };

  try {
    if (!sub || sub === 'meta') {
      const idx = await kv.get(key('index'), 'json');
      return jsonOut(idx || { updatedAt: 0, books: {} });
    }

    if (sub === 'state') {
      if (req.method === 'GET') {
        const v = await kv.get(key('state'), 'json');
        return jsonOut(v || { updatedAt: 0, data: null });
      }
      if (req.method === 'PUT') {
        const body = await readJson();
        await kv.put(key('state'), JSON.stringify(body));
        return jsonOut({ ok: true, updatedAt: body.updatedAt || Date.now() });
      }
      return jsonOut({ error: 'method' }, 405);
    }

    if (sub === 'space') {
      // 改码时把旧码整段数据删掉，避免同一批书在两个码下各存一份
      if (req.method !== 'DELETE') return jsonOut({ error: 'method' }, 405);
      let deleted = 0;
      // 1) 先按客户端报上来的书 id 精确删（KV 的 list 有缓存，刚写的键扫不到）
      const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 500);
      for (const id of ids) {
        if (!/^[A-Za-z0-9_-]{3,80}$/.test(id)) continue;
        await kv.delete(key('book:' + id));
        deleted++;
      }
      await kv.delete(key('index')); deleted++;
      await kv.delete(key('state')); deleted++;
      // 2) 再按前缀兜底扫一遍，捡别处设备留下的书
      let cursor;
      do {
        const page = await kv.list({ prefix: key(''), cursor });
        for (const k of page.keys) { await kv.delete(k.name); deleted++; }
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor);
      // 3) 报剩余条数，客户端据此决定要不要下次再清一遍
      const rest = await kv.list({ prefix: key('') });
      return jsonOut({ ok: true, deleted, left: rest.keys.length });
    }

    if (sub === 'book') {
      const id = url.searchParams.get('id') || '';
      if (!/^[A-Za-z0-9_-]{3,80}$/.test(id)) return jsonOut({ error: 'bad-id', message: '书籍 id 不合法' }, 400);

      if (req.method === 'GET') {
        const v = await kv.get(key('book:' + id));
        if (!v) return jsonOut({ error: 'not-found' }, 404);
        return new Response(v, { headers: cors({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }) });
      }
      if (req.method === 'PUT') {
        const body = await readJson();
        await kv.put(key('book:' + id), JSON.stringify(body));
        const idx = (await kv.get(key('index'), 'json')) || { books: {} };
        idx.books = idx.books || {};
        idx.books[id] = {
          title: body.title || '', author: body.author || '',
          chapters: (body.chapters || []).length,
          chars: Number(body.chars || 0),
          updatedAt: body.updatedAt || Date.now()
        };
        await putIndex(idx);
        return jsonOut({ ok: true, chapters: idx.books[id].chapters });
      }
      if (req.method === 'DELETE') {
        await kv.delete(key('book:' + id));
        const idx = (await kv.get(key('index'), 'json')) || { books: {} };
        if (idx.books) delete idx.books[id];
        await putIndex(idx);
        return jsonOut({ ok: true });
      }
      return jsonOut({ error: 'method' }, 405);
    }

    return jsonOut({ error: 'not-found' }, 404);
  } catch (e) {
    if (String(e && e.message) === 'too-large') {
      return jsonOut({ error: 'too-large', message: '这一份数据超过 20MB，先分卷再同步' }, 413);
    }
    return jsonOut({ error: 'server', message: String((e && e.message) || e) }, 500);
  }
}

async function proxyPage(req, url) {
  const target = req.method === 'POST'
    ? safeTarget(req.headers.get('x-target') || '')
    : safeTarget(url.searchParams.get('u') || '');
  if (!target) return new Response('bad target', { status: 400 });

  const referer = url.searchParams.get('r') || (target.origin + '/');
  const headers = {
    'user-agent': UA,
    'referer': referer,
    'accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9'
  };
  let body;
  if (req.method === 'POST') {
    headers['content-type'] = req.headers.get('x-target-type') || 'application/x-www-form-urlencoded';
    body = await req.arrayBuffer();
  }

  const upstream = await fetch(target.toString(), {
    method: req.method,
    headers,
    body,
    redirect: 'follow'
  });

  return new Response(upstream.body, {
    status: upstream.status,
    headers: cors({
      'content-type': upstream.headers.get('content-type') || 'text/html; charset=utf-8',
      'x-final-url': upstream.url || target.toString(),
      'cache-control': 'no-store'
    })
  });
}

async function proxyImage(url) {
  const target = safeTarget(url.searchParams.get('u') || '');
  if (!target) return new Response('bad target', { status: 400 });
  const upstream = await fetch(target.toString(), {
    headers: {
      'user-agent': UA,
      'referer': target.origin + '/',
      'accept': 'image/avif,image/webp,image/*,*/*;q=0.8'
    },
    redirect: 'follow'
  });
  if (!upstream.ok) return new Response('', { status: 404 });
  return new Response(upstream.body, {
    headers: cors({
      'content-type': upstream.headers.get('content-type') || 'image/jpeg',
      'cache-control': 'public, max-age=86400'
    })
  });
}
