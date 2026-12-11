# 安全说明

## 它是什么

一个**本机**插件：在 DSH 右侧栏注册一个标签页，把一份审阅面（`review-surface.json` + 它自己的页面）显示出来，serve/中转那个页面要的字节，把反馈落进面声明的文件，并通过会话把一句话交给 Agent。

## 已知的网络面与安全边界（请认真读这一段）

- **它注册的每一条 HTTP 路由都在 Connection 的 `/api` 栅栏下**：没有浏览器会话 cookie 一律 **401**，且请求的 `Origin` / `Sec-Fetch-Site` 必须先过 Host/Origin 校验。**本插件不注册任何无鉴权路由。**（0.1.x 曾经注册过裸的 `/ppt-review/*` 前缀路由并带写副作用，已在 0.2.0 删除。）
- 因此它**只在服务绑回环地址（127.0.0.1）时**才是这台机器的私有面。把 DSH 的 host 配成 `0.0.0.0` 会让**有浏览器会话的人**够到这些路由 —— 但不再是"同网络任何人都能读你的项目文件"。
- **4+1 路径包含性门禁（共享内核 `lib/seam-core.js`，与 `planners-review-core` 字节一致镜像并受 SHA-256 零漂移守卫）**：
  - `?surface=` 接受绝对路径，但必须先带有效会话 cookie，且 `loadSurface()` 强制校验 `project_root` 为真实目录（拒绝悬空/循环符号链接）并核验 `surface.dir` 严格包含于 `surface.project_root` 之内，越界一律 403/404。
  - 资产读取（`?rel=`）、正式反馈（`feedback`）、草稿（`draft`）与上传（`upload`）全部经过 `realpath` 包含性校验：沿途祖先逐段 `lstat`，**拒绝悬空或循环目录符号链接**、拒绝覆写现有符号链接/目录/目标根目录本身，且落盘严格使用准入返回的规范真实路径执行原子写入。
  - **唤醒日志（`wake-log.jsonl`）包含性门禁**：`write` 与 `wake` 追加唤醒日志前同样经 `admitWrite` 准入，并以 `O_NOFOLLOW` 打开追加，阻止沿符号链接越界写盘。
  - **草稿与决定防撞**：`draft` 与 `feedback` 不仅比对字面路径，还比对双方规范真实路径（防符号链接目录别名）、macOS/Windows 大小写折叠等价以及同 inode 硬链接，撞车一律 409 拒绝。
  - **`watch` 路径包含性门禁**：`review_open` 与每次轮询均对 `watch` 条目做 `realpath` 包含性校验，拒绝指向 `surface.dir` 或 `surface.project_root` 之外的符号链接监视目标并在打开回执 `warnings` 中告警。
  - **没有全局目录白名单** —— 能写出一份 surface 文件并让 Agent 打开它的人，就能让这个插件读那棵经校验的 `dir` 并写该 `project_root` 内声明的落点。
- **页面跑在同源沙箱里（`sandbox="allow-scripts allow-same-origin"`）**：自 0.2.5 起，为支持嵌入式播放器等在页面内再创建同源子帧的场景，iframe 启用了 `allow-same-origin`，与 DSH 页面同源。因此**审阅面页面属于可信 Skill 代码**（可读宿主应用同源 DOM/存储并经父页面中转请求）。资产与桥依然由父页面通过 `postMessage`（校验 `event.source === iframe.contentWindow` + 实例级 `childNonce`，且异步回执返回时复核调用前捕获的 `childNonce` 防跨版本串台）统一注入与中转，与无插件本地宿主保持同一接缝协议。
- `/api/review.current` 按 DSH 会话隔离：每个会话有自己的 surface、revision 与变更戳；请求缺少 `sessionId` 会被拒绝。侧栏也不再用跨会话的 `localStorage` 记忆 surface，因此视频会话不会继承 PPT 会话的审阅面；离屏或卸载标签时自动回收 2 秒轮询定时器。
- **宿主零业务语义**：插件不解析反馈载荷内部字段；可选的外层传输信封 `submissionId` 仅用于唤醒去重与唤醒日志凭据，绝不写入反馈文件。
- **页面是产出方写的代码**。它在你浏览器里跑，可以发同源请求（经父页面中转）。只挂你自己信任的 Skill 产出的 surface。

## 使用建议

1. **不要把 DSH 的 host 暴露到回环之外**。需要远程访问就用 SSH 隧道或反向代理自己加认证层。
2. 只在你信任的产出方与项目上使用。
3. 反馈会**写入 surface 声明的文件**（相对 surface 文件解析，且必须落在 `project_root` 内）。别把项目目录设为系统目录。
4. 插件本身**不扫描**任何目录、**不写**反馈文件以外的位置；它只在 `review_open` 时读一份 surface 文件。

## 报告问题

发现安全问题请**私下**联系：Lawyif@163.com（不要先开公开 issue）。
请附上：DSH 版本、插件版本、你的 host 配置（是否非回环）、复现步骤。

## 不在范围内

- 项目资料本身的保密（插件只读 surface 声明的那棵树，只写它声明的那个文件）。
- 产出方页面的自身安全（那是 Skill 的代码）。
- DSH 宿主与服务自身的漏洞。
- 有权限访问你这台机器的人。
