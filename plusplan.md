# 二哥刷题宝 · 免费版资源消耗优化方案（Plus Plan）

> 目标：围绕 Cloudflare Workers 免费版的真实硬限额，按「可观测 → 止血 → 治理 → 结构优化」的顺序改造，每项以 `rows_read / rows_written / CPU / subrequests` 验收。
>
> 免费版硬限额（2026-12 口径）：
> - Workers：100,000 请求/日、10 ms CPU/请求、50 subrequests/请求、6 并发出站连接。
> - D1：5,000,000 rows read/日、100,000 rows written/日（硬切断，00:00 UTC 重置，按账号所有库共享）；写入按**表行 + 索引行**计数；单条 SQL 最多 100 绑定参数、100 KB；`db.batch()` 按 1 次 invocation query 计数，且整批在一个 SQLite 事务内原子提交/回滚。
> - WAF 免费版：5 条自定义规则 + **1 条速率限制规则**；Workers Rate Limiting binding（`env.LIMITER.limit()`）免费可用，但为**按 Cloudflare location 分开的近似计数**，不是全局精确配额。

---

## 一、真实瓶颈（代码审计结论）

| 优先级 | 消耗路径 | 位置 | 说明 |
|---|---|---|---|
| P0 | 会话隐式写入 | `worker/src/lib/session.ts:128-131` | `resolveSession()` 对每个带 Cookie 的 `/api/*` 请求执行 `UPDATE sessions SET last_seen_at`，而该字段无人读取；上限可吃掉整日 100k rows written |
| P0 | 随机抽题全表扫描 | `worker/src/routes/practice.ts:145-150,196-200` | `ORDER BY RANDOM() LIMIT ?` + `SELECT *`，每次扫描整个题库对应题型；随机抽题无法靠前端缓存解决 |
| P0 | 交卷重复题 / 无请求体上限 | `worker/src/routes/practice.ts:231-254`、`worker/src/lib/json.ts:49` | 重复 `question_id` 会触发 `ON CONFLICT DO UPDATE command cannot affect row a second time` 导致 500；`readJson()` 无字节上限 |
| P1 | 逐题明细写入 | `worker/src/routes/practice.ts:347-358` | `practice_answers` 2 个索引 → 每题约 3 rows written；1,376 题整库交卷仅明细约 4,128 rows written；`WRITE_CHUNK_SIZE=100` 误把「单句绑定参数上限」当 batch 上限，多耗 subrequest |
| P1 | 错题本相关子查询 | `worker/src/routes/wrongbook.ts:29-58` | 每行 4 个相关子查询（streak 含嵌套 MAX），`GET /` 无分页 |
| P1 | 匿名入口与请求治理 | `worker/src/routes/auth.ts:55`、`worker/src/middleware/auth.ts:112-114` | `/api/auth/challenge` 无限流；`clientIp()` 回退可伪造的 `X-Forwarded-For`，不能当限流 key |
| P2 | 重复请求 | `public/js/api.js`、`public/js/app.js:545,767,980,1833` | 路由切换反复 `getBanks()` / `getPracticeState()`；无 in-flight 去重 |

**附加需求（已并入施工）**：桌面端与移动端登录页删除左侧/顶部品牌展示区及公开数据计数，只保留居中登录框；对应 `/api/public/stats` 与 `API.getPublicStats()` 不再有任何调用方，一并删除。

已确认**无需重做**：`practice.ts` 已有 wrong_book UPSERT、窗口函数批量算 streak、一条 `INSERT..SELECT` 写 `user_question_state`、`IN` 分片；`dashboard.ts` 已用单次 `db.batch()` 打 7 条 SQL；`public/js/_headers` 已给静态资源配缓存头；口令 KDF 已在客户端拉伸。

---

## 二、实施阶段与逐文件清单

### 阶段 0：基线工具与资源预算测试

| 文件 | 改动 |
|---|---|
| `worker/src/lib/metrics.ts`（新增） | `sumD1Meta(results)`：遍历 `db.batch()` 的逐语句结果，求和 `rows_read / rows_written / duration`；单语句 `meta` 复用同一语义 |
| `worker/test/helpers.ts` | 增加规模化夹具构造器（按指定题型分布、ID 空洞、错题比例造题），批量插入而非逐条 |
| `worker/test/resource-budget.spec.ts`（新增） | 固定数据 + 固定初始状态，按接口断言 `rows_read / rows_written` 的**上限**（非精确值）；覆盖普通抽题/错题抽题、小/大批量交卷、首次/重复/错后答对、错题增长后分页；记录 batch 语句数与耗时 |

### 阶段 1：快速止血（收益最高、风险最低）

| 文件 | 改动 |
|---|---|
| `worker/src/lib/session.ts` | `last_seen_at` **降频到 10 分钟一次**：`UPDATE sessions SET last_seen_at = ? WHERE id = ? AND last_seen_at < ?`，比较值为「10 分钟前」时间戳；**保留字段、类型和迁移**，观察一段时间后再决定是否清理 schema |
| `worker/src/index.ts` | `loadSession` 跳过 `/api/health`（公开统计接口已随登录页品牌区一并删除）；新增 `/api/*` 全局中间件设置 `Cache-Control: no-store` |
| 登录页与公开统计 | 删除 `public/index.html` 的 `.login-visual`、`public/mobile/js/app.js` 的 `.m-login-hero` 及两端 `loadLoginStats()` / 计数 DOM；清理对应 CSS、`API.getPublicStats()`、`worker/src/routes/public.ts` 及 `api.spec.ts` 公开统计用例；登录框居中 |
| `worker/src/lib/json.ts` | 新增 `payloadTooLarge()`（413 `PAYLOAD_TOO_LARGE`）；`readJson(c, maxBytes = 512_000)` **按请求流实际字节数**读取并计数，超限立即停止读取并抛 413，不信任 `Content-Length`；超限抛错发生在 JSON 解析之前 |
| `worker/src/routes/practice.ts` | 入口按 `questionId` 去重：同题同答案（规范化后）折叠为一条；同题不同答案返回 `400 DUPLICATE_CONFLICT`；去重发生在判分、限流计权和写入之前 |
| `worker/src/routes/dashboard.ts` | 合并第 1/2 条同条件 SQL 为 `SELECT COUNT(*) AS n, COALESCE(SUM(is_correct),0) AS correct`；第 3/4 条口径不同（含/不含 removed），先不合并 |
| `public/_headers` | **不改用于 API**：`_headers` 只对静态资产响应生效，不作用于 Worker 生成的响应 |

### 阶段 2：请求治理（边缘 + Worker binding）

| 文件 | 改动 |
|---|---|
| `wrangler.jsonc` | 新增 `ratelimits` binding（免费版可用，配置代码化）；保留 `compatibility_date: 2026-08-15` 不变 |
| `worker/src/types.ts` | `Env` 增加 `RATE_LIMITER?: RateLimit`（本地/测试可缺省，生产必须绑定） |
| `worker/src/middleware/rate-limit.ts`（新增） | 统一限流中间件：稳定 key（已登录 `user:${id}`；匿名仅信任 `CF-Connecting-IP`，缺失进入 `anonymous:missing-ip` 桶，绝不回退 XFF）；按资源类型设独立 binding 或共用 binding + 稳定 key，题量通过 `delta` 计权而非拼进 key；`delta = min(20, max(1, ceil(n/50)))`；超限返回 429 + `Retry-After: 60` |
| `worker/src/index.ts` | **认证入口限流先于 `loadSession`**（避免被拒绝的请求仍触发 SHA-256 与 D1 查询），之后再装配全局 `loadSession` 与 `apiRateLimit`；认证入口使用匿名 key，其余使用用户 key |
| Cloudflare 控制台（文档化，不放入 Worker） | **仅 1 条 WAF 速率限制规则**：表达式 `starts_with(http.request.uri.path, "/api/")`（Ruleset Engine 函数形式，前缀不含通配符），按 `CF-Connecting-IP`，约 300 req/min，动作 `block`（API 不用 Managed Challenge）；静态资源已绕过 Worker，不计费。该规则已由用户在控制台配置，本次 Worker 部署不包含边缘 WAF 变更 |

**明确约束**：Rate Limiting binding 是近似、按 PoP 分开的计数，只挡滥用，**不承担精确资源账本**。升级 Wrangler ≥ 4.157.0 / `@cloudflare/workers-types` ≥ 5.20261106.1 以启用 `delta` 本地开发支持；`vitest-pool-workers` 的 Miniflare 兼容性单独验收（配置解析、binding 注入、`limit({key, delta})` 成功/拒绝分支、与部署环境的差异记录）。

### 阶段 3：交卷原子化 + 幂等（一起设计，避免二次改动事务结构）

| 文件 | 改动 |
|---|---|
| `worker/migrations/0004_attempt_id.sql`（新增） | `practice_sessions` 增加可空 `attempt_id TEXT`、`submit_digest TEXT`；`CREATE UNIQUE INDEX idx_practice_sessions_user_attempt ON practice_sessions(user_id, attempt_id)`（SQLite 中 NULL 互不冲突，历史行与并行 attempt 不受影响） |
| `worker/src/lib/attempt.ts`（新增） | `ATTEMPT_TTL_MS = 24h`（匹配取消 100 题上限后的长时练习）；`generateAttemptToken(userId, env, nowMs)`：密码学随机 `attempt_id` + `expires_at` + HMAC 签名，格式 `<nonce>.<exp>.<sig>`；`verifyAttemptToken(token, userId, env, nowMs)` 验签、验用户归属、验有效期；`digestSubmit(mode, answers)` 规范化 SHA-256（保留 `answers` 数组顺序；多选 `selected` 内部排序规范化；覆盖 `question_id / selected / shuffle_token`） |
| `worker/src/routes/practice.ts` | `pick` / `pick-wrong` 响应增加 `attempt_token`；`submit` 接受可选 `attempt_token`：<br>① 验证签名与有效期；<br>② 过期但已有成功 session → 允许返回历史结果，不允许新建；<br>③ 计算规范化内容摘要；<br>④ 全部写入（session、answers、wrong_book、streak 移出、user_question_state）**合并进一次 `db.batch()` 原子事务**，后续语句用 `(SELECT id FROM practice_sessions WHERE user_id = ? AND attempt_id = ?)` 引用会话 ID，不依赖 batch 内 `last_row_id`；<br>⑤ 唯一约束冲突 → 查已有 session：摘要相同返回原结果，不同返回 `409 Conflict`；<br>⑥ 不带 `attempt_token` 的老客户端走兼容路径（行为不变） |
| `worker/test/attempt-idempotency.spec.ts`（新增） | 签名/过期/越权、同内容重放返回原结果、同 attempt 不同内容 409、过期后重试已有结果、batch 失败全回滚（无部分写入） |

**老客户端兼容**：`attempt_token` 为新增可选字段，不破坏现有前端与已有测试。

### 阶段 4：随机抽题优化（先测后改，候选 ID 池）

1. 用阶段 0 的预算测试先采集 `pick` / `pick-wrong` 的 `rows_read`、执行计划和耗时，按题库规模/题型/抽题量分别记录。
2. **不采用**「`WHERE id >= ? ORDER BY id` + 回绕」：ID 空洞、密度差异与过滤条件会造成明显抽样偏差。
3. 目标结构：按 `(bank_id, type)` 维护有序候选 ID 池；抽题从池中做无偏随机取样（Fisher-Yates 部分洗牌），再 `SELECT * FROM questions WHERE id IN (...)`（≤100 分片，命中主键），把 `rows_read` 从「全库」降到「实际抽题数」；`only_unanswered` 在候选集上排除已答题并不足时补抽；`pick-wrong` 候选集动态、独立测量，不复用普通池。
4. 池的维护：迁移 `0005_question_pools.sql` + 统一 `refreshQuestionPool(db, bankId)`，在所有改题路径（`routes/questions.ts`、`routes/import.ts`、`routes/banks.ts`）调用；池缺失时优雅回退到现有 `ORDER BY RANDOM()`，保证直接写库/测试夹具可用。
5. 验收：`rows_read` 显著下降、抽样分布均匀性校验、不重复抽题语义不变、题库增删改后候选集正确。

### 阶段 5：前端轻量缓存与请求去重

| 文件 | 改动 |
|---|---|
| `public/js/api-cache.js`（新增） | 单文件轻量层：in-flight Promise Map 去重 + 短 TTL 内存/`sessionStorage` 缓存；键含 `user.id`（来自 `/api/auth/me`）防跨账号串读；登出/改密/账号切换清空；仅缓存低基数只读 GET（`banks`、`dashboard`、`practice/state`、`questions` 分页） |
| `public/js/api.js` | 挂载缓存层；提交成功、清空状态、题库/题目/用户管理写操作后主动失效相关缓存 |
| `public/js/app.js`、`public/mobile/js/app.js` | 交卷请求携带 `attempt_token: data.attempt_token`；错题练习入口保留抽题返回的 `attempt_token` |
| `public/index.html`、`public/mobile/index.html` | 引入 `api-cache.js`（桌面、手机共用 `api.js`） |

不引入 IndexedDB / 6 文件分层 / 题库版本字段：当前最大成本是随机抽题与 D1 写入，不是这些低基数 GET；背题模式 `/api/questions` 分页缓存是后续可选项。

### 阶段 6：`practice_answers` 紧凑存储（先影子计算，再决定迁移）

不改生产结构，先做影子核算（`worker/test/compact-storage-shadow.spec.ts` + `tools/shadow-writes.mjs`）：

| 指标 | 现有明细表 | 紧凑 JSON |
|---|---|---|
| 交卷 Rows Written | 逐题明细 + 索引 | session JSON + 状态表 + 错题表 |
| 错题统计 Rows Read | 明细表索引查询 | 读取相关 session |
| streak Rows Read | 按题目查询历史 | 读取相关 session JSON |
| JSON 解析字节数 / CPU | 基本没有 | 有 |
| 数据传输体积 / 历史重建 | 明细列 / 直接查询 | JSON 字段 / 解析排序 |

净节省 = `practice_answers` 原写入量 − 替代结构新增写入量（`user_question_state`、`wrong_book` 汇总字段仍随题数变化）。顺序语义：session JSON 保留提交顺序，跨 session 以 `id` 为第一排序、`submitted_at` 为时间维度、同时间戳以 `id` 兜底；JSON 结构带 `version` 字段。若证明净收益显著且读/CPU 未反弹，再立项迁移。

---

## 三、全局约束与验收

1. **不主动 git commit / push**，改动留在工作区。
2. 每次改动后运行 `npm run typecheck` 和 `npm test`；新增测试使用真实 workerd（`vitest-pool-workers`）。
3. 资源预算测试采用「固定夹具 + 合理上限」，不断言精确值；汇总 `db.batch()` 每条 SQL 的 `meta.rows_read / rows_written` 与总耗时、语句数。
4. 排序与摘要：提交顺序有语义，摘要保留数组顺序；多选 `selected` 内部规范化排序。
5. `_headers` 只作用于静态资产；API `no-store` 由 Worker 中间件设置，公开统计接口可覆写为短缓存。
6. 匿名限流只信任 `CF-Connecting-IP`，不回退 XFF；生产确认无回源直连入口。
7. 隐私：前端缓存键含用户身份，登出/换号清空；`__Host-sid` HttpOnly 不进任何缓存键。
8. 历史接口 `POST /api/records` 与 `study_records` 表在确认无调用后，连同 `0001_schema.sql` 注释一并清理。

## 四、施工顺序

阶段 0 → 阶段 1 → 阶段 2 → 阶段 3 → 阶段 4 → 阶段 5 → 阶段 6（影子计算，是否迁移另议）。

---

## 五、施工记录与实测（已完成）

| 阶段 | 状态 | 关键产出 |
|---|---|---|
| 附加需求 | 完成 | 桌面/手机登录页品牌区与数据计数全删，只保留居中登录框；`/api/public/stats`、`API.getPublicStats()` 及对应测试一并移除 |
| 0 | 完成 | `worker/src/lib/metrics.ts`、`worker/src/middleware/d1-budget.ts`（仅 `ENVIRONMENT=test` 输出 `X-D1-Rows-Read/Written`）、`seedLargeBank` 夹具与 `resource-budget.spec.ts` |
| 1 | 完成 | `last_seen_at` 10 分钟降频（字段保留）；`/api/*` no-store；`readJson` 流式按实际字节数限 512KB（413）；交卷入口同题同答案折叠/冲突 400；Dashboard 7→6 条 SQL |
| 2 | 完成 | `wrangler.jsonc` 新增 `AUTH_LIMITER`(10/60s 按 IP) 与 `API_LIMITER`(120/60s 按用户+资源类别，题量通过 `delta` 计权)；`anonymousRateLimitKey` 只信任 `CF-Connecting-IP`；超限 429 + `Retry-After`；依赖升级 Wrangler 4.157.0 / workers-types 5.20261106.1 |
| 3 | 完成 | 迁移 `0004_attempt_id.sql`；无状态 HMAC `attempt_token`（绑定 user、nonce、exp）；提交规范化摘要；**所有交卷合并为单次原子 `db.batch()`**，同内容重放返回原结果、不同内容 409、过期仅允许查回已有结果 |
| 4 | 完成 | 迁移 `0005_question_pools.sql`（含回填）；`recountBank` 统一维护池；`pick` 从池无偏取样、`pick-wrong` 从 active 错题 ID 取样，均去除 `ORDER BY RANDOM()`；池缺失自动回退 |
| 5 | 完成 | `public/js/api-cache.js`：在途 Promise 去重 + 低基数 GET 短 TTL 缓存 + 用户身份隔离 + 写操作主动失效；两端交卷与错题练习均接入 `attempt_token`；`tools/flow-attempt.mjs` 用本机 Chrome CDP 跑桌面/移动端真实 UI 流程（首次提交响应丢失 → 重放 → 仅 1 条 session、2 条明细） |
| 6 | 完成 | `compact-storage-shadow.spec.ts` 写入收益与 JSON 体积估算，未改生产结构；是否迁移待真实线上数据决策 |

### 实测数据与兼容性记录

- **抽题 Rows Read**：700 题题库抽 20 题，优化前 **982 rows read**（`ORDER BY RANDOM()` 全题型扫描），优化后 **≤ 80**（预算测试通过）。
- **交卷 Rows Written**：300 题全对实测 **1824 rows written**（约 6.1 rows/题：`practice_answers` 表+2 索引、`user_question_state` 主键+索引、会话写入与活跃时间）。影子核算：紧凑 JSON 可消除其中 900 行（3 rows/题，约 46%），但 `user_question_state` 与 `wrong_book` 仍随题数/错题数变化；读侧需解析约 5 条会话 JSON（约 500 字节），是否迁移应以真实线上分布为准。
- **Miniflare / `delta` 兼容**：`@cloudflare/vitest-pool-workers@0.22.0` 捆绑的 workerd `1.20260815` 不支持 `limit({ key, delta })`（运行时报错 `bad rate limit options: [delta]`）。`chargeWithLimiter` 在探测到该错误时降级为 `delta` 次 `limit({ key })`，保证本地测试可用；生产环境 Wrangler 4.157.0 部署的现代运行时直接使用原生 `delta`。
- **验收命令**：`npm run check:styles`、`npm run typecheck`、`npm test`（10 个测试文件 / 109 个用例全部通过）；`npm run flow:attempt`（需本机 Chrome 与本地 `wrangler dev`，桌面/移动端真实 UI 幂等流程）。
- **复审修订**：认证入口限流提前到 `loadSession` 之前；`ATTEMPT_TTL_MS` 由 30 分钟提高到 24 小时并增加长时练习测试；`weightedDelta` 上限由 20 调整到 40（覆盖线上约 2000 题的最大题库）；WAF 表达式文档修正为 `starts_with(http.request.uri.path, "/api/")`。

### 尚未纳入本次施工的事项

- Cloudflare 控制台的 1 条 WAF 速率限制规则（`starts_with(http.request.uri.path, "/api/")` → 按 `CF-Connecting-IP` → block）已由用户配置，本次推送与部署均不包含边缘 WAF 变更。
- 错题本读取优化（`WRONG_SELECT` 相关子查询、列表分页）与 `practice_answers` 紧凑存储迁移留作下一轮任务。
- `POST /api/records` 与 `study_records` 表清理待确认无外部调用方后执行。

### 影子测试与资源预算测试的能力边界

- `compact-storage-shadow.spec.ts` 是**写入收益估算 + JSON 体积估算**：按现有索引数量核算可消除的明细写入，并测量一份模拟会话 JSON 的字节数；`rowsReadCurrent` 未参与计算，固定 `estimatedStreakSessions = 5` 只是估算假设，不等于紧凑方案真实运行时的 Rows Read / JSON 解析 CPU 对比。是否迁移应先在真实线上数据上做完整影子性能验证。
- `resource-budget.spec.ts` 当前覆盖普通抽题、小/大批量交卷与 Dashboard；尚未覆盖 `pick-wrong` 的 Rows Read、大规模错题本列表与分页、长时间连续练习的 attempt 生命周期。
- `weightedDelta` 上限已调整到 40：1376 题计 28 单位，线上最大题库约 2000 题计 40 单位，仍受 512KB 请求体上限与 `API_LIMITER` 120 单位/分钟约束；若后续题库继续增长需同步复核。
