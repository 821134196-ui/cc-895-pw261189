import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { GraphStore, visibleVersionAt, RangeIndex } from '../src/graph-store.mjs';
import { runVerification, mulberry32 } from '../src/verify.mjs';
import { createServer } from '../src/server.mjs';

describe('MVCC 边版本与覆盖', () => {
  test('同 id 覆盖追加 put 版本并保留历史', () => {
    const s = new GraphStore();
    s.putEdge({ id: 'e1', from: 'a', to: 'b', weight: 1 });
    const r = s.putEdge({ id: 'e1', weight: 2 }); // 缺端点应继承
    assert.equal(r.overwritten, true);
    assert.equal(r.edge.from, 'a');
    assert.equal(r.edge.to, 'b');
    assert.equal(r.edge.weight, 2);
    const chain = s.getEdgeVersions('e1');
    assert.equal(chain.versions.length, 2);
    assert.equal(s.getEdge('e1').weight, 2);
    assert.equal(s.getEdge('e1', chain.versions[0].seq).weight, 1);
  });

  test('显式新 id 即使三元组撞车也必须创建独立边（不得串改别的边）', () => {
    const s = new GraphStore();
    s.putEdge({ id: 'hot0', from: 'p1', to: 'hub', label: 'follows' });
    s.putEdge({ id: 'hot1', from: 'p1', to: 'hub', label: 'follows' }); // 同三元组但显式不同 id
    assert.ok(s.getEdge('hot0'));
    assert.ok(s.getEdge('hot1'));
    assert.equal(s.currentEdges().length, 2);
    const cmp = s.compareAdjacency({ vertex: 'hub', dir: 'in' });
    assert.equal(cmp.equal, true);
    assert.deepEqual(cmp.scanIds.sort(), ['hot0', 'hot1']);
  });

  test('不填 id 时相同三元组幂等覆盖同一条边', () => {
    const s = new GraphStore();
    const a = s.putEdge({ from: 'a', to: 'b', label: 'k', weight: 1 });
    const b = s.putEdge({ from: 'a', to: 'b', label: 'k', weight: 2 });
    assert.equal(b.edge.id, a.edge.id);
    assert.equal(s.currentEdges().length, 1);
    assert.equal(s.getEdge(a.edge.id).weight, 2);
  });

  test('删除边写 tombstone，索引与扫描仍一致', () => {
    const s = new GraphStore();
    s.seedDemo();
    const before = s.compareAdjacency({ vertex: 'alice', dir: 'both' });
    assert.equal(before.equal, true);
    const id = before.scanIds[0];
    assert.equal(s.deleteEdge(id).deleted, true);
    const after = s.compareAdjacency({ vertex: 'alice', dir: 'both' });
    assert.equal(after.equal, true);
    assert.ok(!after.scanIds.includes(id));
    assert.equal(s.getEdge(id), null);
  });
});

describe('删顶点级联', () => {
  test('同一 seq 逻辑删除全部 incident 边', () => {
    const s = new GraphStore();
    s.seedDemo();
    const incident = new Set([
      ...(s.index.inAdj.get('bob') ?? []),
      ...(s.index.outAdj.get('bob') ?? []),
    ]);
    assert.ok(incident.size > 0);
    const r = s.deleteVertex('bob');
    assert.equal(r.deleted, true);
    assert.equal(r.cascadedEdgeIds.length, incident.size);
    for (const id of incident) assert.equal(s.getEdge(id), null);
    assert.equal(s.getVertex('bob'), null);
    for (const dir of ['in', 'out', 'both']) {
      assert.equal(s.compareAdjacency({ vertex: 'bob', dir }).equal, true);
      assert.equal(s.compareAdjacency({ vertex: 'bob', dir }).scanCount, 0);
    }
  });

  test('删除后重建同名顶点可以复活', () => {
    const s = new GraphStore();
    s.addVertex('a'); s.deleteVertex('a');
    assert.equal(s.getVertex('a'), null);
    s.addVertex('a');
    assert.ok(s.getVertex('a'));
  });
});

describe('范围索引', () => {
  test('keyset 严格按 (weight,id) 且范围正确', () => {
    const idx = new RangeIndex();
    const data = [['a', 5], ['b', 1], ['c', 5], ['d', 9], ['e', -2]];
    for (const [id, w] of data) idx.add(w, id);
    const all = idx.keyset({ limit: 100 }).map((x) => x.id);
    assert.deepEqual(all, ['e', 'b', 'a', 'c', 'd']); // -2,1,5/a,5/c,9
    const page1 = idx.keyset({ min: 1, max: 5, limit: 2 });
    assert.deepEqual(page1.map((x) => x.id), ['b', 'a']);
    const page2 = idx.keyset({ min: 1, max: 5, limit: 2, resume: { w: 5, id: 'a' } });
    assert.deepEqual(page2.map((x) => x.id), ['c']);
    idx.remove('a');
    assert.equal(idx.size, 4);
  });

  test('范围查询索引路径与扫描路径一致', () => {
    const s = new GraphStore();
    s.seedDemo();
    for (const [min, max] of [[0, 50], [20, 80], [55, 200], [null, null]]) {
      const cmp = s.compareRange({ min, max });
      assert.equal(cmp.equal, true, `range ${min}-${max} should match`);
    }
  });
});

describe('游标跨越索引重建', () => {
  test('固定快照：改边 + 多次重建后翻完，恰好等于绑定 seq（GC 后仍可校验）', () => {
    const s = new GraphStore({ snapshotTtlMs: 10 ** 12 });
    for (let i = 0; i < 8; i++) s.putEdge({ id: `x${i}`, from: `n${i}`, to: 'h' });
    const open = s.openCursor({ kind: 'adjacency', vertex: 'h', dir: 'in', strategy: 'snapshot', pageSize: 2 });
    const cid = open.cursorId;
    s.putEdge({ from: 'zz', to: 'h' });
    s.putEdge({ id: 'x1', weight: 5 });
    s.deleteEdge('x3');
    s.rebuildIndex(); s.rebuildIndex();
    let r = open;
    let guard = 0;
    while (!r.done && r.status !== 'expired' && guard++ < 50) r = s.nextCursor(cid);
    assert.equal(r.status, 'completed');
    s.gc({ maxVersionsPerEdge: 2 }); // 即使激进 GC，boundIds oracle 仍可校验
    const chk = s.checkCursor(cid);
    assert.equal(chk.complete, true);
    assert.equal(chk.expectedCount, 8);
  });

  test('restart：重建给确定 CURSOR_EXPIRED，重启去重后等于最终状态', () => {
    const s = new GraphStore();
    s.seedDemo();
    const open = s.openCursor({ kind: 'range', strategy: 'restart', pageSize: 3 });
    s.rebuildIndex();
    const r1 = s.nextCursor(open.cursorId);
    const r2 = s.nextCursor(open.cursorId);
    assert.equal(r1.status, 'expired');
    assert.equal(r1.code, 'CURSOR_EXPIRED');
    assert.equal(r1.deterministic, true);
    assert.equal(r2.code, 'CURSOR_EXPIRED'); // 重复询问结果稳定

    const fresh = s.restartCursor(open.cursorId, { strategy: 'restart' });
    assert.ok(fresh.cursorId);
    // 排空
    let cur = fresh; const ids = new Set(cur.items.map((e) => e.id));
    let g = 0;
    while (!cur.done && cur.status !== 'expired' && g++ < 50) {
      cur = s.nextCursor(fresh.cursorId);
      for (const e of cur.items ?? []) ids.add(e.id);
    }
    const expected = s.rangeQuery({ via: 'scan' }).edges.map((e) => e.id).sort();
    assert.deepEqual([...ids].sort(), expected);
  });
});

describe('版本 GC 与确定性失效', () => {
  test('TTL 过期给 SNAPSHOT_EXPIRED', () => {
    let now = 5_000;
    const s = new GraphStore({ now: () => now, snapshotTtlMs: 100 });
    s.seedDemo();
    const c = s.openCursor({ kind: 'range', strategy: 'snapshot', pageSize: 2 });
    now += 101;
    const r = s.nextCursor(c.cursorId);
    assert.equal(r.status, 'expired');
    assert.equal(r.code, 'SNAPSHOT_EXPIRED');
  });

  test('硬上限回收老快照 -> SNAPSHOT_RECLAIMED，且链长 <= cap', () => {
    const s = new GraphStore({ snapshotTtlMs: 10 ** 12, maxVersionsPerEdge: 3 });
    s.putEdge({ id: 'hot', from: 'a', to: 'b', weight: 1 });
    const c = s.openCursor({ kind: 'adjacency', vertex: 'b', dir: 'in', strategy: 'snapshot', pageSize: 1 });
    for (let i = 0; i < 20; i++) s.putEdge({ id: 'hot', weight: i + 2 });
    s.gc();
    assert.ok(s.getEdgeVersions('hot').versionCount <= 3);
    const r = s.nextCursor(c.cursorId);
    assert.equal(r.status, 'expired');
    assert.ok(['SNAPSHOT_RECLAIMED', 'SNAPSHOT_EXPIRED'].includes(r.code));
  });

  test('GC 上界不随总写入无限增长；已删边 tombstone 最终整链清除', () => {
    const s = new GraphStore({ historyWindow: 3, maxVersionsPerEdge: 4, snapshotTtlMs: 10 ** 12 });
    for (let i = 0; i < 300; i++) {
      s.putEdge({ id: `k${i % 8}`, from: 'a', to: `b${i % 8}`, weight: i });
      if (i % 30 === 0) s.gc();
    }
    // 删除一条边并越过历史窗口
    s.deleteEdge('k0');
    for (let i = 0; i < 10; i++) s.putEdge({ from: 'x', to: 'y' });
    s.gc();
    for (const ch of s.edges.values()) assert.ok(ch.versions.length <= 4);
    assert.ok(s._countRetainedVersions() <= s.edges.size * 4);
  });

  test('快照之后才诞生的新边不会被误判为“不可重建”', () => {
    const s = new GraphStore({ snapshotTtlMs: 10 ** 12, maxVersionsPerEdge: 3, historyWindow: 2 });
    const c = s.openCursor({ kind: 'range', strategy: 'snapshot', pageSize: 1 });
    for (let i = 0; i < 10; i++) s.putEdge({ from: 'n', to: 'm', weight: i }); // 全新链，bornSeq > snapSeq
    s.gc();
    // 游标仍应可读（新边在快照时刻确定不存在），不被错误 expire
    const r = s.nextCursor(c.cursorId);
    assert.notEqual(r.code, 'SNAPSHOT_RECLAIMED');
  });

  test('默认写入路径自动 GC：从不手动 gc，热链每次写入后仍 <= 硬上限', () => {
    const s = new GraphStore({ maxVersionsPerEdge: 3, historyWindow: 100, autoGcEvery: 1000, snapshotTtlMs: 10 ** 12 });
    let maxSeen = 0;
    for (let i = 0; i < 300; i++) {
      s.putEdge({ id: 'hot', from: 'a', to: 'b', weight: i });
      const n = s.getEdgeVersions('hot').versionCount;
      maxSeen = Math.max(maxSeen, n);
      assert.ok(n <= 3, `第 ${i} 次写入后链长 ${n} 超过硬上限（超链应立即触发 GC）`);
    }
    assert.equal(maxSeen, 3);
  });

  test('节奏自动 GC：不手动 gc，越过窗口的墓碑整链被自动清除', () => {
    const s = new GraphStore({ historyWindow: 2, autoGcEvery: 4, maxVersionsPerEdge: 5, snapshotTtlMs: 10 ** 12 });
    s.putEdge({ id: 'gone', from: 'a', to: 'b' });
    s.deleteEdge('gone');
    assert.ok(s.edges.has('gone')); // 刚删，墓碑尚在窗口内
    for (let i = 0; i < 12; i++) s.putEdge({ id: `f${i}`, from: 'x', to: 'y' });
    assert.equal(s.edges.has('gone'), false, '越过 historyWindow 后墓碑链应被自动 GC 整链移除');
  });

  test('自动 GC 硬上限回收长持快照：下一页得到确定 SNAPSHOT_RECLAIMED', () => {
    const s = new GraphStore(); // 默认 maxVersionsPerEdge=12, autoGc 开
    s.putEdge({ id: 'hot', from: 'a', to: 'b', weight: 0 });
    const c = s.openCursor({ kind: 'adjacency', vertex: 'b', dir: 'in', strategy: 'snapshot', pageSize: 1 });
    for (let i = 1; i <= 40; i++) s.putEdge({ id: 'hot', weight: i }); // 从不手动 gc
    const r = s.nextCursor(c.cursorId);
    assert.equal(r.status, 'expired');
    assert.equal(r.code, 'SNAPSHOT_RECLAIMED');
    assert.equal(r.deterministic, true);
  });
});

describe('全量带种子验证报告', () => {
  test('runVerification 全部不变量通过', { timeout: 30000 }, () => {
    const report = runVerification({ iterations: 200, seed: 1234 });
    assert.equal(report.ok, true, JSON.stringify(report.suites.filter((x) => !x.pass), null, 2));
    for (const suite of report.suites) assert.equal(suite.pass, true, suite.name);
    assert.equal(report.tradeoff.ok, true);
    assert.equal(report.tradeoff.rows[0].missedNeighbors, 0);
    assert.equal(report.tradeoff.rows[1].missedNeighbors, 0);
  });
});

describe('HTTP API + 并发改边', () => {
  let server, base;
  before(async () => {
    server = createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { await new Promise((r) => server.close(r)); });

  test('静态页与健康检查', async () => {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    const idx = await fetch(`${base}/`);
    assert.equal(idx.status, 200);
    assert.match(idx.headers.get('content-type'), /text\/html/);
  });

  test('并发增/覆盖/删/重建后，所有顶点索引==扫描', { timeout: 20000 }, async () => {
    await fetch(`${base}/api/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ demo: true }) });
    const state0 = await (await fetch(`${base}/api/state`)).json();
    const verts = state0.vertices;

    const jobs = [];
    const rng = mulberry32(7);
    for (let i = 0; i < 240; i++) {
      const v = () => verts[Math.floor(rng() * verts.length)];
      const r = rng();
      if (r < 0.6) jobs.push(fetch(`${base}/api/edges`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: v(), to: v(), label: 'k', weight: i }) }));
      else if (r < 0.8) jobs.push(fetch(`${base}/api/rebuild-index`, { method: 'POST' }));
      else jobs.push(fetch(`${base}/api/chaos/step`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    }
    await Promise.all(jobs);

    const state = await (await fetch(`${base}/api/state`)).json();
    assert.ok(state.edges.length > 0);
    for (const vertex of state.vertices) {
      for (const dir of ['in', 'out', 'both']) {
        const c = await (await fetch(`${base}/api/compare?vertex=${encodeURIComponent(vertex)}&dir=${dir}`)).json();
        assert.equal(c.compare.equal, true, `mismatch at ${vertex}/${dir}: ${JSON.stringify(c.compare.missingInIndex)}`);
      }
    }
  });

  test('HTTP 游标跨越重建返回确定码', async () => {
    const open = await (await fetch(`${base}/api/cursors`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'range', strategy: 'restart', pageSize: 1 }),
    })).json();
    await fetch(`${base}/api/rebuild-index`, { method: 'POST' });
    const next = await (await fetch(`${base}/api/cursors/${open.cursor.cursorId}/next`, { method: 'POST' })).json();
    assert.equal(next.cursor.code, 'CURSOR_EXPIRED');
  });

  test('HTTP /api/verify 返回报告', async () => {
    const res = await fetch(`${base}/api/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ iterations: 60 }) });
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.report.headline.includes('全部通过'));
  });
});
