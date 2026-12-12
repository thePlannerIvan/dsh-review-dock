# DSH Review Dock · 开发者架构与接口说明

本文档承接原 `README.md` 中的全部内部架构决策、共享接缝内核镜像、HTTP 路由面、安全边界、唤醒核验机制与历次真机验证矩阵。普通安装与功能概览请看 [README.md](README.md)；术语见 [GLOSSARY.md](GLOSSARY.md)；架构决策见 [docs/adr/](docs/adr/)；按版本演进记录请看 [CHANGELOG.md](CHANGELOG.md)。

**测试入口**：`npm test`（执行 `node --test test/*.test.mjs`；若同级存在 `planners-review-core` 或配置 `DSH_REVIEW_CORE_DIR`，自动激活共享接缝内核 SHA-256 零漂移守卫与真实浏览器验收）。

---

## 1. 核心架构与接缝边界

`dsh-review-dock` 是 DSH 与 [`planners-review-core`](https://github.com/thePlannerIvan/planners-review-core)（`review-surface/2.0.0`）之间的通用宿主插件，只负责四件事，**严守 [ADR-0001](docs/adr/0001-host-knows-no-content.md) 不解析任何下游业务语义**：

| 职责 | 实现模块 / 机制 | 说明 |
| --- | --- | --- |
| 选哪个面 | 工具 `review_open` + `GET /api/review.current` + `lib/surfaces.js` | 按对话（`sessionId`）维护面清单，**以规范化后的 `review-surface.json` 文件绝对路径为标签主键**（同路径重开刷新原标签，不同路径即使 `id` 相同也各自独立成签）；客户端按活跃对话维护引用计数的 2 秒 `setTimeout` 轮询链，离屏或卸载即销毁 |
| 展示页面 | `GET /api/review.page` | 通过统一 `withSurface()` 包装器加载审阅面，并发探测并按 `(file, mtimeMs, size)` 缓存读取最新 `review-bridge.js`（`"annotate": true` 时同步内联 `annotate.js`） |
| 递送与接收字节 | `/api/review.asset` / `.bridge` / `.upload` | 父页面代帧取回资产并用结构化克隆 `postMessage` 递入，流式限制上传不超过 16 MiB |
| 落盘与唤醒模型 | `/api/review.draft` / `.write` / `.wake` | `draft` 与 `feedback` 严禁撞车，原样写盘与无插件宿主逐字节一致；`wake` 通过外层信封可选 `submissionId`（缺省对不透明原始字节哈希）做投递去重与日志回读核验 |

### 1.1 共享接缝内核镜像（`lib/seam-core.js`）与路径包含性门禁闭环

遵循 [ADR-0002](docs/adr/0002-vendored-seam-core-mirror-and-envelope-submission-id.md)，本仓库不再独立维护路径包含性门禁、HTML 注入、原子写盘、MIME 映射、限流读体与构建指纹追踪这 6 套基础原语：

- **唯一真源 + 字节一致镜像**：`lib/seam-core.js` 是 `planners-review-core/scripts/lib/review-seam-core.mjs` 的**逐字节一致镜像**（零外部依赖，仅使用 `node:*` 内置模块），`lib/paths.js` 直接委托 re-export 其路径包含性门禁接口。双仓测试套件通过 `test/seam-core-mirror.test.mjs` 校验两份文件 SHA-256 逐字节一致（单仓离线独立运行时仅跑镜像完整性与路径包含性门禁/注入性质测试）。任何内核逻辑改动必须先改 Core 真源再同步镜像。
- **模块构建指纹握手与过期缓存写盘阻断**：常驻宿主进程在加载自身内核、接缝镜像与动态发现的命令后端代码时固定内存 `loadedBuildHash`，并在 `review_open`、`review.surface`、`review.current` 与各写入路由通过 `(mtimeMs, ctimeMs, size, ino)` 快路径对比磁盘 `diskBuildHash`；一旦底层代码更新而宿主尚未重启，握手返回 `staleHost: true`、通信桥立即在页面顶部呈现中文重启提示横幅，且 `write`、`POST draft`、`upload`、`wake` 与写类 `command` 统一以 HTTP `409`（`STALE_HOST_RESTART_REQUIRED`）拒绝写入，消除旧缓存静默假保存。
- **4+1 路径包含性门禁闭环**：
  1. **悬空/循环目录软链与落点准入**：`landingOf` / `canWrite` / `admitWrite` 向上追溯不存在的祖先目录时对每一段执行 `lstat`，阻断悬空或循环目录符号链接，拒绝覆写现有符号链接、目录或目标根目录本身；所有落盘严格使用准入返回的规范真实路径执行原子写入（临时独占文件 + `fsync` + `rename`）。
  2. **`wake-log.jsonl` 包含性门禁与 `O_NOFOLLOW`**：`write` 与 `wake` 写入唤醒日志前均先经 `admitWrite` 准入，再通过 `appendAdmittedLine()` 以 `O_NOFOLLOW` 追加，拒绝沿符号链接越界追加。
  3. **`draft === feedback` 多维度防撞**：共用共享内核 `pathsCollide()` 同时核对字面路径、规范真实路径（防符号链接目录别名）、macOS/Windows 大小写折叠等价以及同 inode 硬链接，命中一律 409 拒绝。
  4. **`surface.dir ⊆ surface.project_root` 加载门禁**：`loadSurface()` 先校验 `project_root` 为真实目录（拒绝悬空/循环软链），再用 `landingOf(projectRoot, dir)` 强制核验 `dir` 严格落在 `project_root` 树内。
  5. **`watch` 真实路径包含性**：`review_open` 与每次轮询的 `watchToken()` 均通过 `landingOf` 对每个 `watch` 条目同时核验其落在 `surface.dir` 与 `surface.project_root` 之内，越界软链直接跳过并在 `review_open` 的 `warnings` 中明确告警。

### 模型发现接缝

宿主启动时向系统提示注册一段轻量说明（`tool:review_open`，order `2950`，声明 `interpolate: false`），指示模型在需要人工审阅或拍板时构建遵循 `planners-review-core` 的审阅面并调用 `review_open`（且告知“打开不等于同意，等提交消息后再修改”）。设置 `interpolate: false` 是必需的——否则模板引擎会将 `{{REVIEW_BRIDGE}}` 误判为待插值变量而报错。

---

## 2. 为什么走“宿主代传字节”、iframe 边界与跨版本隔离

- **为什么子资源必须由父页面中转**：早期实测在 `opaque` origin 下，iframe 自己发起的任何子资源请求到达 DSH 时都会带 `Sec-Fetch-Site: cross-site` 且无浏览器 cookie，被 `/api` 认证门禁直接 403 拦截。因此确立协议：父页面（同源带 cookie）先 `fetch('/api/review.asset')` 取 `arrayBuffer()`，再经 `postMessage`（结构化克隆，不走 base64）转交给子帧自建 `blob:` URL；通信桥通过 `resolveCoreFile()` 并发探测候选路径并按 `mtime` 取最新（TTL 缓存 + `(file, mtimeMs, size)` 文本缓存，原地修改立即失效）后**内联注入**（`/api/review.bridge` 保留作具名出处）。
- **sandbox 安全边界取舍（0.2.5 起）**：审阅 iframe 使用 `sandbox="allow-scripts allow-same-origin"`，原因是嵌入式预览播放器等工程预览会在页面内嵌同源 iframe；此设定下审阅面页面被视作同源可信代码，仅可加载可信 Skill 的页面。
- **跨版本 `childNonce` 隔离**：`ReviewFrame` 在发起每次异步 `handleCall(data, callNonce)` 前捕获当前帧实例的 `childNonce`，并在 `surfaceRevision` 递增时立即作废旧 `childNonce`（无需等待新版本发来 `hello`）；异步 `panel.relay()` 返回或抛错时严格校验 `live && childNonce === callNonce`。一旦在异步期间发生 `revision` 递增重载或组件卸载，旧版本的迟到回执与状态提示会被直接丢弃，绝不串台污染新页面。

---

## 3. HTTP 接口清单

全部十一条路由均挂在 DSH Connection 的 `/api` 认证栅栏之下：**无有效浏览器会话 cookie 一律返回 401**（与未注册路径行为一致，验路由在不在必须带 cookie 对照 `/api/review.nonexistent` 回 404）；涉及加载审阅面的路由统一经 `withSurface()` 包装器处理，将 `loadSurface()` 抛出的路径包含性门禁错误精确映射为 403/404。

| 方法与路径 | 用途 | 关键校验与约束 |
| --- | --- | --- |
| `GET /api/review.current?sessionId=<id>` | 获取本对话审阅面清单、`revision` / `changedSeq`、`pollMs` 与旧兼容字段 | 按 `sessionId` 隔离；拿不到 `sessionId` 时进入 10 秒待认领队列；每 2 秒并发 `stat` 已通过真路径包含性门禁的 `watch` 路径 |
| `GET /api/review.surface?surface=<abs>` | 返回面元信息（`id` / `title` / `capabilities` / `wakeMode` / `host`） | `contract_version` 不为 `review-surface/2.0.0` 时在 `review_open` 返回 `warnings` |
| `GET /api/review.page?surface=<abs>` | 输出注入桥后的入口 HTML | 兼容裸标记与 `<script>` 包裹形态，缺 `{{REVIEW_BRIDGE}}` 时自动追加在 `</body>` 前；`"annotate": true` 时同步内联 `annotate.js` |
| `GET /api/review.bridge` | 获取当前选中公共桥源文件文本 | 供外部检查出典，内联注入前核验动作表派生出的「必须」清单；可选动作缺席只降级能力 |
| `GET /api/review.actions` | 把「页面能请宿主做什么」那张表交给侧栏 | 唯一一张表（`lib/action-table.js`）：桥的完整性、侧栏转交、宿主入口注册都从它派生；页面本身不读它 |
| `GET /api/review.asset?surface=<abs>&rel=<path>` | 流式读取 `surface.dir` 内单文件 | 经 `lib/seam-core.js` `canRead` 做 realpath 包含性校验防符号链接逃逸，越界 403 |
| `GET/POST /api/review.draft` | 读回或原样写入未提交草稿 | 读与写都要求 `capabilities` 声明 `draft`（否则 403）；写还要求声明 `draft` 文件（否则 409）且经 `admitWrite` 与 `pathsCollide` 校验，原子写落盘至规范路径；无草稿内容时读回 `{ draft: null }` |
| `POST /api/review.write` | `{ surface, payload, sessionId, submissionId? }` 原样写回 `feedback` 文件 | 无信封、换行与格式与无插件宿主逐字节一致（外层 `submissionId` 绝不写进反馈文件）；`feedback` 与 `wake-log.jsonl` 均经 `admitWrite` 包含性门禁校验，唤醒日志以 `O_NOFOLLOW` 仅记录主机级凭据（`submission_id` / `bytes`） |
| `POST /api/review.command` | 可选命令通道 | 仅 surface 声明 `command` 能力、且核心认可该后端时开放（否则 403，回执区分「没声明」与「宿主做不到」）；核心的 `review-command.mjs` 负责位置信任、递归安全校验与非重放执行 |
| `POST /api/review.wake` | `{ surface, unit, text, sessionId, submissionId? }` 提交唤醒消息 | 页面有传 `text` 时覆盖模板 `{unit}`；无 `sessionId` 直接 400；`wake-log.jsonl` 经 `admitWrite` + `O_NOFOLLOW` 写入 |
| `POST /api/review.upload?surface=<abs>&rel=<path>` | 流式写盘原始二进制附件至 `dir` 相对路径 | 要求 `asset-upload` 能力可用（否则 403）；采用 `requestBody: 'streaming'` + `readBodyLimited` 边读边计数超 **16 MiB** 立刻 `cancel()` 回 413；目标越界、悬空软链、目录或根目录落点回 403，缺失回 404 |

### 3.1 `capabilities` 交集原则

`init` 下发给页面的 `capabilities` 只由两件事决定：**宿主做得到什么**、**核心认不认可**。具体取

> 宿主实现 ∩ 当前这份桥提供的动作 ∩ surface 声明 ∩（`command` 另需 `planners-review-core` 的 `commandEnabled()` 认可）

宿主绝不向页面广告自己不支持的能力，防止界面亮起必然失败的按钮。插件里**没有后端名单**（见 [ADR-0001](docs/adr/0001-host-knows-no-content.md)）：加一个后端只改核心，不改这里。`capabilitiesOf()` 按完整输入键（含桥文件 `mtimeMs`/`size` 与配置）缓存结果，但对瞬时缺失的 `command` 后端或计算异常自动失效不留负缓存，确保后安装后端无需重启即可恢复；插件停用卸载时自动调用已加载命令运行器的 `shutdownWorkers()` 回收 `worker_stdio` 常驻进程。

入口准入与回执：

- `upload`：`asset-upload` 不可用时 403；回执区分「surface 没声明」与「宿主当前做不到」。
- `draft` 读与写：`draft` 不可用时 403，回执同样说清是哪一条没声明；写还要求 surface 声明 `draft` 文件（否则 409）。读在没有草稿内容时返回 `{ draft: null }`，与无插件宿主一致。
- `command`：`command` 不可用（没声明、桥没有这一行、或核心不认可该后端）时 403，回执同样区分原因；准入在调核心的 runner 之前。
- 桥缺少「必须」动作：页面拒绝加载，回执列出缺哪些；缺少可选动作（`draft` / `draftRead` / `command` / `upload`）只让对应能力不亮，页面照常打开，`review_open` 的 `warnings` 说明原因。
- `draft` 能力由 `draft` 这一个动作撑起；`draftRead` 缺席只让读回不可用，不会把草稿写入一起关掉。

### 3.2 动作声明表

「页面能请宿主做什么」只有一张表：`lib/action-table.js`。每个动作一行，写明动作名、是否必须、撑起哪个能力、落到哪条宿主入口、用什么方法、请求体/查询带哪些字段（含 `write` 与 `wake` 的外层信封字段 `submissionId`）、回执怎么翻译。三样东西从它派生，不再各写一份：

1. 宿主入口的注册（`actionRoutes()` → `apply()`）；
2. 桥的完整性清单（`requiredBridgeApi()` / `optionalBridgeApi()`）；
3. 侧栏的转交（`servedActions()` → `GET /api/review.actions` → `lib/client.js` 的 `carry()`）。

加一个动作只改表：漏了入口、漏了转交、漏了桥的清单，`test/action-table.test.mjs` 与 `test/relay.test.mjs` 会红。

### 3.3 `watch` 变化感知协议

`watch` 数组中路径以 **`review-surface.json` 文件所在目录** 为基准（不是 `surface.dir`）。`review_open` 与每次轮询的 `watchToken()` 均经 `landingOf` 校验每个条目落在 `surface.dir` 与 `surface.project_root` 的真实路径之内；任何越界或经过外部符号链接的条目在 `review_open` 的 `warnings` 中明确告警（对应校验器报 `watch_outside_dir`）并在轮询期被跳过。宿主轮询只读 `mtime` 与 `size`，步进时向帧推送规范事件 `{ type: 'review/changed' }`（无 payload、不重载页面），避免打断用户输入。不用 SSE 以维持零无鉴权路由红线。

---

## 4. 唤醒幂等（外层信封 `submissionId`）与日志回读核验

- **零业务窥探与外层信封去重（[ADR-0002](docs/adr/0002-vendored-seam-core-mirror-and-envelope-submission-id.md)）**：
  - 宿主彻底删除了历史上的业务字段剥离逻辑，**绝不读取或改写反馈载荷中的任何业务键名**。
  - **显式外层信封 `submissionId`（推荐）**：页面可通过 `review.write(payload, { submissionId })` 与 `review.wake({ unit, text, submissionId })` 在外层传输信封附带批次单号（例如 `annotate.js` 按编辑批次生成并在失败重试或连点时复用，任意修改后换新）。`submissionId` 仅留在请求信封、内存关联表与 `wake-log.jsonl` 中，**绝不写入落盘反馈文件**，保持双宿主落盘字节 100% 一致。
  - **不透明字节回退（向后兼容老页面）**：当单参数调用 `review.write(payload)` 省略外层 `submissionId` 时，宿主直接对序列化后的不透明原始字节流做 SHA-256 哈希——相同字节重试判重复，字节变化即产生新提交身份；无前置 `write` 且无 `submissionId` 的纯唤醒每次分配独立 UUID，绝不静默去重。
- **跨代宿主 API 探测、`seq > before` 判据与即时重复返回**：
  - DSH `0.2.2+` 删除了 `sessionController.inspect()`，改为 `state({ sessionId })` 与 `events({ address, maxMessages })`；插件启动与唤醒同时探测新版 `state/events`、旧版 `inspect`（`<=0.2.1`），缺任一关键宿主 API 启动时发出 `warn`；两者都缺失时返回 HTTP 200 **`accepted-unverified`**（附明确提示）而不是假绿或假红。
  - 只认可序列号**严格大于唤醒前水位 `before`（`seq > before`）**的证据（`agents.get(sessionId).inbox`、`session log: agent/inbox/spliced`、`session log: user/message`）：
    - 新入队 / 正在执行：`200 queued` / `200 in-turn`；
    - **即时去重返回**：核验循环一旦发现比 `before` 更旧或相等（`seq <= before`）的同 `requestId` 历史记录，**当即返回 `409 duplicate`**（不再无意义睡满 1 秒重试窗口）；客户端中继向人温和提示“已写入；本次没有新增通知（同一次提交之前已送达）”，避免假阴性报错；
    - 超窗口未找到且非去重：`502 undelivered`。
  - 已知实测限度：在回合失败路径上观察到 `updateQueue` 不会自动排空队列（曾测得一条入队消息停留 64 秒直到下次 prompt 顺带取走）。

---

## 5. 多标签、对话隔离与轮询器生命周期

- **规范路径作为标签主键**：标签声明 `multiple: true` 与 `keepMounted: true`；同一对话内以规范化后的 `review-surface.json` 绝对路径唯一标识一个标签——同一路径再次调用 `review_open` 递增 `revision` 刷新该帧，不同路径各自占独立标签（即使 `id` 相同也互不顶掉）。
- **引用计数的对话轮询器回收**：`lib/client.js` 为每个对话按活跃挂载标签数维护引用计数轮询器（`retainPolling` / `stopPolling` / `reconcilePollers`），仅在对话处于当前屏幕且有挂载标签时运行 2 秒轮询；当用户切换离屏、该对话全部标签卸载或插件停用时立刻取消并销毁对应定时器（杜绝定时器泄漏）。同时 `panel` 在内存中保留已见过的 `revision`，保证手动关闭的标签不会在后续轮询时自动弹回，只有 Agent 再次调 `review_open` 递增 `revision` 才重建。
- **对话绑定**：优先调用所属对话标签自己的 `tab.actions.openTab`；仅当该面所属对话当前正在屏幕前激活时才允许走全局控制器展开右侧栏。若后台触发时无法安全放置则进入待放置队列，等切回该对话时渲染；误放入旧布局的错对话标签拒渲染审阅内容，只提示归属错误。
- **同文件多面打开提醒（0.3.3）**：宿主以入口文件 `realpath` 记 30 分钟登记表，同一 HTML 被两个不同审阅面同时打开时在 `review_open` 返回 `warnings` 明说，避免静默覆盖。
- **接管在线本地监听（0.4.1）**：`review_open` 通过可选委托 `planners-review-core` 的 `preemptWaiter` 通知同审阅面在线的本地 `review-host.mjs wait` 监听（零额外写盘、兼容旧版核心）。

### 5.1 侧栏状态机

标签归属不再藏在 React 闭包里：`lib/client.js` 导出一个普通对象 `createPanel({ host, fetch, endpoint, now })`。它不碰 `window`、`document`、React；宿主（侧栏那层）把「屏幕上是哪个对话、布局里有哪些标签、哪些标签挂着」作为适配器交进来；`fetch` / `endpoint` / `now` 留了口子，缺省分别回落到 `globalThis.fetch` / `globalThis.location.href` / `Date.now`。它给出**三个决策动作**（下表）**加若干只读渲染读取**（`revision` / `title` / `changedSeq` / `latest` / `subscribe` / `surfaceForTab` / `problems`）—— 后面的那些只报告动作决定了什么，自己不做决定。界面只渲染、挂监听、把消息转进去。

| 动作 | 入参 | 回执 |
| --- | --- | --- |
| `observe(sessionId, answer)` 看一次清单 | 一次 `GET /api/review.current` 的应答；拿不到清单时传 `{ error }` | `{ placed, held, waiting, failed, poked, layout, pollMs }`：`waiting` 是「还没轮到」，`failed` 是「试过并失败」，原因同时留在 `problems()` |
| `place({ sessionId, surface, revision })` 放一个标签 | 哪份面、哪个对话、第几版 | `{ status: 'opened', via: 'tab'\|'screen' }`、`{ status: 'already', mounted }`、`{ status: 'waiting', reason }`、`{ status: 'failed', reason }` |
| `relay({ sessionId, surface, method, payload, submissionId })` 转交一次请求 | 桥的一次调用（含可选外层 `submissionId`） | `{ value, note? }`；拒绝时抛错，取不到动作表时点名「宿主没有提供动作表——可能是一份旧副本在应答」 |

「这是哪个对话」只有一套推导（同一文件导出的 `conversationOf()` / `isMisfiled()`），界面层与状态机读同一个答案。人关掉标签不再由「标签数变少」一个信号独判：探针抛错 = 不知道，布局为空 = 真没有，挂载中的标签 = 它还在；只有「剩下的标签都认得出来」时，没挂载的放置记录才算过期。放置失败会留下原因，不会被当成「这个对话还没轮到」。

失败要走到人眼前：外壳在帧底下只有一行字，由 `statusLine()` 决定 —— 有放置失败或轮询失败时写「放置失败：<原因>」/「轮询失败：<原因>」（多条用「；」连成一行），没有失败时一个字都不说（不加「正常 / 已连接」这类状态装饰）；普通成功回执 3.5 秒后自动淡出，`unverified` / `duplicate` 与错误提示常驻。轮询拿不到清单（连不上、非 2xx、不是 JSON）走 `observe(sessionId, { error })` 同一条路，下一次拿到清单就清掉那行。

行为检查在 `test/panel-placement.test.mjs`、`test/panel-render-state.test.mjs`、`test/panel-status-line.test.mjs`、`test/panel-relay.test.mjs`、`test/client-registration.test.mjs`、`test/frontend-isolation-properties.test.mjs`，真浏览器验收共用 `test/support/browser-core.mjs` 驱动 `test/browser/panel-conversations.browser.mjs`、`test/browser/shell-controls.browser.mjs`、`test/browser/draft-reload.browser.mjs` 与 `test/browser/theme-bridge.browser.mjs`。

---

## 6. 开发模式与版本兼容门禁

```bash
# 修改 lib/client.js 后免重启软链开发（host 侧 lib/index.js 改动仍需重启 dsh web）
ln -sfn /path/to/dsh-review-dock ~/.dsh/profiles/web/node_modules/dsh-review-dock
dsh web --dump-config | grep -A 2 review-dock
```

- `peerDependencies` 声明 `"@deepseek-ai/dsh": "^0.1.7-rc.1 || ^0.2.0-rc.1"`：由于 DSH `loadProfile` 按严格 prerelease 语义比对区间，写窄为 `^0.1.7-rc.1` 会导致桌面应用静默跳过 bundle。
- 实测环境记录（详情与边界见 [CHANGELOG.md](CHANGELOG.md)）：
  - **DSH `0.1.7-rc.2` / `0.2.0-rc.2` / `0.2.1-rc.1`**：隔离 `DSH_HOME` + Chromium 147 Playwright 全链路实测（桥连通、资产 blob URL、16 MiB/无能力 403、符号链真实路径、`read`/`readText`、`review/changed` 单次戳、安装与卸载对账）。
  - **DSH `0.2.2` + 桌面应用 `0.3.1`**：真机重启验证 system prompt 注入、`write`、`wake 200 queued`、重发 `409 duplicate`（真实 `state/events` 日志）与双面各自独立标签。
  - **本地测试基线（0.4.1+）**：`npm test` 全量回归（含 `seam-core-mirror` 共享内核 SHA-256 零漂移与路径包含性门禁/注入性质测试、`dock-fences-properties` 侧栏包含性门禁与外层信封性质测试、`frontend-isolation-properties` 跨版本隔离与轮询回收性质测试、`dual-host-parity` 双宿主同夹具对等测试、`submission-identity`、`action-table`、`relay`、`draft-read`、`capabilities`、`path-fence`、`command-transport`、`waiter-preemption` 与 `browser-acceptance` 等）。真浏览器验收需要 Playwright 与 `planners-review-core`；缺任一项时该条显式 skip 并说明原因。
  - **尚未在真机/线上单独跑过的项**：`github:thePlannerIvan/dsh-review-dock` git 短地址直装、`.tgz` 安装包安装、多会话后台同时触发双对话真机演练、上传超限实时 413 与 `accepted-unverified` 运行时缺失真机演示。
