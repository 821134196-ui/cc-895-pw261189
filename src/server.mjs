/**
 * server.mjs —— 零依赖 HTTP 服务：JSON API + public/ 操作页静态资源。
 * 直接 `npm start` 运行；测试里用 createServer().listen(0) 起临时端口。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GraphStore, ValidationError } from './graph-store.mjs';
import { runVerification } from './verify.mjs';
import { scriptedCursorDemos } from './demo.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function createApp(initialStore) {
  const state = { store: initialStore ?? new GraphStore() };
  if (!initialStore) state.store.seedDemo();

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, url, state);
        return;
      }
      serveStatic(pathname, res);
    } catch (err) {
      sendJson(res, err instanceof ValidationError ? err.statusCode || 400 : 500, {
        ok: false,
        error: err?.message || String(err),
        code: err instanceof ValidationError ? 'VALIDATION_ERROR' : 'INTERNAL',
      });
    }
  };

  return { handler, state };
}

export function createServer(options = {}) {
  const { handler, state } = createApp(options.store);
  const server = http.createServer(handler);
  server.state = state;
  return server;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJson(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  return await new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2_000_000) { reject(new ValidationError('请求体过大')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new ValidationError('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(pathname, res) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      // SPA-ish fallback to index.html for non-asset routes
      if (!path.extname(rel)) {
        fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => {
          if (e2) { res.writeHead(404); return res.end('Not found'); }
          res.writeHead(200, { 'content-type': MIME['.html'] });
          res.end(html);
        });
        return;
      }
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(buf);
  });
}

async function handleApi(req, res, url, state) {
  const { store } = state;
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;
  const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readJson(req) : {};
  const q = url.searchParams;
  const route = () => parts.slice(1); // after 'api'

  const ok = (data, status = 200) => sendJson(res, status, { ok: true, ...data });
  const fail = (status, error, code) => sendJson(res, status, { ok: false, error, code });

  const seg = route();

  // ---------- 基础 ----------
  if (method === 'GET' && seg[0] === 'health') return ok({ uptime: process.uptime(), now: Date.now() });

  if (method === 'GET' && seg[0] === 'state') return ok(store.getState());
  if (method === 'GET' && seg[0] === 'stats') return ok({ stats: store.getStats() });

  if (method === 'POST' && seg[0] === 'reset') {
    const fresh = new GraphStore(body.options ?? {});
    if (body.demo !== false) fresh.seedDemo();
    state.store = fresh;
    return ok({ state: fresh.getState() });
  }

  if (method === 'POST' && seg[0] === 'seed') {
    store.seedDemo();
    return ok({ state: store.getState() });
  }

  if (method === 'PATCH' && seg[0] === 'config') {
    for (const k of ['historyWindow', 'maxVersionsPerEdge', 'snapshotTtlMs', 'maxCursors', 'autoGcEvery']) {
      if (body[k] != null) store.options[k] = Number(body[k]);
    }
    if (body.autoGc != null) store.options.autoGc = body.autoGc !== false && body.autoGc !== 'false';
    if (body.gcNow) store.gc();
    return ok({ options: store.publicOptions() });
  }

  // ---------- 顶点 ----------
  if (method === 'POST' && seg[0] === 'vertices' && !seg[1]) {
    const r = store.addVertex(body.id);
    return ok({ result: r });
  }
  if (method === 'DELETE' && seg[0] === 'vertices' && seg[1]) {
    const r = store.deleteVertex(seg[1]);
    return ok({ result: r });
  }

  // ---------- 边 ----------
  if (method === 'POST' && seg[0] === 'edges' && !seg[1]) {
    const r = store.putEdge(body);
    return ok({ result: r, edge: r.edge });
  }
  if ((method === 'PUT' || method === 'PATCH' || method === 'POST') && seg[0] === 'edges' && seg[1] && seg[2] !== 'versions') {
    const r = store.putEdge({ ...body, id: seg[1] });
    return ok({ result: r, edge: r.edge });
  }
  if (method === 'DELETE' && seg[0] === 'edges' && seg[1]) {
    const r = store.deleteEdge(seg[1]);
    return ok({ result: r });
  }
  if (method === 'GET' && seg[0] === 'edges' && seg[1] && seg[2] === 'versions') {
    const versions = store.getEdgeVersions(seg[1]);
    if (!versions) return fail(404, 'edge chain not found', 'NOT_FOUND');
    return ok({ versions });
  }

  // ---------- 索引 / GC ----------
  if (method === 'POST' && seg[0] === 'rebuild-index') return ok({ rebuild: store.rebuildIndex() });
  if (method === 'POST' && seg[0] === 'gc') return ok({ gc: store.gc(body) });

  // ---------- 对照 / 范围查询 ----------
  if (method === 'GET' && seg[0] === 'compare') {
    const cmp = store.compareAdjacency({
      vertex: q.get('vertex') ?? body.vertex,
      dir: q.get('dir') ?? 'in',
      label: q.get('label') || null,
      at: q.get('at') ?? undefined,
    });
    return ok({ compare: cmp });
  }
  if (method === 'POST' && seg[0] === 'compare') {
    const cmp = store.compareAdjacency(body);
    return ok({ compare: cmp });
  }
  if (method === 'GET' && seg[0] === 'range') {
    const r = store.rangeQuery({
      min: q.get('min'), max: q.get('max'), label: q.get('label') || null,
      via: q.get('via') ?? 'index', at: q.get('at'),
    });
    return ok({ range: r });
  }
  if (method === 'GET' && seg[0] === 'compare-range') {
    const r = store.compareRange({ min: q.get('min'), max: q.get('max'), label: q.get('label') || null });
    return ok({ compareRange: r });
  }

  // ---------- 游标 ----------
  if (method === 'POST' && seg[0] === 'cursors' && !seg[1]) {
    const r = store.openCursor(body);
    return ok({ cursor: r });
  }
  if (seg[0] === 'cursors' && seg[1]) {
    const id = seg[1];
    if (method === 'GET' && !seg[2]) {
      const list = store.listCursors().find((c) => c.id === id);
      if (!list) return fail(404, 'cursor not found', 'CURSOR_UNKNOWN');
      return ok({ cursor: list });
    }
    if (method === 'DELETE' && !seg[2]) return ok(store.closeCursor(id));
    if (method === 'POST' && seg[2] === 'next') return ok({ cursor: store.nextCursor(id) });
    if (method === 'POST' && seg[2] === 'restart') return ok({ cursor: store.restartCursor(id, body) });
    if (method === 'GET' && seg[2] === 'check') return ok({ check: store.checkCursor(id) });
    if (method === 'POST' && seg[2] === 'check') return ok({ check: store.checkCursor(id) });
  }

  // ---------- 脚本演示 / 验证 ----------
  if (method === 'POST' && seg[0] === 'demo' && seg[1] === 'cursor-rebuild') {
    return ok({ demo: scriptedCursorDemos(body.strategy) });
  }
  if (method === 'GET' && seg[0] === 'demo' && seg[1] === 'cursor-rebuild') {
    return ok({ demo: scriptedCursorDemos() });
  }
  if ((method === 'POST' || method === 'GET') && seg[0] === 'verify') {
    const iterations = Number(body.iterations ?? q.get('iterations')) || 400;
    const seed = Number(body.seed ?? q.get('seed')) || 895;
    const report = runVerification({ iterations, seed });
    return sendJson(res, report.ok ? 200 : 422, { ok: report.ok, report });
  }

  // ---------- 混沌单步（供 UI 连续改边） ----------
  if (method === 'POST' && seg[0] === 'chaos' && seg[1] === 'step') {
    return ok({ step: chaosStep(store, body) });
  }

  return fail(404, `no such api route: ${method} /api/${seg.join('/')}`, 'NOT_FOUND');
}

/** UI“连续改边”用的服务端随机一步。 */
function chaosStep(store, { rng = Math.random } = {}) {
  const vertices = store.currentVertices();
  const liveEdges = store.currentEdges();
  const choice = rng();
  if (vertices.length === 0) { store.seedDemo(); return { type: 'seed' }; }
  const v = () => vertices[Math.floor(rng() * vertices.length)];

  if (choice < 0.4 || liveEdges.length < 4) {
    const from = v(); let to = v();
    if (to === from && vertices.length > 1) to = vertices[(vertices.indexOf(to) + 1) % vertices.length];
    const labels = ['follows', 'knows', 'likes'];
    const r = store.putEdge({ from, to, label: labels[Math.floor(rng() * labels.length)], weight: Math.floor(rng() * 100) });
    return { type: 'put', id: r.edge.id };
  }
  if (choice < 0.72) {
    const e = liveEdges[Math.floor(rng() * liveEdges.length)];
    store.putEdge({ id: e.id, weight: Math.floor(rng() * 100) });
    return { type: 'overwrite', id: e.id };
  }
  if (choice < 0.88) {
    const e = liveEdges[Math.floor(rng() * liveEdges.length)];
    store.deleteEdge(e.id);
    return { type: 'deleteEdge', id: e.id };
  }
  const id = v();
  const r = store.deleteVertex(id);
  return { type: 'deleteVertex', id, cascaded: r.cascadedEdgeIds.length };
}

/* ---------------- 直接运行：尽量绑常见端口，方便各种探针 ---------------- */
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { handler, state } = createApp();

  // 低频兜底 GC：即使没有写入，也按时回收 TTL 租约并刷新保留指标。
  // 写入路径本身已按 autoGcEvery / 硬上限自动 GC；unref 保证不阻止进程退出。
  const gcTimer = setInterval(() => {
    try { state.store.gc(); } catch { /* 兜底定时器绝不影响服务 */ }
  }, Number(process.env.GC_INTERVAL_MS) || 30_000);
  if (typeof gcTimer.unref === 'function') gcTimer.unref();

  const preferred = Number(process.env.PORT) || 3000;
  const ports = [...new Set([preferred, 3000, 5173, 8080, 4173, 8000])];
  let primaryReported = false;
  for (const p of ports) {
    const server = http.createServer(handler);
    server.on('error', (err) => {
      if (err.code !== 'EADDRINUSE') console.error(`port ${p} error:`, err.message);
    });
    server.listen(p, '0.0.0.0', () => {
      if (!primaryReported || p === preferred) {
        console.log(`\n  图存储操作台已启动`);
        console.log(`  ➜  http://localhost:${p}`);
        console.log(`  ➜  API 健康检查 http://localhost:${p}/api/health\n`);
        primaryReported = true;
      } else {
        console.log(`  (also listening on http://localhost:${p})`);
      }
    });
  }
}
