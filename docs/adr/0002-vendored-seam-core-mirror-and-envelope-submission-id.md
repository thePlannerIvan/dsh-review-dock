---
status: accepted
references: docs/adr/0001-host-knows-no-content.md
---

# 共享接缝内核字节镜像与外层传输信封 `submissionId` 去重

为同时满足「与 `planners-review-core` 零安全逻辑漂移」「插件独立安装冷启动即带完整路径围栏」与「严格恢复 [ADR-0001](0001-host-knows-no-content.md) 宿主零业务窥探」三项约束，本仓库确立两项架构决定：

1. **仓内保留字节级共享接缝内核镜像（`seam-core`）**：路径包含性校验（含悬空目录软链拦截、禁止目录与根目录写入）、HTML 注入点替换、原子写盘、MIME 与限流读体不再在 `dsh-review-dock` 独立维护第二套实现，而是直接以字节一致镜像同步自 `planners-review-core` 唯一真源，并由测试门禁校验与同级 Core 源码 SHA-256 完全一致（离线单仓测试亦可零外部依赖运行）。
2. **彻底删除 `submissionIdentity()` 业务字段剥离，改用传输信封可选 `submissionId`**：此前为防止同一提交重试重复唤醒，宿主硬编码剥离了载荷内的 `provenance.submitted_at`、`provenance.wake` 与 `items[].id`，直接违背 ADR-0001 且对新审阅面（如网页批注的 `created_at`）天然漏检。现改为在 `write` / `wake` 的外层传输信封支持可选 `submissionId`（不写进落盘反馈文件，由审阅页按编辑批次生成并在重试时复用）；当旧页面未传 `submissionId` 时，宿主仅对落盘原始字节流做 SHA-256 哈希，不解析载荷任何业务键名。经全库核验，现役所有 Skill（`planners-note`、`planners-board`、`video-craft`、`keywords`）均无回归影响。

## Considered Options

- **运行时从 `planners-review-core` 动态导入路径围栏与原子写（否决）**：外部用户可能先安装本插件或持有旧版 Core，缺失基础内核会导致冷启动不可用或被迫维护第二套降级逻辑。
- **继续扩充 `submissionIdentity()` 忽略字段黑名单（把 `created_at` 等加入名单）（否决）**：持续违背 ADR-0001，每新增一种审阅面都要修改插件并要求用户重启 DSH。

## Consequences

- `dsh-review-dock` 仓内不得直接修改镜像内核业务逻辑；任何改动必须先改 `planners-review-core` 真源再同步镜像并通过零漂移守卫。
- 宿主代码中彻底清除所有上游业务字段名，未来新增任何审阅面协议均无需修改或重启本插件。
