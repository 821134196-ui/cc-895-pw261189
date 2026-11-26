# 带边版本的本地图存储（MVCC · 范围查询 · 入边索引 · 确定游标 · 有界 GC）

零运行时依赖的 Node.js ESM 实现。边（以及顶点）的每次写入都追加一个带全局单调 `seq`
的版本，索引只是可随时由版本链重建的“访问路径”，全量版本链扫描才是权威读法。
配套一个可增删边、实时对照“索引邻接 vs 全量扫描”、操作游标 / GC / 混沌改边 /
查看两种取舍实验的可视化操作台。

- 运行：`npm start`（Node ≥ 18，无需 `npm install`），打开 <http://localhost:3000>
- 测试：`npm test`（22 个 `node:test` 用例，含 240 并发改边差分 + 临时 HTTP 服务）
- 验证：`npm run verify`（带种子的差分混沌 / 游标跨越重建 / 重启收敛 / GC 确定性 / 取舍对照）

---

## 1. 需求对照（先看这里）

| 原始要求 | 实现位置 | 说明 / 证据 |
| --- | --- | --- |
| 带边版本 | `src/graph-store.mjs` 版本链 `edge.versions[] = {seq,op:'put'\|'del',data}` | 覆盖边 = 追加 `put`；删边 = 追加 `del` 墓碑；按 `seq` 二分可见版本 `visibleVersionAt` |
| 范围查询 | `RangeIndex`（按 `(weight,id)` 排序）+ `GET /api/range` | 二分定位 + 严格键集（keyset）翻页；另有权威全链扫描可对照 |
| 入边索引 | `index.inAdj: Map<to,Set<id>>`，同时维护 `outAdj` | 写入增量维护；`rebuildIndex()` 以 Copy-on-Write 整体换入并递增 `gen` |
| 覆盖边 | `POST/PUT /api/edges[/:id]` → `putEdge` | 同 id 追加版本；缺省端点/标签/权重从当前版本继承 |
| 删顶点 | `deleteVertex` | **同一 `seq`** 给全部关联边追加墓碑（级联），顶点自身也写 `del` |
| 旧游标跨越索引重建要有确定结果 | `openCursor/nextCursor/restartCursor` | 两种明确策略：固定快照继续读；或世代栅栏返回确定的 `CURSOR_EXPIRED` 让客户端重启。**绝不静默错页/漏邻居** |
| 操作页增删边并对照索引邻接与全量扫描 | `public/`（图 / 对照 / 游标 / 保留与 GC / 验证 五个页签） | 边表单、覆盖载入、行内删除、顶点级联删除；一键 `compareAdjacency`，差异 id 分别列出 |
| 不能长期保留无限旧版本 | `gc()` + 写入路径自动 GC + TTL + 每条边硬上限 | 默认 `maxVersionsPerEdge=12`、`historyWindow=40`、`snapshotTtlMs=60s`、`autoGcEvery=32`；热链连写 5000 次实测最大链长恒为 12 |
| 对比“固定读快照”和“游标到期重启” | `runTradeoffComparison` + 操作页“验证”页签 | 同种子同操作脚本双跑，输出保留量 / 陈旧间隔 / 重复投递 / 重启次数 / 漏邻居 |
| 连续改边不静默漏邻居 | `src/verify.mjs` 差分混沌 + 并发 HTTP 测试 + 操作台混沌开关 | 默认种子下 **15030 次邻接差分对照 0 不一致**；240 个并发写/重建任务后所有顶点 `index == scan` |

---

## 2. 快速开始

```bash
node -v            # 需要 >= 18（使用了内置 fetch / node:test）
npm start          # = node src/server.mjs
# ➜  http://localhost:3000
```

端口：优先 `PORT` 环境变量，否则尝试在 `3000` 以及 `5173 / 8080 / 4173 / 8000`
上监听，绑定 `0.0.0.0`。

```bash
PORT=8080 npm start
npm test           # 22 个测试全绿
npm run verify     # 约 60ms，打印四套不变量 + 取舍对照表
node src/run-verify.mjs --iterations=2000 --seed=42
node src/run-verify.mjs --json > report.json
```

操作台五个页签：

1. **图谱**：SVG 关系图、状态条、边表；新增 / 随机边 / 覆盖载入 / 行内删除 / 看版本链。
2. **一致性对照**：选顶点与方向（in/out/both），并排显示“索引得到的邻接 id”和
   “全量版本链扫描得到的邻接 id”，给出 `missingInIndex / extraInIndex` 与结论。
   也可对任意历史 `at` seq 做“临时索引 vs 全量扫描”。
3. **游标 × 重建**：选择 `snapshot` / `restart`、页大小，逐步翻页、中途重建索引，
   观察确定码与完整性校验；下方有两个脚本化时间线演示。
4. **保留与 GC**：调整保留配置、手动 GC、对热点边一键覆盖 N 次、查看版本时间线。
5. **验证 / 取舍**：在页面里直接跑带种子验证台与两种策略对照表。

右上角“混沌改边”可在任意页签下持续随机 增 / 覆盖 / 删边 / 删顶点 / 重建，
并实时显示差分不一致数（正常应始终为 `0`）。

---

## 3. 数据与一致性模型

### 3.1 版本链（权威数据）

```text
edges: Map<edgeId, {
  id, bornSeq,                       // bornSeq：该链诞生的 seq
  versions: [ {seq, op:'put', data:{from,to,label,weight,props,...}},
              {seq, op:'del'} ... ] // 按 seq 递增
}>
```

- 全局唯一单调 `seq`，每次“提交”（建顶点 / 写边 / 删边 / 删顶点）`+1`。
- `visibleVersionAt(versions, seq)` 用二分取 `version.seq <= seq` 的最新版本；
  若它是 `del`，该边在该快照不可见。
- **覆盖**：同 id 再 `putEdge` 只追加新版本，旧版本在 GC 前仍可用于历史读 / 旧游标。
- **删顶点级联**：`deleteVertex(id)` 取同一个新 `seq`，对每个当前关联边调用
  `_deleteChainAt` 追加同 seq 墓碑，再给顶点链追加 `del`。因此级联是一个确定的
  同序提交，不会出现“删了一半”的中间可见状态。

### 3.2 边身份的关键细节

- 请求里**显式给了 `id`**：永远写入 / 覆盖这一条 id 的链。即使 `(from,label,to)`
  与另一条边完全相同，也创建独立边（有专门回归测试，防止串改热点边）。
- **没给 `id`**：才用 `(from, label||'knows', to)` 三元组在 `tripleIndex` 中做幂等 upsert。
- 部分覆盖（只传 `{id, weight}`）时，缺失的 `from/to/label` 从当前版本继承；
  若链已不存在且无法解析端点，抛 `ValidationError`（HTTP 400）。

### 3.3 两条读路径 + 差分不变量

- **索引路径（快）**：`inAdj / outAdj` 邻接集合 + `RangeIndex` 有序范围。
- **扫描路径（权威）**：`scanEdgesAt(seq, query)` 遍历所有版本链做可见性判定后过滤。

`compareAdjacency()` / `compareRange()` 同时跑两条路径并计算：

```text
missingInIndex = 扫描有、索引无   // 这就是“索引静默漏掉的邻居”
extraInIndex   = 索引有、扫描无   // 脏索引
equal = 两者皆空
```

索引通过两种方式保持可信：写入时增量维护；`rebuildIndex()` 从版本链重新构建，
Copy-on-Write 生成新一代（`index.gen + 1`）后原子换入。任意历史 seq 也可用
`buildIndexAt(seq)` 建临时索引代做差分。

---

## 4. 旧游标跨越索引重建：两种策略，都有确定结果

打开游标：`POST /api/cursors`

```json
{ "kind": "adjacency", "vertex": "hub", "dir": "in",
  "strategy": "snapshot", "pageSize": 50 }
// kind 也可为 "range"，并带 min/max/label
```

### 4.1 `snapshot`：固定读快照（MVCC pin）

- 打开时绑定不可变的 `snapshotSeq`，之后每一页都从**该固定 seq 的权威版本链**读取，
  与当前索引代、后续重建、后续改边完全无关。
- 打开瞬间还计算一份不可变的 `boundIds`（该快照下应出现的全部 id 的“证明集合”）。
  这样即使后来 GC 剪掉了旧版本，`checkCursor()` 仍能基于 `boundIds` 判定
  “恰好交付了这些、无遗漏 / 无重复 / 无多余”。
- 代价：长生命周期快照会钉住旧版本，提高保留量（见第 6 节实测）。
- 若租约 TTL 到期：下一页确定返回 `status:'expired', code:'SNAPSHOT_EXPIRED', deterministic:true`。
- 若硬上限 GC 把该 seq 所需版本回收：确定返回 `SNAPSHOT_RECLAIMED`。
  （`bornSeq > snapshotSeq` 的边会被正确识别为“快照之后才诞生 → 快照中确定不存在”，
  不会被误判为不可读。）

### 4.2 `restart`：世代栅栏 + 到期从头重启

- 游标只绑定打开时的索引世代 `boundGen`，不钉历史版本，保留量最低、读的是较新数据。
- 一旦期间发生 `rebuildIndex()`（`gen` 增加），下一次 `next` 确定返回
  `code:'CURSOR_EXPIRED'`（原因 `index_rebuilt`），重复询问结果稳定。
- 客户端收到后调用 `POST /api/cursors/:id/restart` 从第一页重跑，并用一个 `Set`
  对跨轮次重复投递去重。仓库内的 `collectWithRestartDedup` 就是这个“重启 + 去重”
  收敛客户端的参考实现；验证台断言：**每个强制重建恰好对应一个到期信号**，
  且去重后的并集恰好等于最终全量扫描，不漏邻居。

### 4.3 确定码一览

| code | 含义 |
| --- | --- |
| `CURSOR_EXPIRED` | `restart` 游标遇到索引重建（世代不匹配） |
| `SNAPSHOT_EXPIRED` | 快照游标租约超过 `snapshotTtlMs` 未使用 |
| `SNAPSHOT_RECLAIMED` | 硬上限 GC 已回收该快照 seq 所需版本 |
| `CURSOR_UNKNOWN` | 游标 id 不存在 / 已被 LRU 淘汰 |

所有过期响应都带 `deterministic: true`，且对同一游标重复调用得到同一确定结论，
不存在“有时漏一页”的未定义行为。

---

## 5. 版本保留与 GC（不会无限保留旧版本）

默认配置（`DEFAULT_OPTIONS`）：

```js
historyWindow: 40,          // 无快照钉住时，保留最近 40 个 seq 的历史
maxVersionsPerEdge: 12,     // 每条边版本链硬上限
snapshotTtlMs: 60_000,      // 快照租约
maxCursors: 500,            // 游标记录本身也有上限，LRU 淘汰
autoGc: true,
autoGcEvery: 32,            // 每 32 个 commit 一次全局 GC
```

`gc()` 的规则：

1. 清理超过 TTL 的快照租约；
2. 求最老有效快照钉的 seq `oldestPin`，
   `floor = min(oldestPin, seq - historyWindow)`（无钉时就是 `seq - historyWindow`）；
3. 逐条版本链：
   - 若末尾是 `del` 且 `del.seq <= floor`，对所有 ≥ floor 的读者都已不可见 → **整链删除**；
   - 否则保留“floor 处可见版本（锚点）”及其后的全部版本；
   - 再执行硬上限：只留最新的 `maxVersionsPerEdge` 条；
4. 硬上限可能破坏某个活跃快照的可读性 → 用 `_canReadAt(snapshotSeq)` 检测并把该游标
   确定性标记为 `retention_cap`（之后读返回 `SNAPSHOT_RECLAIMED`），而不是给错数据。

**开箱即有的自动上界（无需人工点 GC）**：

- 任何一次边写入后，只要被写链超过 `maxVersionsPerEdge`，会立即触发一次完整 GC，
  因此**每次边写调用返回时，所有边版本链长度都 ≤ `maxVersionsPerEdge`**（有测试逐次断言）。
- 否则每 `autoGcEvery` 个 commit 自动全局 GC，负责窗口裁剪、墓碑整链清除、TTL 回收。
- 直接运行的服务另有一个 `unref()` 的 30s 兜底定时器（可用 `GC_INTERVAL_MS` 调整），
  在没有写入时也回收过期租约。

因此历史版本占用满足：

```text
每次 GC 后：  版本总数 ≤ 版本链数 × maxVersionsPerEdge
边链硬上限：  每条边 ≤ maxVersionsPerEdge（连续边写下持续成立）
墓碑链：      越过 historyWindow 后被整链移除
```

即“历史旧版本”只与**活图规模 + 固定窗口 / 硬上限**有关，不随累计写入次数增长。
实测：同一热点边连续覆盖 5000 次，观察到的最大链长恒为 `12`，越界次数 `0`；
创建再删除 5000 条不同边后，内存中只剩最近窗口内的约 29 条链，而非 5000 条墓碑。

> 刻意保留的张力：若客户端长期钉住一个很老的快照，`floor` 会被钉到很老的 seq，
> 窗口裁剪不能删它的锚点；但**每条边硬上限仍会生效**，代价是该快照被确定宣告
> `SNAPSHOT_RECLAIMED`。想要“快照永不失效”，就调高 / 关闭硬上限并承担相应保留量——
> 这正是下一节的取舍。

---

## 6. 两种取舍的实测对照

`runTradeoffComparison` 用**同一份种子操作脚本**（14 条初始热点入边 + 160 次覆盖 +
周期性重建，两边 seq 完全对齐），分别跑：

- **A 固定快照**：在所有写入前用 `pageSize=2` 打开快照，并始终保留至少一页不翻完，
  让快照钉住整个工作负载；
- **B 到期重启**：不钉历史，积极 GC；遇到强制重建就 `CURSOR_EXPIRED` → 从头重启 + 去重。

最近一次实测（`npm run verify`）：

| 策略 | 结果精确 | 漏邻居 | 重复投递 | 到期信号 | 客户端重启 | 钉住期峰值保留版本 | 关闭并 GC 后 | 读陈旧间隔(seq) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `snapshot` 固定快照 | ✅ true | 0 | 0 | 0 | 0 | **174** | 20 | **160** |
| `restart` 到期重启+去重 | ✅ 收敛 | 0 | 10（去重前） | 5 | 5 | **20** | 20 | **0** |

怎么读这张表：

- **固定快照**：翻页期间世界怎么变都不影响你，零重启、零重复、零漏；代价是
  160 次写入产生的旧版本被钉住（峰值 174），且你读到的是打开时刻的旧图景
  （陈旧间隔 160 个 seq）。适合需要一致性快照 / 长事务 / 报表的场景。
- **到期重启**：不保留旧版本（峰值仅 20）、最终读到最新状态（陈旧间隔 0）；
  代价是重建时要收到明确到期信号、从头重跑并容忍去重前的重复投递（本轮 10 条）。
  适合“只要最终完整、最新即可”的增量同步 / 大屏拉取。
- 两者都做到 **missed = 0**：一个用 MVCC 钉住历史来保证，一个用“确定到期 + 重启去重”
  来保证。**唯一不允许的是静默漏邻居。**

---

## 7. 验证体系与最新证据

```text
✅ 连续改边：索引邻接 == 全量扫描
   500 轮（seed 895），15030 次邻接差分对照，68 次任意 as-of 对照，
   27 次重建，GC 上界违例 0
✅ 固定读快照：60 个种子试验，其中 59 个跨越重建，共跨过 249 次重建，全部完整
✅ 游标到期重启：40 个试验，69 个到期信号（与强制重建一一对应），
   131 次去重前重复投递，去重后全部收敛到最终扫描
✅ 保留确定性：GC 后最大链长 2，保留 14 版本 / 硬界 50
✅ 取舍对照：两行均 exact/converged，missedNeighbors = 0
```

`npm test` 的 22 个用例覆盖：

- MVCC 覆盖 / 历史 seq 读取 / 显式 id 三元组撞车独立成链 / 无 id 三元组幂等；
- 删边墓碑、删顶点同 seq 级联、删后同名重建复活；
- `RangeIndex` 排序与键集翻页、范围索引路径 == 扫描路径；
- 快照游标跨多次重建 + 激进 GC 后仍可用 `boundIds` 校验完整；
- restart 的 `CURSOR_EXPIRED` 稳定性与重启去重收敛；
- TTL / `SNAPSHOT_RECLAIMED` / GC 总量上界 / “快照后诞生边”边界；
- **自动 GC**：热链 300 次写入每次返回后链长 ≤ 3；节奏 GC 自动清除越窗墓碑；
  默认配置下长持快照在连写后确定收到 `SNAPSHOT_RECLAIMED`；
- `runVerification` 报告整体通过；
- HTTP：静态页 / 健康检查、**240 个并发 增/覆盖/重建/混沌任务后所有顶点 in/out/both
  索引 == 扫描**、HTTP 游标确定码、`/api/verify` 报告。

---

## 8. HTTP API 速览

所有 JSON 响应包一层 `{ ok:true, ... }`；错误为
`{ ok:false, error, code }`，校验错误 HTTP 400，验证台失败 422。

| 方法 & 路径 | 作用 |
| --- | --- |
| `GET /api/health` | 健康检查 / uptime |
| `GET /api/state` · `/api/stats` | 全量图状态（顶点 / 边 / 配置 / 索引代）· 计数指标 |
| `POST /api/reset` | 换新 store；body `{demo?:boolean, options?:{...}}` |
| `POST /api/seed` | 在当前 store 灌入 6 顶点 12 边演示图 |
| `PATCH /api/config` | 改 `historyWindow/maxVersionsPerEdge/snapshotTtlMs/maxCursors/autoGcEvery/autoGc`，可带 `gcNow` |
| `POST /api/vertices` | `{id}` 建顶点 |
| `DELETE /api/vertices/:id` | 同 seq 级联删关联边，返回 `cascadedEdgeIds` |
| `POST /api/edges` | 新增 / 覆盖（身份规则见 3.2） |
| `PUT/PATCH/POST /api/edges/:id` | 按路径 id 覆盖（缺省字段继承） |
| `DELETE /api/edges/:id` | 追加 `del` 墓碑 |
| `GET /api/edges/:id/versions` | 版本链时间线 |
| `POST /api/rebuild-index` | CoW 重建索引，返回新 `generation` |
| `POST /api/gc` | 立即 GC，body 可覆盖 `historyWindow/maxVersionsPerEdge`；返回详细报告 |
| `GET/POST /api/compare` | 邻接差分：`?vertex=hub&dir=in&label=&at=` |
| `GET /api/range` | 范围查询：`?min=&max=&label=&via=index|scan&at=` |
| `GET /api/compare-range` | 范围索引 vs 扫描对照 |
| `POST /api/cursors` | 开游标（见第 4 节） |
| `POST /api/cursors/:id/next` · `/restart` | 翻下一页 · 到期后换全新游标重启 |
| `GET/POST /api/cursors/:id/check` | 用 `boundIds` 做完整性判定 |
| `GET /api/cursors/:id` · `DELETE /api/cursors/:id` | 查询 · 关闭（释放快照钉） |
| `GET/POST /api/demo/cursor-rebuild` | 脚本化双策略演示时间线 |
| `GET/POST /api/verify` | 跑验证台（`?iterations=&seed=`），失败 422 |
| `POST /api/chaos/step` | 单步随机改边（供 UI 连续混沌） |

### curl 示例

```bash
# 增边
curl -s localhost:3000/api/edges -H 'content-type: application/json' \
  -d '{"id":"e1","from":"alice","to":"bob","label":"knows","weight":7}'

# 覆盖（只给 id + weight，端点自动继承）
curl -s -X PUT localhost:3000/api/edges/e1 -H 'content-type: application/json' \
  -d '{"weight":99}'

# 入边索引 vs 全量扫描
curl -s 'localhost:3000/api/compare?vertex=bob&dir=in' | jq '.compare.equal'

# 开一个跨重建会到期的 restart 游标
CID=$(curl -s -X POST localhost:3000/api/cursors -H 'content-type: application/json' \
  -d '{"kind":"range","strategy":"restart","pageSize":2}' | jq -r '.cursor.cursorId')
curl -s -X POST localhost:3000/api/rebuild-index >/dev/null
curl -s -X POST localhost:3000/api/cursors/$CID/next   # -> CURSOR_EXPIRED

# 立即 GC
curl -s -X POST localhost:3000/api/gc -H 'content-type: application/json' -d '{}'
```

---

## 9. 代码结构

```text
src/graph-store.mjs   核心：RangeIndex、GraphStore（MVCC / 索引 / 游标 / GC / 差分）
src/verify.mjs        带种子 RNG、四套不变量验证、双策略取舍对照
src/demo.mjs          两个脚本化游标 × 重建演示（隔离 store，结果确定）
src/server.mjs        零依赖 node:http API + 静态站 + 多端口绑定 + 兜底 GC 定时器
src/run-verify.mjs    `npm run verify` 的命令行输出 / --json
public/index.html     操作台结构（五个页签）
public/styles.css     样式
public/app.js         全部前端接线 / SVG 图 / 对照与时间线渲染 / 混沌循环
test/graph-store.test.mjs  22 个 node:test 用例（含并发 HTTP 差分）
```

## 10. 设计原则小结

1. **版本链是唯一权威，索引只是可丢弃、可重建的缓存。** 所以任何索引异常都能被
   “索引 vs 扫描”差分当场抓到，重建即可恢复。
2. **不确定性不允许静默通过。** 游标遇到重建 / TTL / 保留回收，都返回带稳定 code 的
   确定终态；客户端要么拿到一致快照，要么收到明确的重启信号。
3. **保留是数学上有界的，且违约也是确定信号。** 硬上限优先于老快照的无限保留，
   快照被回收时显式告知，而不是悄悄返回残缺页。
4. **一切关键结论都可复现、可对照。** 固定随机种子、双读路径差分、完整性证明集合、
   并发测试与量化取舍表，避免“看起来能跑”。
