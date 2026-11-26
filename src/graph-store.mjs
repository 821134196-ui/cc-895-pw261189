/**
 * GraphStore —— 带边版本（MVCC）的本地有向图存储。
 *
 * 核心不变量：
 *  1. 每次写入都拿到全局单调的 commit seq；边以版本链保存（put/del）。
 *  2. 任意 seq 的权威邻接关系只能由「版本链全量扫描」给出 (scanEdgesAt)。
 *  3. 入边/出边/范围索引只是访问路径；同一 seq 下索引结果必须与全量扫描完全一致
 *     （由 compareAdjacency / verify 持续做差分校验）。
 *  4. 索引重建采用 Copy-on-Write：构建完整新 IndexGeneration 后原子换入，gen +1。
 *  5. 两类游标：
 *     - snapshot（固定读快照）：绑定 snapshotSeq，翻页永远读该 seq 的权威快照，
 *       索引重建与继续改边都不影响结果；代价是 GC 必须保留其所需旧版本，
 *       租约 TTL + 硬上限保证旧版本不会无限保留；若租约失效/版本被回收，
 *       继续翻页得到确定的 SNAPSHOT_EXPIRED，而不是未定义行为。
 *     - restart（游标到期重启）：只绑定 indexGen，不保留任何旧版本/旧索引代；
 *       一旦期间发生索引重建，继续翻页得到确定的 CURSOR_EXPIRED(INDEX_REBUILT)，
 *       客户端按协议重启查询（从头重启 + 按 edge id 去重可保证收敛到最终状态，
 *       不会静默漏邻居）。
 */

const DEFAULT_OPTIONS = {
  historyWindow: 40, // 没有快照钉住时，保留最近多少个 commit 内的版本
  maxVersionsPerEdge: 12, // 每条边版本链的硬上限（GC 后保证不超过它）
  snapshotTtlMs: 60_000, // 快照游标租约：超过该时长未续用即失效
  maxCursors: 500, // 保留的游标记录上限
  autoGc: true, // 写入路径自动压缩：无需人工点 GC 也不会无限保留旧版本
  autoGcEvery: 32, // 每 N 个 commit 做一次全局 GC（窗口/墓碑/租约）；链超硬上限时立即 GC
  now: () => Date.now(),
};

let CURSOR_SEQ = 0;
const newCursorId = () => `c_${(++CURSOR_SEQ).toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/* ------------------------------------------------------------------ */
/* 有序范围索引：按 (weight 升序, id 升序) 排列，支持二分定位与键集翻页  */
/* ------------------------------------------------------------------ */
export class RangeIndex {
  constructor(items = []) {
    /** @type {{w:number,id:string}[]} */
    this.items = items;
    /** @type {Map<string,number>} edgeId -> weight */
    this.weights = new Map(items.map((it) => [it.id, it.w]));
  }

  static fromEdges(edges) {
    const items = edges
      .map((e) => ({ w: Number.isFinite(e.weight) ? e.weight : 0, id: e.id }))
      .sort((a, b) => (a.w - b.w) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return new RangeIndex(items);
  }

  static _cmp(w, id, it) {
    if (w !== it.w) return w < it.w ? -1 : 1;
    return id < it.id ? -1 : id > it.id ? 1 : 0;
  }

  /** 第一个 >= (w,id) 的位置 */
  _lowerBound(w, id) {
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (RangeIndex._cmp(w, id, this.items[mid]) <= 0) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  add(weight, id) {
    const w = Number.isFinite(weight) ? weight : 0;
    if (this.weights.has(id)) this.remove(id);
    const pos = this._lowerBound(w, id);
    this.items.splice(pos, 0, { w, id });
    this.weights.set(id, w);
  }

  remove(id) {
    const w = this.weights.get(id);
    if (w === undefined) return false;
    const pos = this._lowerBound(w, id);
    // 二分定位到精确项（同 weight 可能有多项）
    let i = pos;
    while (i < this.items.length && !(this.items[i].id === id && this.items[i].w === w)) i++;
    if (i < this.items.length) this.items.splice(i, 1);
    this.weights.delete(id);
    return true;
  }

  /**
   * 键集范围读取。resume = 上一页最后一个键 {w,id}（不含）。
   * 返回 <= limit 个 {w,id}。
   */
  keyset({ min = -Infinity, max = Infinity, resume = null, limit = 100 } = {}) {
    let start = 0;
    if (resume) start = this._lowerBound(resume.w, resume.id);
    else if (Number.isFinite(min)) start = this._lowerBound(min, '');
    const out = [];
    for (let i = start; i < this.items.length && out.length < limit; i++) {
      const it = this.items[i];
      if (resume && RangeIndex._cmp(resume.w, resume.id, it) >= 0) continue; // 严格 > resume
      if (Number.isFinite(max) && it.w > max) break;
      if (Number.isFinite(min) && it.w < min) continue;
      out.push(it);
    }
    return out;
  }

  get size() {
    return this.items.length;
  }
}

/* ---------------- 版本链工具 ---------------- */

/** 在按 seq 升序的版本链中，找 seq <= atSeq 的最后一个版本（二分）。 */
export function visibleVersionAt(versions, atSeq) {
  let lo = 0;
  let hi = versions.length - 1;
  let ans = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (versions[mid].seq <= atSeq) {
      ans = versions[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

const tripleKey = (from, label, to) => `${from}\u0000${label}\u0000${to}`;

export class GraphStore {
  constructor(options = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this._now = this.options.now;

    /** 全局提交序号 */
    this.seq = 0;
    /** @type {Map<string,{id:string, versions:{seq:number,op:'put'|'del'}[]}>} */
    this.vertices = new Map();
    /** @type {Map<string,{id:string, versions:EdgeVersion[]}>} */
    this.edges = new Map();
    /** (from,label,to) -> edgeId，用于同三元组覆盖 */
    this.tripleIndex = new Map();
    this._edgeCounter = 0;
    /** 上一次（自动或手动）GC 时的 seq，用于 autoGcEvery 节奏判断 */
    this._lastAutoGcSeq = 0;

    /** 当前索引代（持续增量维护；rebuild 时整体替换） */
    this.index = this._freshIndexGeneration(0);
    /** 索引重建历史（只存元数据，有界） */
    this.generationLog = [];

    /** @type {Map<string, CursorState>} */
    this.cursors = new Map();

    this.eventLog = [];
    this.stats = {
      putCount: 0,
      overwriteCount: 0,
      edgeDeleteCount: 0,
      vertexDeleteCount: 0,
      cascadeEdgeCount: 0,
      rebuildCount: 0,
      gcRuns: 0,
      versionsPruned: 0,
      chainsRemoved: 0,
      cursorOpened: 0,
      cursorCompleted: 0,
      cursorExpired: 0,
      restartSignals: 0,
      compareRuns: 0,
      compareMismatches: 0,
    };

    this.logEvent('store_init', { options: this.publicOptions() });
  }

  publicOptions() {
    const { now, ...rest } = this.options;
    return rest;
  }

  logEvent(type, detail = {}) {
    this.eventLog.push({ t: this._now(), seq: this.seq, type, ...detail });
    if (this.eventLog.length > 250) this.eventLog.splice(0, this.eventLog.length - 250);
  }

  _freshIndexGeneration(gen) {
    return {
      gen,
      seq: this.seq,
      builtAt: this._now(),
      inAdj: new Map(), // to   -> Set<edgeId>
      outAdj: new Map(), // from -> Set<edgeId>
      range: new RangeIndex(),
      edgeCount: 0,
    };
  }

  /* ================================================================ */
  /* 写入                                                             */
  /* ================================================================ */

  _nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  _newEdgeId() {
    this._edgeCounter += 1;
    return `e${this._edgeCounter}`;
  }

  _ensureVertexAlive(id, seq) {
    if (!id) return;
    let v = this.vertices.get(id);
    if (!v) {
      v = { id, versions: [] };
      this.vertices.set(id, v);
    }
    const vis = visibleVersionAt(v.versions, seq);
    if (!vis || vis.op === 'del') v.versions.push({ seq, op: 'put' });
  }

  addVertex(id) {
    id = String(id ?? '').trim();
    if (!id) throw new ValidationError('顶点 id 不能为空');
    const seq = this._nextSeq();
    this._ensureVertexAlive(id, seq);
    this.logEvent('vertex_put', { id, seq });
    this._autoGcAfterMutation();
    return { id, seq };
  }

  /**
   * 新增或覆盖一条边。
   * - 若给 id 且存在版本链 -> 覆盖（追加 put 版本）
   * - 否则若 (from,label,to) 已存在 -> 覆盖那条边
   * - 否则新建
   */
  putEdge(input = {}) {
    // 身份解析：显式 id 优先；只有“未给 id”时才按 (from,label,to) 做幂等覆盖。
    const explicitId = input.id != null ? String(input.id).trim() : '';
    let id = explicitId;
    let chain = id ? this.edges.get(id) : undefined;

    let priorData = null;
    if (chain) {
      const pv = visibleVersionAt(chain.versions, this.seq);
      priorData = pv && pv.op === 'put' ? pv.data : null;
    }

    const rawFrom = String(input.from ?? '').trim();
    const rawTo = String(input.to ?? '').trim();
    const rawLabel = String(input.label ?? input.type ?? '').trim();

    // 仅当客户端没有显式指定 id 时，三元组才作为边身份
    if (!explicitId && !chain && rawFrom && rawTo) {
      const triple = this.tripleIndex.get(tripleKey(rawFrom, rawLabel || 'knows', rawTo));
      if (triple) {
        id = triple;
        chain = this.edges.get(id);
        const pv = chain ? visibleVersionAt(chain.versions, this.seq) : null;
        priorData = pv && pv.op === 'put' ? pv.data : null;
      }
    }

    const from = String(input.from ?? priorData?.from ?? '').trim();
    const to = String(input.to ?? priorData?.to ?? '').trim();
    if (!from || !to) throw new ValidationError('边的 from / to 不能为空（对已删除/不存在的 id 做覆盖时必须重新给出端点）');
    const label = String(input.label ?? input.type ?? priorData?.label ?? 'knows').trim() || 'knows';
    const weight = input.weight === undefined || input.weight === '' || input.weight == null
      ? (priorData?.weight ?? 0)
      : Number(input.weight);
    if (!Number.isFinite(weight)) throw new ValidationError('weight 必须是数字');

    const seq = this._nextSeq();
    this._ensureVertexAlive(from, seq);
    this._ensureVertexAlive(to, seq);

    if (!id) id = this._newEdgeId();
    if (!chain) {
      chain = { id, bornSeq: seq, versions: [] };
      this.edges.set(id, chain);
    }

    const overwritten = !!priorData;
    if (overwritten) this._indexRemove(priorData);

    const data = {
      id,
      from,
      to,
      label,
      weight,
      props: input.props && typeof input.props === 'object'
        ? input.props
        : (priorData?.props ?? {}),
      updatedAt: this._now(),
    };
    chain.versions.push({ seq, op: 'put', data });

    // 三元组索引：覆盖可能改了端点/label，先清旧键
    if (overwritten && priorData) {
      const oldKey = tripleKey(priorData.from, priorData.label, priorData.to);
      if (this.tripleIndex.get(oldKey) === id) this.tripleIndex.delete(oldKey);
    }
    this.tripleIndex.set(tripleKey(from, label, to), id);
    this._indexAdd(data);

    this.stats.putCount += 1;
    if (overwritten) this.stats.overwriteCount += 1;
    this.logEvent(overwritten ? 'edge_overwrite' : 'edge_put', { id, from, to, label, weight, seq });
    this._autoGcAfterMutation([chain]);
    return { edge: data, seq, overwritten };
  }

  deleteEdge(idInput) {
    const id = String(idInput ?? '').trim();
    const chain = this.edges.get(id);
    const seq = this._nextSeq();
    if (!chain) return { id, deleted: false, seq };
    const current = visibleVersionAt(chain.versions, seq - 1);
    if (!current || current.op === 'del') return { id, deleted: false, seq };
    this._deleteChainAt(chain, seq);
    this.stats.edgeDeleteCount += 1;
    this.logEvent('edge_delete', { id, seq });
    this._autoGcAfterMutation([chain]);
    return { id, deleted: true, seq };
  }

  _deleteChainAt(chain, seq) {
    const current = visibleVersionAt(chain.versions, seq - 1);
    if (current && current.op === 'put') {
      this._indexRemove(current.data);
      const d = current.data;
      const tk = tripleKey(d.from, d.label, d.to);
      if (this.tripleIndex.get(tk) === chain.id) this.tripleIndex.delete(tk);
    }
    chain.versions.push({ seq, op: 'del' });
  }

  /** 删顶点：同一 seq 中级联逻辑删除其所有当前关联边。 */
  deleteVertex(idInput) {
    const id = String(idInput ?? '').trim();
    const v = this.vertices.get(id);
    const seq = this._nextSeq();
    const alive = v && (() => { const vis = visibleVersionAt(v.versions, seq - 1); return vis && vis.op === 'put'; })();
    if (!alive) return { id, deleted: false, cascadedEdgeIds: [], seq };

    const incident = new Set();
    for (const eid of this.index.inAdj.get(id) ?? []) incident.add(eid);
    for (const eid of this.index.outAdj.get(id) ?? []) incident.add(eid);

    const cascadedEdgeIds = [];
    const touchedChains = [];
    for (const eid of incident) {
      const chain = this.edges.get(eid);
      if (!chain) continue;
      const vis = visibleVersionAt(chain.versions, seq - 1);
      if (vis && vis.op === 'put') {
        this._deleteChainAt(chain, seq);
        cascadedEdgeIds.push(eid);
        touchedChains.push(chain);
      }
    }
    v.versions.push({ seq, op: 'del' });

    this.stats.vertexDeleteCount += 1;
    this.stats.cascadeEdgeCount += cascadedEdgeIds.length;
    this.logEvent('vertex_delete', { id, cascaded: cascadedEdgeIds.length, seq });
    this._autoGcAfterMutation(touchedChains);
    return { id, deleted: true, cascadedEdgeIds, seq };
  }

  /* ---------------- 增量索引 ---------------- */

  _indexAdd(e) {
    const g = this.index;
    if (!g.outAdj.has(e.from)) g.outAdj.set(e.from, new Set());
    g.outAdj.get(e.from).add(e.id);
    if (!g.inAdj.has(e.to)) g.inAdj.set(e.to, new Set());
    g.inAdj.get(e.to).add(e.id);
    g.range.add(e.weight, e.id);
    g.edgeCount += 1;
  }

  _indexRemove(e) {
    const g = this.index;
    g.outAdj.get(e.from)?.delete(e.id);
    g.inAdj.get(e.to)?.delete(e.id);
    g.range.remove(e.id);
    g.edgeCount = Math.max(0, g.edgeCount - 1);
  }

  /* ================================================================ */
  /* 读取：权威全量扫描                                                */
  /* ================================================================ */

  getEdge(id, atSeq = this.seq) {
    const chain = this.edges.get(String(id));
    if (!chain) return null;
    const v = visibleVersionAt(chain.versions, atSeq);
    return v && v.op === 'put' ? v.data : null;
  }

  getVertex(id, atSeq = this.seq) {
    const v = this.vertices.get(String(id));
    if (!v) return null;
    const vis = visibleVersionAt(v.versions, atSeq);
    return vis && vis.op === 'put' ? { id } : null;
  }

  currentEdges() {
    return this.scanEdgesAt(this.seq, {});
  }

  currentVertices() {
    const out = [];
    for (const v of this.vertices.values()) {
      const vis = visibleVersionAt(v.versions, this.seq);
      if (vis && vis.op === 'put') out.push(v.id);
    }
    return out.sort();
  }

  /**
   * 权威读取：在 seq 快照上全量扫描所有边版本链并过滤。
   * query: { from,to,vertex,dir:'in'|'out'|'both', label, weightMin, weightMax, ids? }
   */
  scanEdgesAt(atSeq, query = {}) {
    const seq = atSeq ?? this.seq;
    const dir = query.dir ?? 'both';
    const vertex = query.vertex != null ? String(query.vertex) : null;
    const label = query.label ? String(query.label) : null;
    const from = query.from != null ? String(query.from) : null;
    const to = query.to != null ? String(query.to) : null;
    const wmin = query.weightMin == null || query.weightMin === '' ? -Infinity : Number(query.weightMin);
    const wmax = query.weightMax == null || query.weightMax === '' ? Infinity : Number(query.weightMax);

    const out = [];
    for (const chain of this.edges.values()) {
      const v = visibleVersionAt(chain.versions, seq);
      if (!v || v.op !== 'put') continue;
      const e = v.data;
      if (label && e.label !== label) continue;
      if (from !== null && e.from !== from) continue;
      if (to !== null && e.to !== to) continue;
      if (vertex !== null) {
        const hit =
          (dir === 'in' && e.to === vertex) ||
          (dir === 'out' && e.from === vertex) ||
          (dir === 'both' && (e.to === vertex || e.from === vertex));
        if (!hit) continue;
      }
      if (Number.isFinite(wmin) && e.weight < wmin) continue;
      if (Number.isFinite(wmax) && e.weight > wmax) continue;
      out.push(e);
    }
    return out;
  }

  /** 由版本链构建某个 seq 的临时索引代（用于“任意快照”的差分验证）。 */
  buildIndexAt(atSeq) {
    const edges = this.scanEdgesAt(atSeq, {});
    const g = this._freshIndexGeneration(-1);
    g.seq = atSeq;
    g.range = RangeIndex.fromEdges(edges);
    for (const e of edges) {
      if (!g.outAdj.has(e.from)) g.outAdj.set(e.from, new Set());
      g.outAdj.get(e.from).add(e.id);
      if (!g.inAdj.has(e.to)) g.inAdj.set(e.to, new Set());
      g.inAdj.get(e.to).add(e.id);
    }
    g.edgeCount = edges.length;
    return g;
  }

  /* ================================================================ */
  /* 索引重建（Copy-on-Write，原子换入）                                */
  /* ================================================================ */

  rebuildIndex() {
    const gen = this.index.gen + 1;
    const built = this.buildIndexAt(this.seq);
    built.gen = gen;
    this.index = built; // 原子换入
    this.stats.rebuildCount += 1;
    this.generationLog.push({ gen, seq: this.seq, builtAt: built.builtAt, edgeCount: built.edgeCount });
    if (this.generationLog.length > 60) this.generationLog.shift();
    this.logEvent('index_rebuild', { gen, seq: this.seq, edgeCount: built.edgeCount });
    return { generation: gen, seq: this.seq, edgeCount: built.edgeCount, builtAt: built.builtAt };
  }

  /* ================================================================ */
  /* 邻接对照：索引路径 vs 全量扫描路径                                 */
  /* ================================================================ */

  /**
   * 返回 { equal, indexIds, scanIds, missingInIndex, extraInIndex, ... }
   * at 为空 => 当前状态 + 当前索引代；at 为某 seq => 构建该 seq 的临时索引对照。
   */
  compareAdjacency({ vertex, dir = 'in', label = null, at = null } = {}) {
    if (vertex == null || String(vertex).trim() === '') throw new ValidationError('vertex 不能为空');
    vertex = String(vertex);
    this.stats.compareRuns += 1;

    const atSeq = at == null ? this.seq : Number(at);
    const useGen = at == null ? this.index : this.buildIndexAt(atSeq);

    // ---- 索引路径 ----
    let idSet = new Set();
    if (dir === 'in' || dir === 'both') for (const id of useGen.inAdj.get(vertex) ?? []) idSet.add(id);
    if (dir === 'out' || dir === 'both') for (const id of useGen.outAdj.get(vertex) ?? []) idSet.add(id);
    let indexEdges = [...idSet]
      .map((id) => (at == null ? this.getEdge(id) : this.getEdge(id, atSeq)))
      .filter(Boolean);
    if (label) indexEdges = indexEdges.filter((e) => e.label === label);
    indexEdges.sort(edgeIdCmp);
    const indexIds = indexEdges.map((e) => e.id);

    // ---- 全量扫描路径（权威） ----
    const scanEdges = this.scanEdgesAt(atSeq, { vertex, dir, label });
    scanEdges.sort(edgeIdCmp);
    const scanIds = scanEdges.map((e) => e.id);

    const scanSet = new Set(scanIds);
    const indexSet = new Set(indexIds);
    const missingInIndex = scanIds.filter((id) => !indexSet.has(id)); // 扫描有、索引无 = 索引漏邻居
    const extraInIndex = indexIds.filter((id) => !scanSet.has(id)); // 索引有、扫描无 = 脏索引
    const equal = missingInIndex.length === 0 && extraInIndex.length === 0;
    if (!equal) this.stats.compareMismatches += 1;

    return {
      vertex,
      dir,
      label: label ?? null,
      atSeq,
      currentSeq: this.seq,
      generation: at == null ? this.index.gen : null,
      equal,
      indexCount: indexIds.length,
      scanCount: scanIds.length,
      indexIds,
      scanIds,
      missingInIndex,
      extraInIndex,
      indexEdges,
      scanEdges,
    };
  }

  /** 范围查询：默认走范围索引；同时可返回全量扫描对照。 */
  rangeQuery({ min = null, max = null, label = null, via = 'index', at = null, limit = 500 } = {}) {
    const atSeq = at == null ? this.seq : Number(at);
    let edges;
    if (via === 'scan' || at != null) {
      edges = this.scanEdgesAt(atSeq, { weightMin: min, weightMax: max, label });
      edges.sort(weightIdCmp);
    } else {
      const keys = this.index.range.keyset({
        min: min == null ? -Infinity : Number(min),
        max: max == null ? Infinity : Number(max),
        limit: 100000,
      });
      edges = keys.map((k) => this.getEdge(k.id)).filter(Boolean);
      if (label) edges = edges.filter((e) => e.label === label);
      edges = edges.slice(0, limit);
    }
    return { atSeq, generation: this.index.gen, via, count: edges.length, edges: edges.slice(0, limit) };
  }

  compareRange(opts = {}) {
    const viaIndex = this.rangeQuery({ ...opts, via: 'index' });
    const viaScan = this.rangeQuery({ ...opts, via: 'scan' });
    const a = viaIndex.edges.map((e) => e.id);
    const b = viaScan.edges.map((e) => e.id);
    const bs = new Set(b);
    const as = new Set(a);
    return {
      equal: a.length === b.length && a.every((id, i) => id === b[i]),
      indexIds: a,
      scanIds: b,
      missingInIndex: b.filter((id) => !as.has(id)),
      extraInIndex: a.filter((id) => !bs.has(id)),
    };
  }

  /* ================================================================ */
  /* 游标                                                              */
  /* ================================================================ */

  /**
   * 打开游标。
   * payload: {
   *   strategy:'snapshot'|'restart', kind:'adjacency'|'range',
   *   pageSize, vertex, dir, label, min, max
   * }
   */
  openCursor(payload = {}) {
    const strategy = payload.strategy === 'restart' ? 'restart' : 'snapshot';
    const kind = payload.kind === 'range' ? 'range' : 'adjacency';
    const pageSize = Math.max(1, Math.min(500, Number(payload.pageSize) || 5));
    const now = this._now();

    if (this.cursors.size >= this.options.maxCursors) this._evictOldestCursor();

    /** @type {CursorState} */
    const cursor = {
      id: newCursorId(),
      strategy,
      kind,
      query: {
        vertex: payload.vertex != null ? String(payload.vertex) : null,
        dir: payload.dir ?? 'in',
        label: payload.label ? String(payload.label) : null,
        min: payload.min === undefined || payload.min === '' || payload.min == null ? null : Number(payload.min),
        max: payload.max === undefined || payload.max === '' || payload.max == null ? null : Number(payload.max),
      },
      pageSize,
      snapshotSeq: this.seq,
      boundGen: this.index.gen,
      resume: null,
      status: 'open', // open | completed | expired
      expireReason: null,
      pages: 0,
      deliveredCount: 0,
      deliveredIds: [],
      /** 快照游标在打开时即固化“应得 id 全集”，便于 GC 后仍可校验投递完整性 */
      boundIds: null,
      restartCount: 0,
      genAtOpen: this.index.gen,
      createdAt: now,
      lastUsedAt: now,
      expiresAt: now + this.options.snapshotTtlMs,
      lastEvent: 'opened',
    };

    if (kind === 'adjacency' && !cursor.query.vertex) throw new ValidationError('邻接游标需要 vertex');

    this.cursors.set(cursor.id, cursor);
    this.stats.cursorOpened += 1;
    this.logEvent('cursor_open', { id: cursor.id, strategy, kind, gen: cursor.boundGen, seq: cursor.snapshotSeq });

    if (strategy === 'snapshot') {
      // 固化绑定快照的权威 id 全集，作为之后完整性校验的不变 oracle
      cursor.boundIds = this._authoritativeIds(cursor.snapshotSeq, cursor);
    }

    const page = this._fetchPage(cursor);
    return this._cursorResponse(cursor, page);
  }

  nextCursor(id) {
    const cursor = this.cursors.get(String(id));
    if (!cursor) {
      return { status: 'unknown', code: 'CURSOR_UNKNOWN', cursorId: String(id), deterministic: true };
    }
    if (cursor.status === 'completed') {
      return this._cursorResponse(cursor, { items: [], done: true });
    }
    if (cursor.status === 'expired') {
      return this._expiredResponse(cursor);
    }

    const now = this._now();
    // 租约 TTL（snapshot 与 restart 都做空闲租约，主要约束 snapshot 钉版本时长）
    if (now - cursor.lastUsedAt > this.options.snapshotTtlMs) {
      this._expireCursor(cursor, 'ttl');
      return this._expiredResponse(cursor);
    }

    // 防御：版本可能已被外部以更激进参数 GC 回收
    if (cursor.strategy === 'snapshot' && !this._canReadAt(cursor.snapshotSeq)) {
      this._expireCursor(cursor, 'retention_cap');
      return this._expiredResponse(cursor);
    }

    // restart 策略：索引代围栏 —— 一旦重建过，确定到期，要求重启
    if (cursor.strategy === 'restart' && cursor.boundGen !== this.index.gen) {
      this._expireCursor(cursor, 'index_rebuilt');
      this.stats.restartSignals += 1;
      this.logEvent('cursor_expired', { id: cursor.id, reason: 'index_rebuilt', boundGen: cursor.boundGen, currentGen: this.index.gen });
      return this._expiredResponse(cursor);
    }

    cursor.lastUsedAt = now;
    cursor.expiresAt = now + this.options.snapshotTtlMs;
    const page = this._fetchPage(cursor);
    return this._cursorResponse(cursor, page);
  }

  /**
   * 重启一个（或任意）查询，返回全新游标第一页。
   * 若给 oldId 且其记录存在，继承查询参数并可选择 resumeAfter（键集续点）。
   * 注意：要严格“不漏邻居”，推荐客户端从头重启并按 id 去重；
   * resumeAfter 仅在排序键不可变/单调时无异常（见 README 取舍说明）。
   */
  restartCursor(oldId, opts = {}) {
    const old = oldId ? this.cursors.get(String(oldId)) : null;
    const base = old
      ? {
          kind: old.kind,
          strategy: opts.strategy ?? 'restart',
          pageSize: old.pageSize,
          ...old.query,
        }
      : { ...(opts.payload ?? {}) };

    const fresh = this.openCursor(base);
    const newCursor = this.cursors.get(fresh.cursorId);
    if (old && newCursor) {
      newCursor.restartCount = old.restartCount + 1;
      // 记录这是接续重启；默认不从中间续，保证 at-least-once
      if (opts.resumeAfter && old.kind === 'adjacency') {
        newCursor.resume = { id: String(opts.resumeAfter) };
        newCursor.deliveredIds = [...old.deliveredIds];
        newCursor.deliveredCount = old.deliveredCount;
      }
      this.logEvent('cursor_restart', { oldId: old.id, newId: newCursor.id, resumeAfter: opts.resumeAfter ?? null });
    }
    return fresh;
  }

  closeCursor(id) {
    const cursor = this.cursors.get(String(id));
    if (!cursor) return { closed: false };
    this.cursors.delete(cursor.id);
    return { closed: true };
  }

  /** 校验某 snapshot 游标已投递集合是否恰好等于其绑定 seq 的权威结果。 */
  checkCursor(id) {
    const cursor = this.cursors.get(String(id));
    if (!cursor) return { status: 'unknown', code: 'CURSOR_UNKNOWN' };
    // 优先使用打开时固化的 oracle；否则（如 restart 游标）现算当前权威集
    const expected = cursor.boundIds ?? this._authoritativeIds(this.seq, cursor);
    const delivered = cursor.deliveredIds;
    const expSet = new Set(expected);
    const delSet = new Set(delivered);
    const missing = expected.filter((x) => !delSet.has(x));
    const extra = delivered.filter((x) => !expSet.has(x));
    const duplicates = delivered.filter((x, i) => delivered.indexOf(x) !== i);
    return {
      cursorId: cursor.id,
      strategy: cursor.strategy,
      status: cursor.status,
      snapshotSeq: cursor.snapshotSeq,
      expectedCount: expected.length,
      deliveredCount: delivered.length,
      complete: missing.length === 0 && extra.length === 0 && duplicates.length === 0 && cursor.status === 'completed',
      setEqual: missing.length === 0 && extra.length === 0 && duplicates.length === 0,
      missing,
      extra,
      duplicates: [...new Set(duplicates)],
      expected,
      delivered,
    };
  }

  _authoritativeIds(seq, cursor) {
    if (cursor.kind === 'range') {
      const edges = this.scanEdgesAt(seq, {
        label: cursor.query.label,
        weightMin: cursor.query.min ?? undefined,
        weightMax: cursor.query.max ?? undefined,
      });
      edges.sort(weightIdCmp);
      return edges.map((e) => e.id);
    }
    const edges = this.scanEdgesAt(seq, {
      vertex: cursor.query.vertex,
      dir: cursor.query.dir,
      label: cursor.query.label,
    });
    edges.sort(edgeIdCmp);
    return edges.map((e) => e.id);
  }

  /**
   * 取一页。snapshot 策略走权威版本扫描（固定 seq）；
   * restart 策略走当前索引代（adjacency 用入/出边索引，range 用范围索引）。
   */
  _fetchPage(cursor) {
    let items = [];
    let nextResume = cursor.resume;

    if (cursor.strategy === 'snapshot') {
      const all = this._authoritativeEdgesAt(cursor.snapshotSeq, cursor);
      const resume = cursor.resume;
      const filtered = resume
        ? all.filter((e) => (cursor.kind === 'range' ? weightIdGt(e, resume) : e.id > resume.id))
        : all;
      items = filtered.slice(0, cursor.pageSize);
      if (items.length > 0) {
        const last = items[items.length - 1];
        nextResume = cursor.kind === 'range' ? { w: last.weight, id: last.id } : { id: last.id };
      }
      if (items.length < cursor.pageSize) {
        cursor.status = 'completed';
        cursor.lastEvent = 'completed';
        this.stats.cursorCompleted += 1;
      }
    } else {
      // restart：索引支持的当前读取
      const result = this._indexPageCurrent(cursor);
      items = result.items;
      nextResume = result.resume;
      if (result.done) {
        cursor.status = 'completed';
        cursor.lastEvent = 'completed';
        this.stats.cursorCompleted += 1;
      }
    }

    cursor.resume = nextResume;
    cursor.pages += 1;
    cursor.deliveredCount += items.length;
    for (const it of items) cursor.deliveredIds.push(it.id);
    return { items, done: cursor.status === 'completed' };
  }

  _authoritativeEdgesAt(seq, cursor) {
    if (cursor.kind === 'range') {
      const edges = this.scanEdgesAt(seq, {
        label: cursor.query.label,
        weightMin: cursor.query.min ?? undefined,
        weightMax: cursor.query.max ?? undefined,
      });
      return edges.sort(weightIdCmp);
    }
    const edges = this.scanEdgesAt(seq, {
      vertex: cursor.query.vertex,
      dir: cursor.query.dir,
      label: cursor.query.label,
    });
    return edges.sort(edgeIdCmp);
  }

  _indexPageCurrent(cursor) {
    const q = cursor.query;
    if (cursor.kind === 'adjacency') {
      let ids = new Set();
      if (q.dir === 'in' || q.dir === 'both') for (const id of this.index.inAdj.get(q.vertex) ?? []) ids.add(id);
      if (q.dir === 'out' || q.dir === 'both') for (const id of this.index.outAdj.get(q.vertex) ?? []) ids.add(id);
      let edges = [...ids].map((id) => this.getEdge(id)).filter(Boolean);
      if (q.label) edges = edges.filter((e) => e.label === q.label);
      edges.sort(edgeIdCmp);
      if (cursor.resume?.id) edges = edges.filter((e) => e.id > cursor.resume.id);
      const items = edges.slice(0, cursor.pageSize);
      const done = items.length < cursor.pageSize;
      const resume = items.length ? { id: items[items.length - 1].id } : cursor.resume;
      return { items, done, resume };
    }

    // range via RangeIndex（按 (weight,id) 键集；label 等附加过滤在取回后做，
    // resume 始终推进到“已检查过的最后一个索引键”，因此过滤不会导致跳项）
    const batch = Math.max(cursor.pageSize * 4, 32);
    const items = [];
    let examPrefix = cursor.resume && Number.isFinite(cursor.resume.w) ? { ...cursor.resume } : null;
    let lastExamined = examPrefix;
    let exhausted = false;

    while (items.length < cursor.pageSize) {
      const keys = this.index.range.keyset({
        min: q.min ?? -Infinity,
        max: q.max ?? Infinity,
        resume: examPrefix,
        limit: batch,
      });
      if (keys.length === 0) { exhausted = true; break; }
      for (const k of keys) {
        examPrefix = { w: k.w, id: k.id };
        lastExamined = examPrefix;
        const e = this.getEdge(k.id);
        if (!e) continue;
        if (q.label && e.label !== q.label) continue;
        items.push(e);
        if (items.length >= cursor.pageSize) break;
      }
      if (keys.length < batch) { exhausted = true; break; }
    }

    const fullPage = items.length === cursor.pageSize;
    const done = !fullPage && exhausted;
    // 没拿满一页但索引批次恰好满（极端过滤率）时，用权威扫描兜底判定是否耗尽
    let resume = fullPage
      ? { w: items[items.length - 1].weight, id: items[items.length - 1].id }
      : lastExamined;
    if (!fullPage && !exhausted) {
      const remain = this.scanEdgesAt(this.seq, {
        label: q.label,
        weightMin: q.min ?? undefined,
        weightMax: q.max ?? undefined,
      }).filter((e) => weightIdGt(e, lastExamined));
      if (remain.length === 0) done = true;
    }
    return { items, done, resume };
  }

  _cursorResponse(cursor, page) {
    return {
      status: page.done && cursor.status === 'completed' ? 'completed' : 'page',
      code: null,
      deterministic: true,
      cursorId: cursor.id,
      strategy: cursor.strategy,
      kind: cursor.kind,
      pageSize: cursor.pageSize,
      items: page.items,
      pageCount: cursor.pages,
      deliveredCount: cursor.deliveredCount,
      done: !!page.done,
      snapshotSeq: cursor.snapshotSeq,
      boundGen: cursor.boundGen,
      currentGen: this.index.gen,
      crossedRebuild: cursor.boundGen !== this.index.gen,
      restartCount: cursor.restartCount,
      expiresAt: cursor.expiresAt,
      ttlMs: this.options.snapshotTtlMs,
      query: cursor.query,
    };
  }

  _expiredResponse(cursor) {
    let code;
    if (cursor.strategy === 'restart') code = 'CURSOR_EXPIRED';
    else if (cursor.expireReason === 'retention_cap') code = 'SNAPSHOT_RECLAIMED';
    else code = 'SNAPSHOT_EXPIRED';
    return {
      status: 'expired',
      code,
      reason: cursor.expireReason,
      deterministic: true,
      restartable: true,
      cursorId: cursor.id,
      strategy: cursor.strategy,
      kind: cursor.kind,
      snapshotSeq: cursor.snapshotSeq,
      boundGen: cursor.boundGen,
      currentGen: this.index.gen,
      deliveredIds: cursor.deliveredIds,
      deliveredCount: cursor.deliveredCount,
      hint:
        cursor.strategy === 'restart'
          ? '索引已重建，旧游标按代围栏确定失效；请调用 /api/cursors/:id/restart 重启查询。'
          : '固定快照租约失效或旧版本已按保留上限回收；结果不再可重建，请以最新 seq 重启查询。',
    };
  }

  _expireCursor(cursor, reason) {
    if (cursor.status !== 'expired') {
      cursor.status = 'expired';
      cursor.expireReason = reason;
      cursor.lastEvent = `expired_${reason}`;
      this.stats.cursorExpired += 1;
      this.logEvent('cursor_expired', { id: cursor.id, reason });
    }
  }

  _evictOldestCursor() {
    let oldest = null;
    for (const c of this.cursors.values()) if (!oldest || c.lastUsedAt < oldest.lastUsedAt) oldest = c;
    if (oldest) this.cursors.delete(oldest.id);
  }

  /* ================================================================ */
  /* 版本 GC：保证旧版本不会无限保留                                     */
  /* ================================================================ */

  /**
   * 写入路径上的自动压缩钩子。
   * - 被写链一旦超过硬上限，立即做一次完整 GC（含快照安全性判定/确定性失效），
   *   因此每次写入返回后，所有版本链都满足 length <= maxVersionsPerEdge；
   * - 否则按 autoGcEvery 的 commit 节奏做全局 GC，负责 historyWindow 裁剪、
   *   墓碑整链清除与 TTL 租约回收。
   * 设 autoGc:false 可完全关闭，改为只在显式调用 gc() 时压缩。
   */
  _autoGcAfterMutation(touchedChains = []) {
    if (this.options.autoGc === false) return;
    const every = Number(this.options.autoGcEvery) || 0;
    const dueCadence = every > 0 && this.seq - this._lastAutoGcSeq >= every;
    const maxV = this.options.maxVersionsPerEdge;
    const overCap = touchedChains.some((c) => c && Array.isArray(c.versions) && c.versions.length > maxV);
    if (dueCadence || overCap) this.gc();
  }

  gc(opts = {}) {
    const now = opts.now ?? this._now();
    const historyWindow = opts.historyWindow ?? this.options.historyWindow;
    const maxV = opts.maxVersionsPerEdge ?? this.options.maxVersionsPerEdge;
    if (opts.historyWindow != null) this.options.historyWindow = opts.historyWindow;
    if (opts.maxVersionsPerEdge != null) this.options.maxVersionsPerEdge = opts.maxVersionsPerEdge;
    if (opts.autoGcEvery != null) this.options.autoGcEvery = opts.autoGcEvery;
    this._lastAutoGcSeq = this.seq;

    this.stats.gcRuns += 1;

    // 1) 清理过期租约
    let leasesExpired = 0;
    for (const c of this.cursors.values()) {
      if (c.strategy === 'snapshot' && c.status === 'open' && now - c.lastUsedAt > this.options.snapshotTtlMs) {
        this._expireCursor(c, 'ttl');
        leasesExpired += 1;
      }
    }

    // 2) 最老的有效快照钉住的 seq
    let oldestPin = Infinity;
    let activePins = 0;
    for (const c of this.cursors.values()) {
      if (c.strategy === 'snapshot' && c.status === 'open') {
        activePins += 1;
        if (c.snapshotSeq < oldestPin) oldestPin = c.snapshotSeq;
      }
    }
    const historyFloor = this.seq - historyWindow;
    const floor = Number.isFinite(oldestPin) ? Math.min(oldestPin, historyFloor) : historyFloor;

    let pruned = 0;
    let chainsRemoved = 0;

    // 3) 逐条版本链回收
    for (const [id, chain] of [...this.edges.entries()]) {
      const versions = chain.versions;
      if (versions.length === 0) continue;

      // 3a) 若删除标记对 floor 已可见，则 >= floor 的任何读者都看不到该边 -> 整链移除
      const atFloor = visibleVersionAt(versions, floor);
      const last = versions[versions.length - 1];
      if (last.op === 'del' && last.seq <= floor) {
        pruned += versions.length;
        this.edges.delete(id);
        chainsRemoved += 1;
        continue;
      }

      // 3b) 保留 floor 的可见版本（锚点）及其之后的所有版本
      let anchorIdx = versions.findIndex((v) => v === atFloor);
      if (anchorIdx < 0) anchorIdx = 0;
      let keepFrom = anchorIdx;
      pruned += keepFrom;
      if (keepFrom > 0) versions.splice(0, keepFrom);

      // 3c) 硬上限：只留最新的 maxV 条
      if (versions.length > maxV) {
        const excess = versions.length - maxV;
        versions.splice(0, excess);
        pruned += excess;
      }
    }

    // 顶点链同样裁剪（简单硬上限）
    for (const v of this.vertices.values()) {
      if (v.versions.length > maxV) {
        const excess = v.versions.length - maxV;
        v.versions.splice(0, excess);
      }
    }

    // 4) 硬上限可能回收掉有效快照所需版本 -> 确定性地宣告这些游标被回收
    let reclaimedCursors = 0;
    for (const c of this.cursors.values()) {
      if (c.strategy !== 'snapshot' || c.status !== 'open') continue;
      if (!this._canReadAt(c.snapshotSeq)) {
        this._expireCursor(c, 'retention_cap');
        reclaimedCursors += 1;
      }
    }

    this.stats.versionsPruned += pruned;
    this.stats.chainsRemoved += chainsRemoved;
    const retainedVersions = this._countRetainedVersions();
    this.logEvent('gc', { pruned, chainsRemoved, retainedVersions, floor, activePins, leasesExpired, reclaimedCursors });
    return {
      ranAt: now,
      currentSeq: this.seq,
      floor,
      historyWindow,
      maxVersionsPerEdge: maxV,
      autoGc: this.options.autoGc !== false,
      autoGcEvery: this.options.autoGcEvery,
      activePins,
      leasesExpired,
      reclaimedCursors,
      versionsPrunedThisRun: pruned,
      chainsRemovedThisRun: chainsRemoved,
      retainedVersions,
      liveEdges: this.index.edgeCount,
      totalPrunedLifetime: this.stats.versionsPruned,
    };
  }

  /** 该 seq 的状态是否仍可由保留下来的版本链重建。 */
  _canReadAt(seq) {
    for (const chain of this.edges.values()) {
      // 该边在快照之后才诞生：快照时刻确定为“不存在”，无需旧版本
      if ((chain.bornSeq ?? chain.versions[0]?.seq ?? 0) > seq) continue;
      const oldest = chain.versions[0];
      if (!oldest || oldest.seq > seq) return false;
    }
    return true;
  }

  _countRetainedVersions() {
    let n = 0;
    for (const c of this.edges.values()) n += c.versions.length;
    return n;
  }

  /* ================================================================ */
  /* 状态 / 序列化                                                     */
  /* ================================================================ */

  listCursors() {
    return [...this.cursors.values()].map((c) => ({
      id: c.id,
      strategy: c.strategy,
      kind: c.kind,
      status: c.status,
      expireReason: c.expireReason,
      snapshotSeq: c.snapshotSeq,
      boundGen: c.boundGen,
      currentGen: this.index.gen,
      crossedRebuild: c.boundGen !== this.index.gen,
      pages: c.pages,
      deliveredCount: c.deliveredCount,
      restartCount: c.restartCount,
      expiresAt: c.expiresAt,
      query: c.query,
    }));
  }

  getEdgeVersions(id) {
    const chain = this.edges.get(String(id));
    if (!chain) return null;
    return {
      id: chain.id,
      versionCount: chain.versions.length,
      versions: chain.versions.map((v, i) => ({
        index: i,
        seq: v.seq,
        op: v.op,
        data: v.data ?? null,
      })),
    };
  }

  getStats() {
    const liveVertices = this.currentVertices().length;
    return {
      ...this.stats,
      seq: this.seq,
      generation: this.index.gen,
      liveVertices,
      liveEdges: this.index.edgeCount,
      edgeChains: this.edges.size,
      retainedVersions: this._countRetainedVersions(),
      activeCursors: this.cursors.size,
      openSnapshotPins: [...this.cursors.values()].filter((c) => c.strategy === 'snapshot' && c.status === 'open').length,
      options: this.publicOptions(),
      generationLog: this.generationLog.slice(-12),
      recentEvents: this.eventLog.slice(-30).reverse(),
    };
  }

  getState() {
    return {
      stats: this.getStats(),
      vertices: this.currentVertices(),
      edges: this.currentEdges().sort(edgeIdCmp),
      cursors: this.listCursors(),
    };
  }

  /** 灌入一组演示数据（不清空则追加）。 */
  seedDemo() {
    const people = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'];
    for (const p of people) {
      try { this.addVertex(p); } catch { /* ignore */ }
    }
    const triples = [
      ['alice', 'follows', 'bob', 10],
      ['alice', 'follows', 'carol', 20],
      ['alice', 'knows', 'dave', 30],
      ['bob', 'follows', 'carol', 40],
      ['bob', 'knows', 'erin', 50],
      ['carol', 'follows', 'dave', 60],
      ['carol', 'knows', 'frank', 70],
      ['dave', 'follows', 'erin', 80],
      ['erin', 'follows', 'frank', 90],
      ['frank', 'knows', 'alice', 95],
      ['dave', 'knows', 'alice', 15],
      ['carol', 'follows', 'erin', 25],
    ];
    for (const [from, label, to, weight] of triples) this.putEdge({ from, label, to, weight });
    return this.getState();
  }
}

/* ---------------- 排序/比较小工具 ---------------- */

function edgeIdCmp(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
function weightIdCmp(a, b) {
  return a.weight - b.weight || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
function weightIdGt(e, resume) {
  if (e.weight !== resume.w) return e.weight > resume.w;
  return e.id > resume.id;
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}
