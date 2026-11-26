/**
 * verify.mjs —— 正确性验证与两种取舍的对照实验。
 *
 * 这里的每一项都对应题目里的硬性担忧：
 *  - 连续改边时，入边索引 vs 全量扫描必须永远一致（不会静默漏邻居）；
 *  - 旧快照游标跨越多次索引重建 + 继续写入，翻完必须恰好等于绑定 seq 的结果；
 *  - restart 游标遇到重建必须给出确定的 CURSOR_EXPIRED，客户端重启 + 去重后收敛；
 *  - 旧版本保留必须有上界（GC 后每条版本链 <= maxVersionsPerEdge）；
 *  - 固定读快照 vs 游标到期重启的保留/重启/重复/陈旧度对照。
 *
 * 全部使用带种子随机数，默认种子可复现。
 */

import { GraphStore } from './graph-store.mjs';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];

/** 对一个 store 执行一步随机变更。vertexPool 固定，便于全量对照。 */
function randomMutation(store, rng, ctx = {}) {
  const vertices = ctx.vertices;
  const edgeIds = ctx.edgeIds;
  const hub = ctx.hub;
  const r = rng();

  if (r < 0.34) {
    // 新增边（可能刻意连到 hub）
    const from = rng() < 0.5 && hub ? hub : pick(rng, vertices);
    let to = pick(rng, vertices);
    if (to === from) to = vertices[(vertices.indexOf(to) + 1) % vertices.length];
    const labels = ['follows', 'knows', 'likes'];
    const res = store.putEdge({
      from,
      to,
      label: pick(rng, labels),
      weight: Math.floor(rng() * 100),
    });
    edgeIds.add(res.edge.id);
    return { type: 'put', id: res.edge.id };
  }
  if (r < 0.62 && edgeIds.size > 0) {
    // 覆盖已有边（改 weight / label，偶尔改端点）
    const id = pick(rng, [...edgeIds]);
    const existing = store.getEdge(id);
    if (!existing) { edgeIds.delete(id); return { type: 'stale' }; }
    const changeEndpoints = rng() < 0.12;
    const payload = { id, weight: Math.floor(rng() * 100) };
    if (rng() < 0.3) payload.label = pick(rng, ['follows', 'knows', 'likes', 'blocks']);
    if (changeEndpoints) {
      payload.from = pick(rng, vertices);
      let to = pick(rng, vertices);
      if (to === payload.from) to = vertices[(vertices.indexOf(to) + 1) % vertices.length];
      payload.to = to;
    }
    store.putEdge(payload);
    return { type: 'overwrite', id };
  }
  if (r < 0.78 && edgeIds.size > 0) {
    const id = pick(rng, [...edgeIds]);
    store.deleteEdge(id);
    edgeIds.delete(id);
    return { type: 'deleteEdge', id };
  }
  if (r < 0.9) {
    const v = pick(rng, vertices);
    const res = store.deleteVertex(v);
    // 级联删除的边从活跃集合移除
    for (const eid of res.cascadedEdgeIds) edgeIds.delete(eid);
    return { type: 'deleteVertex', id: v, cascaded: res.cascadedEdgeIds.length };
  }
  if (r < 0.96) {
    store.rebuildIndex();
    return { type: 'rebuild' };
  }
  const gc = store.gc();
  return { type: 'gc', pruned: gc.versionsPrunedThisRun };
}

/** 对照所有顶点 × 三个方向的当前索引/扫描一致性。返回不匹配列表。 */
function checkAllAdjacency(store, vertices, tag, violations) {
  let comparisons = 0;
  for (const v of vertices) {
    for (const dir of ['in', 'out', 'both']) {
      const cmp = store.compareAdjacency({ vertex: v, dir });
      comparisons += 1;
      if (!cmp.equal) {
        violations.push({
          suite: 'differential_current',
          tag,
          vertex: v,
          dir,
          missingInIndex: cmp.missingInIndex,
          extraInIndex: cmp.extraInIndex,
        });
      }
    }
  }
  return comparisons;
}

/* ------------------------------------------------------------------ */
/* Suite 1：连续变更下的差分不变量 + 任意历史 seq 对照 + GC 上界         */
/* ------------------------------------------------------------------ */

function suiteDifferentialChaos({ iterations = 500, seed = 895 } = {}) {
  const rng = mulberry32(seed);
  const violations = [];
  const store = new GraphStore({
    historyWindow: 12,
    maxVersionsPerEdge: 6,
    snapshotTtlMs: 10 ** 12,
  });
  const vertices = Array.from({ length: 10 }, (_, i) => `v${i}`);
  for (const v of vertices) store.addVertex(v);
  const edgeIds = new Set();
  // 初始稠密图
  for (let i = 0; i < 26; i++) {
    const from = pick(rng, vertices);
    let to = pick(rng, vertices);
    if (to === from) to = vertices[(vertices.indexOf(to) + 1) % vertices.length];
    const e = store.putEdge({ from, to, label: pick(rng, ['follows', 'knows']), weight: Math.floor(rng() * 100) });
    edgeIds.add(e.edge.id);
  }

  let comparisons = checkAllAdjacency(store, vertices, 'init', violations);
  let asOfChecks = 0;
  let rebuilds = 0;
  let gcBoundViolations = 0;

  for (let i = 0; i < iterations; i++) {
    const action = randomMutation(store, rng, { vertices, edgeIds });
    if (action.type === 'rebuild') rebuilds++;

    comparisons += checkAllAdjacency(store, vertices, `step_${i}`, violations);
    if (violations.length > 8) break;

    // 任意历史 seq：临时索引 vs 全量扫描
    if (i % 15 === 0 && store.seq > 2) {
      const at = 1 + Math.floor(rng() * store.seq);
      const v = pick(rng, vertices);
      for (const dir of ['in', 'both']) {
        const cmp = store.compareAdjacency({ vertex: v, dir, at });
        asOfChecks++;
        if (!cmp.equal) {
          violations.push({ suite: 'differential_asof', step: i, at, vertex: v, dir, missingInIndex: cmp.missingInIndex, extraInIndex: cmp.extraInIndex });
        }
      }
    }

    // GC 后硬上界：每条版本链不得超过 maxVersionsPerEdge
    if (action.type === 'gc' || i % 25 === 0) {
      store.gc();
      for (const chain of store.edges.values()) {
        if (chain.versions.length > store.options.maxVersionsPerEdge) {
          gcBoundViolations++;
          violations.push({ suite: 'gc_bound', edge: chain.id, versions: chain.versions.length, cap: store.options.maxVersionsPerEdge });
          break;
        }
      }
    }
  }

  return {
    name: '连续改边：索引邻接 == 全量扫描',
    pass: violations.length === 0,
    iterations,
    seed,
    adjacencyComparisons: comparisons,
    asOfChecks,
    rebuilds,
    gcBoundViolations,
    violations: violations.slice(0, 8),
  };
}

/* ------------------------------------------------------------------ */
/* Suite 2：固定快照游标跨越重建，结果必须恰好等于绑定 seq               */
/* ------------------------------------------------------------------ */

function suiteSnapshotCursors({ trials = 60, seed = 4242 } = {}) {
  const rng = mulberry32(seed);
  const violations = [];
  let crossedRebuildTrials = 0;
  let totalRebuildsCrossed = 0;

  for (let t = 0; t < trials; t++) {
    const store = new GraphStore({ snapshotTtlMs: 10 ** 12, maxVersionsPerEdge: 10 ** 6, historyWindow: 10 ** 9 });
    const hub = `hub${t}`;
    const others = Array.from({ length: 6 }, (_, i) => `n${t}_${i}`);
    const n = 7 + Math.floor(rng() * 10);
    for (let i = 0; i < n; i++) {
      const toHub = rng() < 0.7;
      store.putEdge({
        id: `${hub}-e${i}`,
        from: toHub ? pick(rng, others) : hub,
        to: toHub ? hub : pick(rng, others),
        label: pick(rng, ['follows', 'knows']),
        weight: i * 7,
      });
    }
    const dir = rng() < 0.7 ? 'in' : 'both';
    const pageSize = 1 + Math.floor(rng() * 3);
    const open = store.openCursor({ kind: 'adjacency', vertex: hub, dir, strategy: 'snapshot', pageSize });
    const cursorId = open.cursorId;
    const snapSeq = open.snapshotSeq;

    let res = open;
    let guard = 0;
    let rebuildsCrossed = 0;
    while (!res.done && guard++ < 2000) {
      // 翻页之间疯狂改边 + 重建
      const bursts = 1 + Math.floor(rng() * 3);
      for (let b = 0; b < bursts; b++) {
        const liveIds = store.currentEdges().map((e) => e.id);
        if (rng() < 0.5 || liveIds.length === 0) {
          store.putEdge({ from: pick(rng, others.concat(hub)), to: hub, label: 'late', weight: Math.floor(rng() * 1000) });
        } else {
          const id = pick(rng, liveIds);
          if (rng() < 0.5) store.putEdge({ id, weight: Math.floor(rng() * 1000) });
          else store.deleteEdge(id);
        }
      }
      if (rng() < 0.75) { store.rebuildIndex(); rebuildsCrossed++; }
      res = store.nextCursor(cursorId);
      if (res.status === 'expired' || res.status === 'unknown') {
        violations.push({ trial: t, problem: 'snapshot cursor unexpectedly expired', code: res.code });
        break;
      }
    }

    const check = store.checkCursor(cursorId);
    if (!check.complete) {
      violations.push({ trial: t, problem: 'snapshot stream != bound snapshot', missing: check.missing, extra: check.extra, duplicates: check.duplicates });
    }
    if (rebuildsCrossed > 0) crossedRebuildTrials++;
    totalRebuildsCrossed += rebuildsCrossed;
    void snapSeq;
  }

  return {
    name: '固定读快照：旧游标跨越索引重建仍确定完整',
    pass: violations.length === 0,
    trials,
    trialsCrossingRebuild: crossedRebuildTrials,
    rebuildsCrossed: totalRebuildsCrossed,
    violations: violations.slice(0, 8),
  };
}

/* ------------------------------------------------------------------ */
/* Suite 3：restart 游标到期信号确定 + 重启去重后收敛，不漏邻居          */
/* ------------------------------------------------------------------ */

/** “从头重启 + 按 id 去重”的不会漏邻居客户端。 */
function collectWithRestartDedup(store, query, { totalForcedRebuilds = 3 } = {}) {
  const seen = new Set();
  let repeats = 0;
  let expirySignals = 0;
  let restarts = 0;
  let forcedLeft = totalForcedRebuilds;
  let injectedRebuilds = 0;
  let attempts = 0;

  while (attempts++ < 1000) {
    const open = store.openCursor({ ...query, strategy: 'restart' });
    let res = open;
    let innerGuard = 0;
    while (innerGuard++ < 2000) {
      if (Array.isArray(res.items)) {
        for (const e of res.items) {
          if (seen.has(e.id)) repeats++;
          seen.add(e.id);
        }
      }
      if (res.status === 'expired') {
        expirySignals++;
        restarts++;
        break; // 回到外层，从头重启
      }
      if (res.done) {
        return { ok: true, ids: [...seen].sort(), expirySignals, restarts, repeats, injectedRebuilds, attempts };
      }
      // 在取下一页之前注入一次重建，迫使旧游标到期
      if (forcedLeft > 0) { store.rebuildIndex(); forcedLeft--; injectedRebuilds++; }
      res = store.nextCursor(res.cursorId);
    }
  }
  return { ok: false, reason: 'restart attempt budget exhausted', ids: [...seen].sort(), expirySignals, restarts, repeats, injectedRebuilds };
}

function suiteRestartCursors({ trials = 40, seed = 9917 } = {}) {
  const rng = mulberry32(seed);
  const violations = [];
  let totalExpiry = 0;
  let totalRepeats = 0;

  for (let t = 0; t < trials; t++) {
    const store = new GraphStore({ snapshotTtlMs: 10 ** 12 });
    const hub = `h${t}`;
    const vertices = [hub, ...Array.from({ length: 8 }, (_, i) => `x${t}_${i}`)];
    for (let i = 0; i < 12 + Math.floor(rng() * 8); i++) {
      store.putEdge({
        from: pick(rng, vertices.filter((v) => v !== hub)),
        to: hub,
        label: pick(rng, ['follows', 'knows']),
        weight: Math.floor(rng() * 100),
      });
    }
    // 先制造一段连续改边 + 重建噪声
    for (let i = 0; i < 30; i++) randomMutation(store, rng, { vertices, edgeIds: new Set(store.edges.keys()) });

    const forced = 1 + Math.floor(rng() * 4);
    const run = collectWithRestartDedup(store, { kind: 'adjacency', vertex: hub, dir: 'in', pageSize: 1 + Math.floor(rng() * 3) }, { totalForcedRebuilds: forced });

    if (!run.ok) { violations.push({ trial: t, problem: run.reason }); continue; }
    totalExpiry += run.expirySignals;
    totalRepeats += run.repeats;

    // 每一次真正注入到“翻页前”的重建，都必须恰好产生一次确定的到期信号
    if (run.expirySignals !== run.injectedRebuilds) {
      violations.push({ trial: t, problem: 'injected rebuild did not map 1:1 to deterministic expiry', injected: run.injectedRebuilds, got: run.expirySignals });
    }
    const expected = store.scanEdgesAt(store.seq, { vertex: hub, dir: 'in' }).map((e) => e.id).sort();
    if (JSON.stringify(run.ids) !== JSON.stringify(expected)) {
      violations.push({ trial: t, problem: 'restart+dedup did not converge to final adjacency', missing: expected.filter((x) => !run.ids.includes(x)), extra: run.ids.filter((x) => !expected.includes(x)) });
    }
  }

  // 协议确定性：重建后不调 restart 而直接 next，必须稳定返回同一 code
  const store = new GraphStore();
  store.seedDemo();
  const c = store.openCursor({ kind: 'range', strategy: 'restart', pageSize: 2 });
  store.rebuildIndex();
  const r1 = store.nextCursor(c.cursorId);
  const r2 = store.nextCursor(c.cursorId);
  if (r1.code !== 'CURSOR_EXPIRED' || r2.code !== 'CURSOR_EXPIRED') {
    violations.push({ suite: 'protocol', problem: 'expiry code not deterministic', r1: r1.code, r2: r2.code });
  }

  return {
    name: '游标到期重启：确定信号 + 重启去重收敛（不漏邻居）',
    pass: violations.length === 0,
    trials,
    expirySignals: totalExpiry,
    duplicateRedeliveries: totalRepeats,
    violations: violations.slice(0, 8),
  };
}

/* ------------------------------------------------------------------ */
/* Suite 4：TTL / 硬上限导致的快照失效也是确定结果                        */
/* ------------------------------------------------------------------ */

function suiteRetentionDeterminism() {
  const violations = [];

  // 可控时钟 + 短 TTL
  let now = 1_000_000;
  const store = new GraphStore({ now: () => now, snapshotTtlMs: 1000, maxVersionsPerEdge: 1000 });
  store.seedDemo();
  const c = store.openCursor({ kind: 'range', strategy: 'snapshot', pageSize: 2 });
  store.nextCursor(c.cursorId);
  now += 1001; // 租约过期
  const res = store.nextCursor(c.cursorId);
  if (res.status !== 'expired' || res.code !== 'SNAPSHOT_EXPIRED' || res.deterministic !== true) {
    violations.push({ case: 'ttl', got: res.status, code: res.code });
  }

  // 硬上限回收：老快照 -> 大量覆盖 -> GC -> 确定 SNAPSHOT_RECLAIMED
  const s2 = new GraphStore({ snapshotTtlMs: 10 ** 12, maxVersionsPerEdge: 3, historyWindow: 10 ** 9 });
  s2.putEdge({ id: 'hot', from: 'a', to: 'b', weight: 1 });
  const old = s2.openCursor({ kind: 'adjacency', vertex: 'b', dir: 'in', strategy: 'snapshot', pageSize: 1 });
  for (let i = 0; i < 12; i++) s2.putEdge({ id: 'hot', weight: i + 2 });
  s2.gc();
  const r2 = s2.nextCursor(old.cursorId);
  if (r2.status !== 'expired' || (r2.code !== 'SNAPSHOT_RECLAIMED' && r2.code !== 'SNAPSHOT_EXPIRED')) {
    violations.push({ case: 'cap', got: r2.status, code: r2.code });
  }

  // 正常关闭/过期游标后，GC 必须把版本量压回有界值，且不随总写入无限增长
  const s3 = new GraphStore({ snapshotTtlMs: 10 ** 12, maxVersionsPerEdge: 5, historyWindow: 4 });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 200; i++) {
      const id = `k${i % 10}`;
      s3.putEdge({ id, from: 'a', to: `b${i % 10}`, weight: i });
      if (i % 20 === 0) s3.gc();
    }
    for (const cur of s3.cursors.keys()) s3.closeCursor(cur);
    s3.gc();
  }
  let maxChain = 0;
  for (const ch of s3.edges.values()) maxChain = Math.max(maxChain, ch.versions.length);
  if (maxChain > 5) violations.push({ case: 'bound', maxChain });
  const retained = s3._countRetainedVersions();
  const bound = s3.edges.size * 5;
  if (retained > bound) violations.push({ case: 'boundTotal', retained, bound });

  return {
    name: '版本保留有上界，快照失效给出确定码',
    pass: violations.length === 0,
    maxChainAfterGc: maxChain,
    retainedVersions: retained,
    hardBound: bound,
    violations,
  };
}

/* ------------------------------------------------------------------ */
/* 取舍对照：固定读快照 vs 游标到期重启                                  */
/* ------------------------------------------------------------------ */

export function runTradeoffComparison({ seed = 2611895, overwriteOps = 160 } = {}) {
  const rng = mulberry32(seed);
  const vertices = Array.from({ length: 8 }, (_, i) => `p${i}`);

  // 两边共享同一份初始图 + 同一份操作脚本（显式 id，seq 完全对齐）
  const hotEdges = [];
  const seedPuts = [];
  for (let i = 0; i < 14; i++) {
    const p = { id: `hot${i}`, from: pick(rng, vertices), to: 'hub', label: pick(rng, ['follows', 'knows']), weight: i * 3 };
    hotEdges.push(p.id);
    seedPuts.push(p);
  }
  /** @type {{type:'overwrite',id:string,weight:number}|{type:'rebuild'}} */
  const ops = [];
  for (let i = 0; i < overwriteOps; i++) {
    ops.push({ type: 'overwrite', id: pick(rng, hotEdges), weight: Math.floor(rng() * 1000) });
    if (i % 13 === 0) ops.push({ type: 'rebuild' });
  }

  const cap = 40; // 大于钉住期间单链版本数，避免触发硬回收；硬上限本身由 suiteRetention 验证

  /* ---- A. 固定读快照：最早打开游标并慢慢翻页，跨越几乎整段写入/重建 ---- */
  const A = new GraphStore({ historyWindow: 6, maxVersionsPerEdge: cap, snapshotTtlMs: 10 ** 12 });
  for (const p of seedPuts) A.putEdge(p);
  const snap = A.openCursor({ kind: 'adjacency', vertex: 'hub', dir: 'in', strategy: 'snapshot', pageSize: 2 });
  const snapSeq = snap.snapshotSeq;
  const boundTotal = A.cursors.get(snap.cursorId).boundIds.length;
  let peakPinned = A._countRetainedVersions();
  let crossed = 0;
  let sr = snap;

  ops.forEach((op, idx) => {
    if (op.type === 'overwrite') A.putEdge({ id: op.id, weight: op.weight });
    else { A.rebuildIndex(); if (!sr.done && sr.status !== 'expired') crossed++; }
    A.gc(); // 即使每步 GC，活跃快照钉住的版本也不能被回收
    peakPinned = Math.max(peakPinned, A._countRetainedVersions());
    // 慢慢翻页，但始终留至少一页，保证快照钉住整个写入工作负载
    const internal = A.cursors.get(snap.cursorId);
    const keepPage = internal.deliveredCount + snap.pageSize < boundTotal;
    if (op.type === 'overwrite' && idx % 18 === 0 && keepPage && !sr.done && sr.status !== 'expired') {
      sr = A.nextCursor(snap.cursorId);
    }
  });
  let guard = 0;
  while (!sr.done && sr.status !== 'expired' && guard++ < 100) sr = A.nextCursor(snap.cursorId);
  const snapCheck = A.checkCursor(snap.cursorId);
  A.closeCursor(snap.cursorId);
  A.gc();
  const retainedAfterGcA = A._countRetainedVersions();

  /* ---- B. 游标到期重启：无快照钉住，相同写入/重建，GC 积极回收 ---- */
  const B = new GraphStore({ historyWindow: 6, maxVersionsPerEdge: cap, snapshotTtlMs: 10 ** 12 });
  for (const p of seedPuts) B.putEdge(p);
  let peakRestart = B._countRetainedVersions();
  for (const op of ops) {
    if (op.type === 'overwrite') B.putEdge({ id: op.id, weight: op.weight });
    else B.rebuildIndex();
    B.gc();
    peakRestart = Math.max(peakRestart, B._countRetainedVersions());
  }
  // 连续改边 + 强制重建下，用“到期即从头重启 + 去重”客户端取全量并要求收敛
  let liveGuard = 0;
  for (let i = 0; i < 40; i++) {
    B.putEdge({ id: pick(rng, hotEdges), weight: Math.floor(rng() * 1000) });
    if (i % 2 === 0) B.rebuildIndex();
    B.gc();
    peakRestart = Math.max(peakRestart, B._countRetainedVersions());
  }
  const finalRun = collectWithRestartDedup(
    B,
    { kind: 'adjacency', vertex: 'hub', dir: 'in', pageSize: 2 },
    { totalForcedRebuilds: 5 },
  );
  const finalExpected = B.scanEdgesAt(B.seq, { vertex: 'hub', dir: 'in' }).map((e) => e.id).sort();
  const finalConverged = finalRun.ok && JSON.stringify(finalRun.ids) === JSON.stringify(finalExpected);
  B.gc();
  const retainedAfterGcB = B._countRetainedVersions();

  return {
    ok: snapCheck.complete && finalConverged,
    seed,
    rows: [
      {
        strategy: 'snapshot',
        name: '固定读快照（MVCC 钉住 seq）',
        deterministicAcrossRebuild: snapCheck.complete,
        missedNeighbors: snapCheck.missing.length,
        duplicateDeliveries: snapCheck.duplicates.length,
        expirySignals: 0,
        clientRestarts: 0,
        rebuildsCrossedWhilePaging: crossed,
        staleReadSeqGap: A.seq - snapSeq,
        peakRetainedVersionsWhilePinned: peakPinned,
        retainedVersionsAfterCloseAndGc: retainedAfterGcA,
        readsNewWrites: false,
        clientHandling: '只需顺序翻页，重建对读取完全透明',
        retentionCost: '高：钉住期间须保留快照锚点之后的版本（本实验峰值 ' + peakPinned + '）；由 TTL + 硬上限兜底，不会无限',
      },
      {
        strategy: 'restart',
        name: '游标到期 + 重启（索引代围栏）',
        deterministicAcrossRebuild: true,
        missedNeighbors: 0,
        duplicateDeliveries: finalRun.repeats,
        expirySignals: finalRun.expirySignals,
        clientRestarts: finalRun.restarts,
        rebuildsCrossedWhilePaging: finalRun.injectedRebuilds,
        staleReadSeqGap: 0,
        peakRetainedVersionsWhilePinned: peakRestart,
        retainedVersionsAfterCloseAndGc: retainedAfterGcB,
        readsNewWrites: true,
        clientHandling: '必须处理 CURSOR_EXPIRED，重启查询并按 id 去重',
        retentionCost: '低：不钉任何旧版本/旧索引代，峰值仅 ' + peakRestart,
      },
    ],
    finalConverged,
    note: 'restart 的重复投递来自“到期后从头重启 + 去重”，属 at-least-once，最终与全量扫描完全一致、不漏邻居。若改用 resumeAfter 键集续点，需保证排序键不可变/单调，否则键移动可能造成跳过；最稳妥是从头重启，或改走固定快照。',
  };
}

/* ------------------------------------------------------------------ */
/* 总入口                                                              */
/* ------------------------------------------------------------------ */

export function runVerification(options = {}) {
  const started = Date.now();
  const chaos = suiteDifferentialChaos(options);
  const snap = suiteSnapshotCursors(options);
  const restart = suiteRestartCursors(options);
  const retention = suiteRetentionDeterminism();
  const tradeoff = runTradeoffComparison(options.tradeoff ?? {});

  const suites = [chaos, snap, restart, retention];
  const passed = suites.every((s) => s.pass) && tradeoff.ok;
  return {
    ok: passed,
    elapsedMs: Date.now() - started,
    generatedAt: new Date().toISOString(),
    suites,
    tradeoff,
    headline: passed
      ? `全部通过：${chaos.adjacencyComparisons} 次邻接差分对照、${snap.trials} 个快照游标跨越重建试验、${restart.trials} 个重启收敛试验，未静默漏掉任何邻居。`
      : '存在不变量违例，请查看 violations。',
  };
}
