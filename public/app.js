/* 版本化图存储操作台 —— 纯原生 JS，无构建、无依赖 */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
/** 可靠取表单控件：避免 form.id 这类与表单内置属性冲突的名字 */
const field = (form, name) => form.querySelector(`[name="${name}"]`);

function esc(x) {
  return String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/json' },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new Error('无法连接服务：' + e.message);
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-json */ }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data;
}

function toast(msg, kind = '') {
  const host = $('#toastHost');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 320); }, 3200);
}

const G = {
  state: null,
  cmpVertex: null,
  cursor: null,
  chaos: { timer: null, busy: false, ops: 0, checks: 0, mismatch: 0, sweeps: 0, tick: 0 },
};

/* ---------------- Tabs ---------------- */
$$('#tabs .tab').forEach((btn) => btn.addEventListener('click', () => {
  $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b === btn));
  const name = btn.dataset.tab;
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (name === 'graph') renderGraph();
}));

/* ---------------- select sync ---------------- */
function syncSelect(sel, values, preferred) {
  if (!sel) return;
  let vals = [...values];
  const want = preferred ?? sel.value;
  if (want && !vals.includes(want)) vals = [want, ...vals];
  const sig = vals.join('|');
  if (sel.dataset.sig !== sig) {
    sel.innerHTML = vals.length
      ? vals.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('')
      : '<option value="">（暂无）</option>';
    sel.dataset.sig = sig;
  }
  if (want && vals.includes(want) && sel.value !== want) sel.value = want;
}

/* ---------------- state + stats ---------------- */
async function refreshState() {
  let d;
  try { d = await api('/api/state'); }
  catch (e) {
    const hc = $('#healthChip');
    hc.className = 'chip down'; hc.textContent = 'health down';
    return;
  }
  G.state = d;
  const s = d.stats;
  $('#healthChip').className = 'chip up';
  $('#healthChip').textContent = 'health ok';
  $('#stSeq').textContent = s.seq;
  $('#stGen').textContent = s.generation;
  $('#stVertices').textContent = s.liveVertices;
  $('#stEdges').textContent = s.liveEdges;
  $('#stVersions').textContent = s.retainedVersions;
  $('#stChains').textContent = s.edgeChains;
  $('#stPins').textContent = s.openSnapshotPins;
  $('#stCursors').textContent = s.activeCursors;

  const verts = d.vertices;
  if (!G.cmpVertex || !verts.includes(G.cmpVertex)) G.cmpVertex = verts.includes('alice') ? 'alice' : (verts[0] ?? null);
  $('#vertexList').innerHTML = verts.map((v) => `<option value="${esc(v)}">`).join('');
  syncSelect($('#cmpVertex'), verts, G.cmpVertex);
  syncSelect($('#curVertex'), verts, G.cmpVertex);
  syncSelect($('#deleteVertexSelect'), verts);
  const edgeIds = d.edges.map((e) => e.id);
  syncSelect($('#hotEdgeSelect'), edgeIds);
  syncSelect($('#versionEdgeSelect'), edgeIds);

  renderEdgeTable(d.edges);
  renderGraph();
  maybeFillConfig(s.options);
}

let configFilled = false;
function maybeFillConfig(o) {
  if (!o || configFilled) return;
  const f = $('#configForm');
  if (f.contains(document.activeElement)) return;
  field(f, 'historyWindow').value = o.historyWindow;
  field(f, 'maxVersionsPerEdge').value = o.maxVersionsPerEdge;
  field(f, 'snapshotTtlMs').value = o.snapshotTtlMs;
  configFilled = true;
}

/* ---------------- edge table ---------------- */
function renderEdgeTable(edges) {
  const tb = $('#edgeTable tbody');
  $('#edgeTableCount').textContent = `共 ${edges.length} 条活边`;
  if (!edges.length) { tb.innerHTML = '<tr><td colspan="7" class="muted">暂无活边，去左上角添加或填充演示图。</td></tr>'; return; }
  tb.innerHTML = edges.map((e) => `
    <tr>
      <td class="mono">${esc(e.id)}</td>
      <td class="mono">${esc(e.from)}</td>
      <td class="arrow-cell">—${esc(e.label)}→</td>
      <td class="mono">${esc(e.to)}</td>
      <td><span class="id-chip">${esc(e.label)}</span></td>
      <td class="mono">${esc(e.weight)}</td>
      <td><div class="row-actions">
        <button class="btn mini-btn" data-action="overwrite" data-id="${esc(e.id)}">覆盖</button>
        <button class="btn mini-btn" data-action="versions" data-id="${esc(e.id)}">版本</button>
        <button class="btn mini-btn danger-ghost" data-action="delete" data-id="${esc(e.id)}">删除</button>
      </div></td>
    </tr>`).join('');
}

$('#edgeTable').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const id = btn.dataset.id;
  const edge = G.state?.edges.find((e) => e.id === id);
  if (btn.dataset.action === 'delete') {
    try { await api(`/api/edges/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast(`已删除边 ${id}（追加 del 版本）`, 'ok'); refreshState(); }
    catch (e) { toast(e.message, 'err'); }
  } else if (btn.dataset.action === 'overwrite' && edge) {
    const f = $('#edgeForm');
    field(f, 'id').value = edge.id;
    field(f, 'from').value = edge.from;
    field(f, 'to').value = edge.to;
    field(f, 'label').value = edge.label;
    field(f, 'weight').value = (Number(edge.weight) || 0) + 1;
    field(f, 'weight').focus();
    toast(`已载入 ${id}，提交即追加新版本`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } else if (btn.dataset.action === 'versions') {
    $$('#tabs .tab').find((b) => b.dataset.tab === 'gc').click();
    $('#versionEdgeSelect').value = id;
    loadVersions(id);
  }
});

/* ---------------- edge / vertex forms ---------------- */
$('#edgeForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.currentTarget;
  const body = {
    id: field(f, 'id').value.trim() || undefined,
    from: field(f, 'from').value.trim(), to: field(f, 'to').value.trim(),
    label: field(f, 'label').value.trim() || 'knows',
    weight: field(f, 'weight').value === '' ? 0 : Number(field(f, 'weight').value),
  };
  try {
    const d = await api('/api/edges', { method: 'POST', body });
    toast(`${d.result.overwritten ? '已覆盖' : '已新增'}边 ${d.edge.id} @seq ${d.result.seq}`, 'ok');
    field(f, 'id').value = '';
    refreshState();
  } catch (e) { toast(e.message, 'err'); }
});

$('#btnRandomEdge').addEventListener('click', async () => {
  const verts = G.state?.vertices ?? [];
  if (verts.length < 2) return toast('至少需要两个顶点', 'err');
  const a = verts[Math.floor(Math.random() * verts.length)];
  let b = verts[Math.floor(Math.random() * verts.length)];
  if (b === a) b = verts[(verts.indexOf(b) + 1) % verts.length];
  const labels = ['follows', 'knows', 'likes'];
  try {
    await api('/api/edges', { method: 'POST', body: { from: a, to: b, label: labels[Math.floor(Math.random() * 3)], weight: Math.floor(Math.random() * 100) } });
    refreshState();
  } catch (e) { toast(e.message, 'err'); }
});

$('#vertexForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const input = field(ev.currentTarget, 'id');
  try { await api('/api/vertices', { method: 'POST', body: { id: input.value.trim() } }); input.value = ''; toast('顶点已写入', 'ok'); refreshState(); }
  catch (e) { toast(e.message, 'err'); }
});

$('#btnDeleteVertex').addEventListener('click', async () => {
  const id = $('#deleteVertexSelect').value;
  if (!id) return;
  if (!confirm(`删除顶点 ${id}？将在同一 seq 级联逻辑删除其全部关联边。`)) return;
  try {
    const d = await api(`/api/vertices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast(`已删除 ${id}，级联 ${d.result.cascadedEdgeIds.length} 条边`, 'ok');
    if (G.cmpVertex === id) G.cmpVertex = null;
    refreshState();
  } catch (e) { toast(e.message, 'err'); }
});

$('#btnSeed').addEventListener('click', async () => { await api('/api/seed', { method: 'POST' }); toast('演示图已填充', 'ok'); refreshState(); });
$('#btnReset').addEventListener('click', async () => {
  if (!confirm('清空当前全部数据并重建演示图？')) return;
  await api('/api/reset', { method: 'POST', body: { demo: true } });
  G.cursor = null; resetCursorPanel(); configFilled = false;
  toast('已重置', 'ok'); refreshState();
});

/* ---------------- SVG graph ---------------- */
const LABEL_COLORS = { follows: '#4f46e5', knows: '#0d9488', likes: '#db2777', blocks: '#dc2626' };
function labelColor(l) { return LABEL_COLORS[l] || '#64748b'; }

function renderGraph() {
  const svg = $('#graphSvg');
  if (!svg || !G.state) return;
  const verts = G.state.vertices;
  const edges = G.state.edges;
  const W = 520, H = 420, cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 58;
  const pos = new Map();
  verts.forEach((v, i) => {
    const ang = -Math.PI / 2 + (i / Math.max(1, verts.length)) * Math.PI * 2;
    pos.set(v, { x: cx + R * Math.cos(ang), y: cy + R * Math.sin(ang) });
  });
  const NS = 'http://www.w3.org/2000/svg';
  svg.innerHTML = '';
  const defs = document.createElementNS(NS, 'defs');
  defs.innerHTML = `<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
    <path d="M0,0 L10,5 L0,10 z" fill="#94a3b8"/></marker>`;
  svg.appendChild(defs);

  const gEdges = document.createElementNS(NS, 'g');
  edges.forEach((e) => {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) return;
    const color = labelColor(e.label);
    if (e.from === e.to) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', `M ${a.x + 12} ${a.y - 12} q 34 -26 40 6 q 4 26 -26 22`);
      p.setAttribute('fill', 'none'); p.setAttribute('class', 'g-edge'); p.setAttribute('stroke', color); p.setAttribute('marker-end', 'url(#arrow)');
      const title = document.createElementNS(NS, 'title'); title.textContent = `${e.id} ${e.from}->${e.to} ${e.label} w=${e.weight}`; p.appendChild(title);
      gEdges.appendChild(p);
      return;
    }
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len, nr = 17;
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', a.x + ux * nr); line.setAttribute('y1', a.y + uy * nr);
    line.setAttribute('x2', b.x - ux * (nr + 5)); line.setAttribute('y2', b.y - uy * (nr + 5));
    line.setAttribute('class', 'g-edge'); line.setAttribute('stroke', color); line.setAttribute('marker-end', 'url(#arrow)');
    const title = document.createElementNS(NS, 'title'); title.textContent = `${e.id}: ${e.from} —${e.label}→ ${e.to} (w=${e.weight})`; line.appendChild(title);
    gEdges.appendChild(line);
  });
  svg.appendChild(gEdges);

  const gNodes = document.createElementNS(NS, 'g');
  verts.forEach((v) => {
    const p = pos.get(v);
    const degree = edges.filter((e) => e.from === v || e.to === v).length;
    const radius = 13 + Math.min(8, degree);
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'g-node'); g.setAttribute('transform', `translate(${p.x},${p.y})`);
    const halo = document.createElementNS(NS, 'circle'); halo.setAttribute('class', 'halo'); halo.setAttribute('r', radius + 7);
    const c = document.createElementNS(NS, 'circle'); c.setAttribute('r', radius); c.setAttribute('stroke', '#4f46e5'); c.setAttribute('fill', '#fff');
    const t = document.createElementNS(NS, 'text'); t.textContent = v.length > 8 ? v.slice(0, 7) + '…' : v;
    g.appendChild(halo); g.appendChild(c); g.appendChild(t);
    g.addEventListener('click', () => { G.cmpVertex = v; $('#cmpVertex').value = v; $$('#tabs .tab').find((b) => b.dataset.tab === 'compare').click(); doCompare(); });
    gNodes.appendChild(g);
  });
  svg.appendChild(gNodes);
}

/* ---------------- compare ---------------- */
function chips(ids, extraClass = '', withWeight) {
  if (!ids || !ids.length) return '<span class="muted">（空）</span>';
  return ids.map((id) => `<span class="id-chip ${extraClass}">${esc(id)}${withWeight?.[id] != null ? `<span class="sub">w${withWeight[id]}</span>` : ''}</span>`).join('');
}

async function doCompare(opts = {}) {
  const vertex = $('#cmpVertex').value || G.cmpVertex;
  const dir = $('#cmpDir').value;
  const label = $('#cmpLabel').value.trim();
  const at = $('#cmpAt').value.trim();
  if (!vertex) { if (!opts.silent) toast('请选择顶点', 'err'); return null; }
  const q = new URLSearchParams({ vertex, dir });
  if (label) q.set('label', label);
  if (at) q.set('at', at);
  let d;
  try { d = await api('/api/compare?' + q.toString()); }
  catch (e) { if (!opts.silent) toast(e.message, 'err'); return null; }
  const c = d.compare;
  G.cmpVertex = vertex;
  const wmap = Object.fromEntries(c.indexEdges.map((e) => [e.id, e.weight]));
  $('#cmpIndexMeta').textContent = `gen ${c.generation ?? 'as-of'} · ${c.indexCount} 条`;
  $('#cmpScanMeta').textContent = `seq ${c.atSeq} · ${c.scanCount} 条`;
  $('#cmpIndexList').innerHTML = chips(c.indexIds, '', wmap);
  $('#cmpScanList').innerHTML = chips(c.scanIds, '', wmap);
  $('#cmpMissing').innerHTML = c.missingInIndex.length ? chips(c.missingInIndex, 'missing') : '<span class="muted">无 ✓</span>';
  $('#cmpExtra').innerHTML = c.extraInIndex.length ? chips(c.extraInIndex, 'extra') : '<span class="muted">无 ✓</span>';
  const v = $('#compareVerdict');
  if (c.equal) {
    v.className = 'verdict equal';
    v.innerHTML = `<span class="big">✅ 完全一致：索引没有漏邻居，也没有脏条目</span>
      <span class="sub-line">${esc(vertex)} · ${dir} · seq=${c.atSeq} · ${c.scanCount} 个邻居 · 两条路径 id 序列严格相同</span>`;
  } else {
    v.className = 'verdict mismatch';
    v.innerHTML = `<span class="big">❌ 发现不一致！索引缺失 ${c.missingInIndex.length}，多余 ${c.extraInIndex.length}</span>
      <span class="sub-line">这正是“静默漏邻居”的信号 —— missing 已在下方标红</span>`;
  }
  return c;
}
$('#btnCompare').addEventListener('click', () => doCompare());
$('#cmpVertex').addEventListener('change', () => { G.cmpVertex = $('#cmpVertex').value; doCompare(); });
$('#cmpDir').addEventListener('change', () => doCompare());

$('#btnCompareAll').addEventListener('click', async () => {
  const verts = G.state?.vertices ?? [];
  let checks = 0, bad = 0; let firstBad = null;
  for (const vertex of verts) for (const dir of ['in', 'out', 'both']) {
    const q = new URLSearchParams({ vertex, dir });
    const d = await api('/api/compare?' + q);
    checks++;
    if (!d.compare.equal) { bad++; firstBad ||= d.compare; }
  }
  if (bad) { toast(`巡检 ${checks} 项，${bad} 项不一致！`, 'err'); if (firstBad) renderBad(firstBad); }
  else toast(`全顶点 × 三方向巡检 ${checks} 项全部一致 ✅`, 'ok');
});
function renderBad(c) {
  $('#cmpVertex').value = c.vertex; $('#cmpDir').value = c.dir; doCompare();
}

/* ---------------- chaos ---------------- */
function chaosLog(html, cls = '') {
  const box = $('#chaosLog');
  const line = document.createElement('div');
  if (cls) line.className = cls;
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  line.innerHTML = `<span class="muted">[${t}]</span> ${html}`;
  box.appendChild(line);
  while (box.childNodes.length > 120) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
}
function renderChaosStats() {
  $('#chaosOps').textContent = G.chaos.ops;
  $('#chaosChecks').textContent = G.chaos.checks;
  const m = $('#chaosMismatch'); m.textContent = G.chaos.mismatch; m.className = G.chaos.mismatch ? 'bad' : 'zero';
  $('#chaosSweeps').textContent = G.chaos.sweeps;
}
async function chaosTick() {
  if (G.chaos.busy) return;
  G.chaos.busy = true; G.chaos.tick++;
  try {
    const step = (await api('/api/chaos/step', { method: 'POST', body: {} })).step;
    G.chaos.ops++;
    chaosLog(`突变 <span class="mut">${esc(step.type)} ${esc(step.id ?? '')}${step.cascaded ? ' casc=' + step.cascaded : ''}</span>`);
    if (G.chaos.tick % 4 === 0) { await api('/api/rebuild-index', { method: 'POST' }); chaosLog('🧱 重建入边索引（indexGen+1）', 'evt'); }
    if (G.chaos.tick % 9 === 0) { const g = (await api('/api/gc', { method: 'POST', body: {} })).gc; chaosLog(`🧹 GC pruned=${g.versionsPrunedThisRun} retained=${g.retainedVersions}`, 'evt'); }
    await refreshState();

    // 持续对照当前所选顶点
    let vertex = $('#cmpVertex').value;
    if (!vertex && G.state.vertices[0]) { $('#cmpVertex').value = G.state.vertices[0]; vertex = G.state.vertices[0]; }
    if (vertex) {
      const c = await doCompare({ silent: true });
      G.chaos.checks++;
      if (c && !c.equal) { G.chaos.mismatch++; chaosLog(`❌ 不匹配 ${vertex}/${$('#cmpDir').value} missing=${JSON.stringify(c.missingInIndex)}`, 'bad'); }
      else if (G.chaos.tick % 3 === 0) chaosLog(`✅ ${esc(vertex)}/${$('#cmpDir').value} 一致（${c?.scanCount ?? 0} 邻居）`, 'ok');
    }
    // 定期全顶点 × in 方向巡检
    if (G.chaos.tick % 6 === 0 && G.state) {
      for (const v of G.state.vertices) {
        const d = await api(`/api/compare?vertex=${encodeURIComponent(v)}&dir=in`);
        G.chaos.checks++; G.chaos.sweeps++;
        if (!d.compare.equal) { G.chaos.mismatch++; chaosLog(`❌ 巡检不匹配 ${v}`, 'bad'); }
      }
    }
    renderChaosStats();
  } catch (e) {
    chaosLog('tick 错误：' + esc(e.message), 'bad');
  } finally { G.chaos.busy = false; }
}
$('#btnChaosToggle').addEventListener('click', () => {
  if (G.chaos.running) {
    clearInterval(G.chaos.timer); G.chaos.running = false;
    $('#btnChaosToggle').textContent = '开始连续改边 + 对照';
    $('#btnChaosToggle').classList.remove('primary'); $('#btnChaosToggle').classList.add('danger');
    chaosLog('⏸️ 已停止', 'evt');
  } else {
    const ms = Math.max(120, Number($('#chaosInterval').value) || 700);
    G.chaos.running = true;
    $('#btnChaosToggle').textContent = '⏸ 停止';
    $('#btnChaosToggle').classList.add('primary'); $('#btnChaosToggle').classList.remove('danger');
    chaosLog(`▶️ 开始，间隔 ${ms}ms`, 'evt');
    chaosTick();
    G.chaos.timer = setInterval(chaosTick, ms);
  }
});

/* ---------------- cursor workbench ---------------- */
function cursorLog(msg, cls = '') {
  const box = $('#cursorLog');
  const line = document.createElement('div'); line.className = 'line ' + cls;
  line.innerHTML = `<span class="t">${new Date().toLocaleTimeString('zh-CN', { hour12: false })}</span><span>${msg}</span>`;
  box.prepend(line);
  while (box.childNodes.length > 60) box.lastChild.remove();
}
function resetCursorPanel() {
  G.cursor = null;
  $('#cursorMeta').innerHTML = '<span class="muted">尚未打开游标。</span>';
  $('#cursorPage').innerHTML = '';
  $('#btnCursorNext').disabled = true; $('#btnCursorRestart').disabled = true;
  $('#btnCursorCheck').disabled = true; $('#btnCursorClose').disabled = true;
  $('#cursorCheckResult').innerHTML = '';
}
$('#curKind').addEventListener('change', () => {
  const range = $('#curKind').value === 'range';
  document.querySelectorAll('.range-only').forEach((el) => { el.hidden = !range; });
  $('#curVertexWrap').style.display = range ? 'none' : '';
  $('#curDir').parentElement.style.display = range ? 'none' : '';
});

function renderCursor(r) {
  G.cursor = r;
  const meta = $('#cursorMeta');
  const pills = [
    `<span class="meta-pill">id <b>${esc(r.cursorId.slice(0, 10))}…</b></span>`,
    `<span class="meta-pill">strategy <b>${r.strategy}</b></span>`,
    r.snapshotSeq != null ? `<span class="meta-pill">snapshotSeq <b>${r.snapshotSeq}</b></span>` : '',
    `<span class="meta-pill">boundGen <b>${r.boundGen}</b> / current <b>${r.currentGen}</b></span>`,
    `<span class="meta-pill">pages <b>${r.pageCount ?? ''}</b> delivered <b>${r.deliveredCount}</b></span>`,
  ];
  if (r.crossedRebuild) pills.push('<span class="meta-pill cross">⚡ 已跨越索引重建</span>');
  if (r.status === 'expired') pills.push(`<span class="meta-pill expired">⛔ ${esc(r.code)} / ${esc(r.reason || '')}</span>`);
  if (r.done || r.status === 'completed') pills.push('<span class="meta-pill done">🏁 completed</span>');
  meta.innerHTML = pills.join('');
  $('#cursorPage').innerHTML = chips((r.items || []).map((e) => e.id), r.strategy === 'snapshot' ? 'snap' : '', Object.fromEntries((r.items || []).map((e) => [e.id, e.weight])));

  const expired = r.status === 'expired';
  $('#btnCursorNext').disabled = !r.cursorId || r.done || expired;
  $('#btnCursorRestart').disabled = !r.cursorId;
  $('#btnCursorCheck').disabled = !r.cursorId;
  $('#btnCursorClose').disabled = !r.cursorId;
  if (expired) cursorLog(`收到确定失效：${r.code}（${r.reason}），可点“按协议重启”`, 'bad');
  else if (r.done) cursorLog('游标完成', 'good');
}

$('#btnCursorOpen').addEventListener('click', async () => {
  const strategy = $('input[name="strategy"]:checked').value;
  const kind = $('#curKind').value;
  const body = { strategy, kind, pageSize: Number($('#curPageSize').value) || 2 };
  if (kind === 'adjacency') { body.vertex = $('#curVertex').value; body.dir = $('#curDir').value; body.label = $('#curLabel').value.trim() || undefined; }
  else { body.min = $('#curMin').value; body.max = $('#curMax').value; body.label = $('#curLabel').value.trim() || undefined; }
  try {
    const d = await api('/api/cursors', { method: 'POST', body });
    $('#cursorLog').innerHTML = ''; $('#cursorCheckResult').innerHTML = '';
    cursorLog(`打开 ${strategy} / ${kind} 游标`, 'good');
    renderCursor(d.cursor);
  } catch (e) { toast(e.message, 'err'); }
});
$('#btnCursorNext').addEventListener('click', async () => {
  if (!G.cursor) return;
  try { const d = await api(`/api/cursors/${G.cursor.cursorId}/next`, { method: 'POST', body: {} }); renderCursor(d.cursor); }
  catch (e) { toast(e.message, 'err'); }
});
$('#btnCursorRestart').addEventListener('click', async () => {
  if (!G.cursor) return;
  try {
    const oldId = G.cursor.cursorId;
    const d = await api(`/api/cursors/${oldId}/restart`, { method: 'POST', body: { strategy: $('input[name="strategy"]:checked').value } });
    cursorLog(`按协议重启：旧 ${oldId.slice(0, 8)} → 新 ${d.cursor.cursorId.slice(0, 8)}（从头开始，客户端按 id 去重）`);
    $('#cursorCheckResult').innerHTML = '';
    renderCursor(d.cursor);
  } catch (e) { toast(e.message, 'err'); }
});
$('#btnCursorClose').addEventListener('click', async () => {
  if (G.cursor) { try { await api(`/api/cursors/${G.cursor.cursorId}`, { method: 'DELETE' }); } catch {} cursorLog('游标已关闭'); }
  resetCursorPanel();
});
$('#btnCursorCheck').addEventListener('click', async () => {
  if (!G.cursor) return;
  try {
    const d = await api(`/api/cursors/${G.cursor.cursorId}/check`);
    const c = d.check;
    const box = $('#cursorCheckResult');
    if (c.complete) box.innerHTML = `<div class="check-box pass">✅ 完整且确定：已投递 ${c.deliveredCount}/${c.expectedCount}，无遗漏/重复/多余，状态=${c.status}</div>`;
    else box.innerHTML = `<div class="check-box fail">❌ complete=${c.complete} setEqual=${c.setEqual} status=${c.status}<br>
      missing=${esc(JSON.stringify(c.missing))} extra=${esc(JSON.stringify(c.extra))} dup=${esc(JSON.stringify(c.duplicates))}</div>`;
  } catch (e) { toast(e.message, 'err'); }
});
$('#btnRebuildLive').addEventListener('click', async () => {
  try { const d = await api('/api/rebuild-index', { method: 'POST' }); toast(`索引重建完成，新 gen=${d.rebuild.generation}，边数=${d.rebuild.edgeCount}`, 'ok'); cursorLog(`🧱 手动重建 → gen ${d.rebuild.generation}`, ''); refreshState(); if (G.cursor) renderCursor({ ...G.cursor, currentGen: d.rebuild.generation, crossedRebuild: G.cursor.boundGen !== d.rebuild.generation }); }
  catch (e) { toast(e.message, 'err'); }
});

/* ---------------- scripted demo ---------------- */
function renderTimeline(el, tl) {
  el.innerHTML = tl.map((x) => `
    <div class="tl-item ${esc(x.tone || '')}">
      <div class="tl-title">${esc(x.icon || '')} ${esc(x.title)}</div>
      <div class="tl-detail">${esc(x.detail || '')} ${x.code ? `<code>${esc(x.code)}</code>` : ''}</div>
      ${x.page ? `<div class="tl-pages">${chips(x.page)}</div>` : ''}
    </div>`).join('');
}
async function playDemo() {
  const btn = $('#btnPlayDemo'); btn.disabled = true; btn.textContent = '播放中…';
  try {
    const d = await api('/api/demo/cursor-rebuild');
    renderTimeline($('#demoSnap .timeline'), d.demo.snapshot.timeline);
    renderTimeline($('#demoRestart .timeline'), d.demo.restart.timeline);
  } catch (e) { toast(e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = '▶ 重新播放双策略对照剧本'; }
}
$('#btnPlayDemo').addEventListener('click', playDemo);

/* ---------------- GC / config / versions ---------------- */
$('#configForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.currentTarget;
  const body = {
    historyWindow: Number(field(f, 'historyWindow').value),
    maxVersionsPerEdge: Number(field(f, 'maxVersionsPerEdge').value),
    snapshotTtlMs: Number(field(f, 'snapshotTtlMs').value),
  };
  try { await api('/api/config', { method: 'PATCH', body }); toast('保留配置已应用', 'ok'); refreshState(); }
  catch (e) { toast(e.message, 'err'); }
});
function renderGc(g) {
  const items = [
    ['currentSeq', g.currentSeq], ['GC floor', g.floor], ['活跃快照钉', g.activePins],
    ['自动 GC', g.autoGc === false ? '关闭' : `每 ${g.autoGcEvery} commit / 超 ${g.maxVersionsPerEdge} 立即`, 'good'],
    ['本次剪版本', g.versionsPrunedThisRun, 'good'], ['整链清除', g.chainsRemovedThisRun, 'good'],
    ['租约失效', g.leasesExpired, g.leasesExpired ? 'warn' : ''], ['硬上限回收游标', g.reclaimedCursors, g.reclaimedCursors ? 'warn' : ''],
    ['当前保留版本', g.retainedVersions], ['活边', g.liveEdges], ['累计剪枝', g.totalPrunedLifetime],
  ];
  $('#gcResult').innerHTML = `<div class="metric-grid">${items.map(([k, v, cls]) => `
    <div class="metric"><div class="k">${esc(k)}</div><div class="v ${cls || ''}">${esc(v)}</div></div>`).join('')}</div>`;
}
$('#btnGc').addEventListener('click', async () => {
  try { const d = await api('/api/gc', { method: 'POST', body: {} }); renderGc(d.gc); toast(`GC 完成，保留 ${d.gc.retainedVersions} 版本`, 'ok'); refreshState(); }
  catch (e) { toast(e.message, 'err'); }
});
$('#btnOverwriteBurst').addEventListener('click', async () => {
  const id = $('#hotEdgeSelect').value;
  const n = Math.min(2000, Number($('#overwriteCount').value) || 30);
  if (!id) return toast('没有可选边', 'err');
  const btn = $('#btnOverwriteBurst'); btn.disabled = true; btn.textContent = `覆盖中 0/${n}`;
  try {
    for (let i = 0; i < n; i++) {
      await api(`/api/edges/${encodeURIComponent(id)}`, { method: 'PUT', body: { weight: Math.floor(Math.random() * 1000) } });
      if (i % 10 === 0) btn.textContent = `覆盖中 ${i}/${n}`;
    }
    const g = (await api('/api/gc', { method: 'POST', body: {} })).gc;
    renderGc(g);
    toast(`对 ${id} 覆盖 ${n} 次并 GC：该链现存版本 ≤ ${g.maxVersionsPerEdge}`, 'ok');
    if ($('#versionEdgeSelect').value === id) loadVersions(id);
    refreshState();
  } catch (e) { toast(e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = '制造覆盖洪峰后 GC'; }
});

async function loadVersions(id) {
  id = id || $('#versionEdgeSelect').value;
  if (!id) return;
  try {
    const d = await api(`/api/edges/${encodeURIComponent(id)}/versions`);
    const v = d.versions;
    $('#versionTimeline').innerHTML = `
      <p class="hint">${esc(v.id)} · 共 ${v.versionCount} 个保留版本（旧→新）</p>
      ${v.versions.map((x) => `
        <div class="v-item">
          <span class="v-seq">seq ${x.seq}</span>
          <span class="v-op ${x.op}">${x.op.toUpperCase()}</span>
          <span class="v-data">${x.data ? esc(JSON.stringify({ from: x.data.from, to: x.data.to, label: x.data.label, weight: x.data.weight })) : '（tombstone 删除标记）'}</span>
        </div>`).join('')}`;
  } catch (e) { toast(e.message, 'err'); }
}
$('#btnLoadVersions').addEventListener('click', () => loadVersions());
$('#versionEdgeSelect').addEventListener('change', () => loadVersions());

/* ---------------- verify + tradeoff ---------------- */
const SKIP_KEYS = new Set(['name', 'pass', 'violations']);
async function runVerify() {
  const btn = $('#btnRunVerify'); btn.disabled = true; btn.textContent = '⏳ 验证运行中…';
  const iterations = Number($('#verifyIterations').value) || 500;
  const seed = Number($('#verifySeed').value) || 895;
  let report;
  try { const d = await api('/api/verify', { method: 'POST', body: { iterations, seed } }); report = d.report; }
  catch (e) { report = e.data?.report; if (!report) { btn.disabled = false; btn.textContent = '🧪 运行连续改边一致性验证'; return toast(e.message, 'err'); } }
  btn.disabled = false; btn.textContent = '🧪 重新运行验证';
  $('#verifyElapsed').textContent = `seed=${report.seed ?? seed} · 耗时 ${report.elapsedMs}ms · ${report.generatedAt}`;
  const h = $('#verifyHeadline');
  h.innerHTML = `<div class="headline ${report.ok ? 'pass' : 'fail'}">${report.ok ? '✅' : '❌'} ${esc(report.headline)}</div>`;
  $('#suiteList').innerHTML = report.suites.map((s) => {
    const kvs = Object.entries(s).filter(([k, v]) => !SKIP_KEYS.has(k) && typeof v !== 'object')
      .map(([k, v]) => `<span class="kv">${esc(k)}=<b>${esc(v)}</b></span>`).join('');
    const viol = !s.pass && s.violations?.length ? `<pre>${esc(JSON.stringify(s.violations, null, 2))}</pre>` : '';
    return `<div class="suite ${s.pass ? 'pass' : 'fail'}">
      <div class="suite-head">${s.pass ? '✅' : '❌'} ${esc(s.name)}</div>
      <div class="suite-metrics">${kvs}</div>${viol}</div>`;
  }).join('');
  renderTradeoff(report.tradeoff);
}
$('#btnRunVerify').addEventListener('click', runVerify);

const T_COLS = [
  ['name', '策略'], ['deterministicAcrossRebuild', '跨越重建确定'], ['missedNeighbors', '漏掉邻居'],
  ['duplicateDeliveries', '重复投递'], ['expirySignals', '到期信号'], ['clientRestarts', '客户端重启'],
  ['rebuildsCrossedWhilePaging', '跨越重建次数'], ['staleReadSeqGap', '快照陈旧 seq 差'],
  ['peakRetainedVersionsWhilePinned', '钉住期峰值保留版本'], ['retainedVersionsAfterCloseAndGc', '结束 GC 后保留'],
  ['readsNewWrites', '是否读到新写入'], ['clientHandling', '客户端代价'], ['retentionCost', '保留成本'],
];
function fmtCell(k, v) {
  if (typeof v === 'boolean') return v ? '✅' : '❌';
  if (v == null) return '—';
  return esc(v);
}
function renderTradeoff(t) {
  if (!t) return;
  const table = $('#tradeoffTable');
  table.querySelector('thead').innerHTML = `<tr>${T_COLS.map(([k, label]) => `<th>${label}</th>`).join('')}</tr>`;
  table.querySelector('tbody').innerHTML = t.rows.map((r) => `
    <tr>${T_COLS.map(([k]) => `<td class="${typeof r[k] === 'number' ? 'num' : ''}">${fmtCell(k, r[k])}</td>`).join('')}</tr>`).join('');
  $('#tradeoffNote').textContent = t.note;
}

/* ---------------- boot ---------------- */
(async function boot() {
  await refreshState();
  if (G.cmpVertex) doCompare({ silent: true });
  playDemo();
  runVerify();
  setInterval(refreshState, 2500);
})();
