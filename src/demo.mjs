/**
 * demo.mjs —— 在隔离 store 上跑一段写死的“旧游标跨越索引重建”脚本，
 * 返回可在操作页逐步回放的时间线。不影响控制台正在操作的实时图。
 */
import { GraphStore } from './graph-store.mjs';

function ids(res) {
  return (res?.items ?? []).map((e) => e.id);
}

export function scriptedSnapshotDemo() {
  const store = new GraphStore({ snapshotTtlMs: 10 ** 12 });
  const timeline = [];
  const push = (entry) => timeline.push({ at: timeline.length + 1, ...entry });

  for (let i = 0; i < 6; i++) store.putEdge({ id: `x${i}`, from: `n${i}`, to: 'hub', label: 'follows', weight: i });

  const open = store.openCursor({ kind: 'adjacency', vertex: 'hub', dir: 'in', strategy: 'snapshot', pageSize: 2 });
  const cid = open.cursorId;
  push({ tone: 'accent', icon: '📸', title: `打开固定读快照游标`, detail: `snapshotSeq=${open.snapshotSeq}，绑定 indexGen=${open.boundGen}，pageSize=2`, page: ids(open), status: open.status });

  store.putEdge({ id: 'z_late', from: 'n9', to: 'hub', weight: 50 });
  push({ tone: 'muted', icon: '➕', title: '快照之后新增邻居 z_late', detail: '已提交到最新状态，但对本快照不可见' });
  store.putEdge({ id: 'x2', weight: 999 });
  push({ tone: 'muted', icon: '✏️', title: '覆盖边 x2（weight→999）', detail: '追加 put 版本，旧版本保留' });
  store.rebuildIndex();
  store.rebuildIndex();
  push({ tone: 'warn', icon: '🧱', title: '连续重建入边索引两次', detail: `indexGen 0 → ${store.index.gen}（Copy-on-Write 后原子换入）` });

  let r = store.nextCursor(cid);
  push({ tone: r.crossedRebuild ? 'ok' : 'muted', icon: '📄', title: '继续翻页（第 2 页）', detail: `crossedRebuild=${r.crossedRebuild}，仍读 snapshotSeq=${r.snapshotSeq}`, page: ids(r), status: r.status });

  store.deleteEdge('x4');
  push({ tone: 'danger', icon: '🗑️', title: '删除边 x4', detail: '最新状态中 x4 已删除，但快照里它仍存在' });
  store.rebuildIndex();
  push({ tone: 'warn', icon: '🧱', title: '再次重建索引', detail: `indexGen → ${store.index.gen}` });

  r = store.nextCursor(cid);
  push({ tone: 'ok', icon: '📄', title: '继续翻页（第 3 页）', detail: '固定快照仍确定返回 x4、x5 —— 这正是快照时刻的真相', page: ids(r), status: r.status });

  r = store.nextCursor(cid);
  push({ tone: r.done ? 'ok' : 'muted', icon: '🏁', title: '取完剩余页', detail: `done=${r.done}`, page: ids(r), status: r.status });

  const check = store.checkCursor(cid);
  push({
    tone: check.complete ? 'ok' : 'danger',
    icon: check.complete ? '✅' : '❌',
    title: '完整性校验',
    detail: check.complete
      ? `投递序列恰好等于绑定快照的 ${check.expectedCount} 条邻接边；z_late 不出现，x4 仍出现；无遗漏/重复/多余。`
      : '不一致：' + JSON.stringify({ missing: check.missing, extra: check.extra }),
  });

  return { strategy: 'snapshot', timeline, check, finalCurrentNeighbors: store.compareAdjacency({ vertex: 'hub', dir: 'in' }).scanIds };
}

export function scriptedRestartDemo() {
  const store = new GraphStore({ snapshotTtlMs: 10 ** 12 });
  const timeline = [];
  const push = (entry) => timeline.push({ at: timeline.length + 1, ...entry });

  for (let i = 0; i < 6; i++) store.putEdge({ id: `x${i}`, from: `n${i}`, to: 'hub', label: 'follows', weight: i });

  let open = store.openCursor({ kind: 'adjacency', vertex: 'hub', dir: 'in', strategy: 'restart', pageSize: 2 });
  let cid = open.cursorId;
  const delivered = new Set(ids(open));
  let duplicates = 0;
  let expirySignals = 0;
  let restarts = 0;
  push({ tone: 'accent', icon: '🔁', title: '打开“到期重启”游标', detail: `只绑定 indexGen=${open.boundGen}，不钉 seq、不保留旧版本`, page: ids(open), status: open.status });

  store.putEdge({ id: 'z_late', from: 'n9', to: 'hub', weight: 50 });
  store.putEdge({ id: 'x2', weight: 999 });
  store.rebuildIndex();
  push({ tone: 'warn', icon: '🧱', title: '改边后重建索引', detail: `indexGen → ${store.index.gen}，旧游标绑定的 gen 已过期` });

  let r = store.nextCursor(cid);
  if (r.status === 'expired') expirySignals++;
  push({ tone: 'danger', icon: '⛔', title: '继续翻页 → 确定到期信号', detail: `${r.code}（reason=${r.reason}）。不是错误数据，而是明确要求重启`, code: r.code, status: r.status });

  // 客户端：从头重启 + 去重
  let fresh = store.restartCursor(cid, { strategy: 'restart' });
  cid = fresh.cursorId;
  restarts++;
  for (const id of ids(fresh)) { if (delivered.has(id)) duplicates++; delivered.add(id); }
  push({ tone: 'accent', icon: '🔄', title: '客户端从头重启查询（第 1 页）', detail: `at-least-once：x0/x1 被重复投递，由客户端按 id 去重（重复 ${duplicates}）`, page: ids(fresh), status: fresh.status });

  store.rebuildIndex();
  push({ tone: 'warn', icon: '🧱', title: '翻页前再次重建', detail: `indexGen → ${store.index.gen}` });
  r = store.nextCursor(cid);
  if (r.status === 'expired') {
    expirySignals++;
    push({ tone: 'danger', icon: '⛔', title: '再次收到确定到期信号', detail: r.code, code: r.code, status: r.status });
    fresh = store.restartCursor(cid, { strategy: 'restart' });
    cid = fresh.cursorId;
    restarts++;
    for (const id of ids(fresh)) { if (delivered.has(id)) duplicates++; delivered.add(id); }
    push({ tone: 'accent', icon: '🔄', title: '再次从头重启', detail: '继续按 id 去重', page: ids(fresh), status: fresh.status });
  }

  store.deleteEdge('x4');
  push({ tone: 'muted', icon: '🗑️', title: '删除 x4 后进入静默 draining', detail: '不再重建，重启游标可正常翻完' });

  r = fresh;
  while (!r.done && r.status !== 'expired') {
    r = store.nextCursor(cid);
    if (r.status === 'expired') { // 脚本里删除后未重建，理论上不会走到；保险
      expirySignals++;
      fresh = store.restartCursor(cid, { strategy: 'restart' });
      cid = fresh.cursorId; restarts++;
      r = fresh;
    }
    for (const id of ids(r)) { if (delivered.has(id)) duplicates++; delivered.add(id); }
    if (r.items?.length) push({ tone: 'ok', icon: '📄', title: '投递一页', detail: `status=${r.status}`, page: ids(r), status: r.status });
  }

  const expected = store.scanEdgesAt(store.seq, { vertex: 'hub', dir: 'in' }).map((e) => e.id).sort();
  const got = [...delivered].sort();
  const converged = JSON.stringify(expected) === JSON.stringify(got);
  push({
    tone: converged ? 'ok' : 'danger',
    icon: converged ? '✅' : '❌',
    title: '去重后与最终全量扫描一致',
    detail: converged
      ? `最终邻居 ${expected.join(', ')} 全部送达；到期 ${expirySignals} 次、重启 ${restarts} 次、重复投递 ${duplicates} 条，遗漏 0。`
      : '不一致 expected=' + expected + ' got=' + got,
  });

  return { strategy: 'restart', timeline, converged, expirySignals, restarts, duplicateRedeliveries: duplicates, expected, delivered: got };
}

export function scriptedCursorDemos() {
  return { snapshot: scriptedSnapshotDemo(), restart: scriptedRestartDemo() };
}
