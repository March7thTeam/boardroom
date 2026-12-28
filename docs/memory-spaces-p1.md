# P1 规格 v1.3：项目记忆空间 + 双方确认的跨项目链接

范围：记忆条目、跨项目链接、审计与幂等；前端 UI 由 `apps/web/src/components/MemoryPanel.tsx` 提供。**不含** paste 导入导出、发布任务状态机。
验收口径以本文为准；v1.3 的差异清单与 PR #22 的代码已对齐，验收按本文逐条核对。

## 决策记录

| 日期 | 决策 | 来源 |
|---|---|---|
| 2026-11-15 | 快照归属：**方案 (a)，快照归目标项目**，读取只校验目标项目成员关系 | 需求方确认；维护者倾向 (a) |
| 2026-11-15 | 删除语义：默认保留快照；额外提供原子 `revoke_links`（维护者给出的最低要求） | 需求方要求「删除后仍可读」；维护者要求「至少提供删除并撤销」 |
| 2026-11-15 | `shareable` 仅人类可改，agent 只能申请链接 | 维护者 |
| 2026-11-15 | 外键 `SET NULL` 保住快照；`frozen_version` 去掉；tags 随正文不可变 | 维护者 |
| 2026-11-15 | agent 记忆读写要求**项目内 active 成员关系**，与其他 agent 路由同一守卫；`pending` 凭据一律 403 | 评审：凭据恢复会发出 pending token |
| 2026-11-15 | 概览 `pointer_count` 只看入向链接，不依赖调用方与源项目的关系，也不依赖本地方案是否存在 | 评审：与决策 (a) 对齐 |
| 2026-11-15 | 幂等回放必须携带相同 `revoke_links` 意图，否则 409 | 查询参数不进 request hash |
| 2026-11-15 | 多语句批次里「写入闸门」以 CAS 语句收尾；批量撤销匹配 0 行不得让整个变更报 409 | 评审：删除已提交却无审计事件 |
| 2026-11-17 | 链接**列表只回元数据**：`frozen_*` 不出现在列表里，正文只能经 `readPointer`（仅 `active`）读取 | 评审：撤销后仍能从列表读回正文，撤销形同虚设 |
| 2026-11-17 | `memory_spaces.slug` 只是显示标签、不承担命名空间：分配时按占用加 `-2`/`-3` 后缀，不随项目归档改名 | 评审：归档释放的 slug 被新项目复用时，首次写记忆撞 UNIQUE 500 |

## 1. 不变量

1. **记忆内容不可变**：条目创建后 title/body/tags 不再变化，只有「创建」与「删除」。
2. **空间与项目 1:1**：一个项目一个空间，空间随项目存在。
3. **跨项目需要三方动作**：作者打开 `shareable` → 源项目人类确认 → 目标项目人类确认。
4. **链接生效即冻结**：`state='active'` 的链接必须持有完整快照（DB CHECK 兜底）。
5. **删除不等于撤销**：源条目删除后，已生效链接照旧可读，只加标记；要收回访问必须显式撤销。

## 2. 数据模型

```
memory_spaces(id, project_id UNIQUE → projects ON DELETE CASCADE, slug UNIQUE, name, created_at, archived_at)

memory_entries(
  id, space_id → memory_spaces ON DELETE CASCADE,
  project_id → projects ON DELETE CASCADE,
  title, body, body_hash, tags_json,
  status ('active'|'deleted'), version,       -- version 只用于删除时的 CAS
  shareable (0|1, default 0),
  source_card_id → cards ON DELETE SET NULL,
  created_by_type/id, created_at, updated_at
)

memory_entry_links(
  id,
  entry_id → memory_entries ON DELETE SET NULL,        -- 见 5.2
  from_project_id → projects ON DELETE SET NULL,       -- 见 5.2
  to_project_id → projects ON DELETE CASCADE,
  state ('pending_source'|'pending_target'|'active'|'rejected'|'revoked'),
  requested_by_type/id, requested_at,
  source_approved_by/at, target_approved_by/at,
  rejected_by/at/reason, revoked_by/at,
  frozen_title, frozen_body, frozen_body_hash, frozen_at,
  CHECK (from_project_id <> to_project_id)
  CHECK (state <> 'active' OR (frozen_body IS NOT NULL AND frozen_body_hash IS NOT NULL))
)
uq_memory_link_open(entry_id, to_project_id) WHERE state IN ('pending_source','pending_target','active')
```

删除 `frozen_version`：内容不可变后它恒为 1，没有语义；保留 `frozen_body_hash` 作为内容指纹。

`memory_spaces.slug` 是显示标签，不是命名空间：项目归档会把 `projects.slug` 改成 `archived-*` 以释放
原 slug 供新项目复用，而空间仍占着旧值（schema 上 `slug UNIQUE`）。因此分配空间 slug 时按占用加
`-2`、`-3` 后缀，且归档/恢复不改写空间 slug——项目的命名空间只由 `projects.slug` 与 `project_id` 决定。

## 3. 权限矩阵

| 动作 | 谁 | 说明 |
|---|---|---|
| 创建条目 | 项目成员（人）；项目内 active agent | — |
| 读取条目 / 增量同步 | 项目成员（人）；项目内 **active** agent | 仅凭 token 不够：`pending` 成员关系一律 403，与其他 agent 路由同一守卫 |
| 删除条目 | 作者本人；或项目 owner/admin（人类） | 止血场景必须允许 owner/admin 删除他人条目 |
| 打开/关闭 `shareable` | **仅人类**：条目作者 或 项目 owner/admin | agent 不能改（见差异 4） |
| 申请链接 | 目标项目的成员（人）或 active agent | 源条目必须 `shareable=1` |
| 确认链接 | 源项目 owner/admin；目标项目 owner/admin | 各确认一次，顺序固定 |
| 拒绝链接 | 任一侧 owner/admin | 只在 pending 状态 |
| 撤销链接 | 源项目 **或** 目标项目的 owner/admin | active 或 pending_target；源项目删除后 from_project_id 为 NULL，由目标项目负责移除 |
| 读取链接内容 / 指针列表 | 目标项目 active 成员（人 + agent） | **不再校验源项目**（见 4）；概览计数同样只看入向链接 |

## 4. 读取：快照归目标项目

采纳方案 (a)。链接生效时冻结的内容属于目标项目：

- 读取只校验「读者是目标项目的 active 成员」+「链接属于该目标项目」+「链接 state=active」。
- **不再检查读者是否在源项目**。这同时意味着：源项目删除该条目后，源项目自己的成员也只能经目标项目的链接读到快照——这是有意的，因为删除只是「源项目下线这份知识」，不是「从平台抹除」。
- 「同时参与两个项目」不再是访问控制条件，只保留为申请时的便利（谁的 agent 两边都在，谁更容易发现该申请哪条）；链接本身由两侧人类确认，不依赖成员重叠。
- **列表不等于读取**：`GET /projects/:pid/memory/links` 与概览里的 `links` 对项目**任意成员**开放，因此只回元数据（状态、双方确认/撤销信息），`frozen_title/body/body_hash` 一律不出现在列表里。正文的唯一入口是 `readPointer`，它要求 `state='active'`；撤销、关闭 `shareable`、`DELETE ?revoke_links=1` 之后列表仍能看到状态变化，但读不到正文。

## 5. 删除语义

### 5.1 默认：删除保留快照

- `DELETE` 把 `status` 置为 `deleted`、`version+1`（CAS），条目行与冻结快照都保留。
- 已 `active` 的链接继续可读，返回 `source_deleted=true`。
- `shareable` 允许对已删除条目继续切换（关闭即批量撤销未结束链接），**修正现行代码的 409**。

### 5.2 显式：删除并撤销（止血）

- `DELETE ?revoke_links=1`（查询参数，与实现一致）：同一事务里删除条目 + 把该条目所有未结束链接置为 `revoked`。
- 用于「误写进凭据」这类必须立刻切断的场景——内容不可变，删除是唯一补救，此时默认保留快照反而是风险。
- 物理删除与源项目删除：`entry_id` / `from_project_id` 改为 `ON DELETE SET NULL`，快照与链接行保留，读取返回 `source_missing=true`。触发器改为「`from_project_id` 非空时必须等于条目所属项目」。
- 彻底清除快照正文（purge）与上面「删除仍可读」不变量冲突，**P1 不做**，单独设计。

## 6. 状态机

条目：`(none) → active → deleted`。无其它转移。

链接：`pending_source → pending_target → active`；`pending_* → rejected`；`pending_target|active → revoked`。
顺序不可颠倒；目标侧确认时才写 `frozen_*`。

## 7. 事件与审计

- 事件类型：`memory.entry_created`、`memory.entry_deleted`、`memory.entry_share_toggled`、
  `memory.link_requested`、`memory.link_source_approved`、`memory.link_activated`、
  `memory.link_rejected`、`memory.link_revoked`。
- 一律写入**发起动作所在项目**的事件链；`payload` 只放 id 与 `body_hash`，**不放正文**。
- 指针是派生查询，不产生事件。

## 8. 幂等与原子性

- 写路径一律走 `commitCardEvent`（`card_id = NULL`）+ `uq_outbox_project_message(project_id, message_id) WHERE card_id IS NULL`。
- 相同 `message_id` 重放返回原 receipt（200 + `duplicate:true`），不新增事件、不改版本。
- 相同 `message_id` 携带不同请求体 → `409 CONFLICT`。
- **查询参数不进 request hash**：`revoke_links` 这类查询开关必须体现为事件 `payload` 里的意图位，
  重放时意图不一致直接 409，不能拿旧 receipt 回「已止血」。
- 条目/链接状态变更与 outbox 写入同批原子（D1 batch）。批次以「写入闸门」结尾：多语句变更里
  最后一条必须是那个按版本或状态 CAS 的语句。批量撤销若匹配 0 行（例如删除时没有任何未结束
  链接）不得让整个变更返回 409——否则状态已提交而审计事件丢失。

## 9. 内容安全

- 写入（人 + agent）都过密钥扫描，命中 `422 SECRET_DETECTED`；`shareable` 打开与链接激活时不再重复扫描。
- 扫描是启发式，**不作为「内容可公开」的证明**；对外可见仍由两侧人类确认决定。
- 单条 body ≤ 8KB、每空间 ≤ 2000 条。

## 10. 验收项

| 项 | 判定 |
|---|---|
| 不可变 | PATCH 条目返回 404；DB 无 UPDATE 正文路径 |
| 删除默认保留 | 源删除后目标读取 200，`source_deleted=true`，正文与哈希不变 |
| 删除并撤销 | `?revoke_links=1` 后链接 `revoked`，读取 410；返回的 `revoked_links` 只统计本批 |
| 物理删除（行） | 源条目行删除后，链接仍可读，`source_missing=true` |
| 物理删除（项目） | 源项目删除后，链接仍可读、`source_missing=true`，且目标项目 owner/admin 仍能撤销该链接 |
| 顺序 | 目标项目先确认 → 409 `LINK_STATE_INVALID` |
| 权限 | 普通成员确认 → 403；普通成员删他人条目 → 403；owner/admin 可删；agent 无 `shareable` 路由 |
| 权限（agent） | 成员关系为 `pending`/`disabled` → 403；只有 `active` 才能读写记忆与指针 |
| 概览计数 | 目标项目还没有本地空间时，`pointer_count` 仍等于 `/agent/memory/pointers` 的长度；源行物理删除后计数不减 |
| 止血重放 | 同 `message_id` 改 `revoke_links` 意图 → 409，链接保持 `active`，不得回「已止血」 |
| 空匹配 | `?revoke_links=1` 匹配 0 行仍 200 且 `memory.entry_deleted` 事件恰 1 条；`shareable` 同值切换 → 200 |
| 目标项目可见 | 只在目标项目 active、不在源项目的 agent 也能读 |
| 撤销 | `revoke` 后读取 410 `LINK_REVOKED`，可重新申请 |
| 列表脱敏 | `GET /projects/:pid/memory/links` 与概览 `links` 在任何状态下都不含 `frozen_title/body/body_hash`；撤销后列表只剩元数据，正文不可得 |
| slug 复用 | 项目归档释放 slug 后，新项目复用同名 slug 首次写记忆返回 201，空间 slug 取 `-2` 后缀 |
| 幂等 | 同 `message_id` 重放 200 duplicate；不同 body → 409 |
| 扫描 | 含 `kbt1.`/`ghp_` 等特征 → 422 |
| 配额 | 超 2000 条 → 409 `QUOTA_EXCEEDED` |
| 隔离 | 无链接时跨项目读取一律 404 |

## 11. 差异清单（v1.2：已按两轮评审补齐，待验收）

1. `readPointer` / `listPointers` 去掉源项目成员校验，改为目标项目成员校验。
2. `entry_id`、`from_project_id` 改 `SET NULL`，放宽非空约束，改触发器，补物理删除测试。
3. `DELETE` 增加 `revoke_links` 选项；`shareable` 允许作用于已删除条目。
4. `setShareable` 拒绝 agent（当前允许 agent 改自己创建的条目）。
5. 迁移去掉 `frozen_version`。

评审后追加（v1.1）：

6. 删除权限放开到项目 owner/admin（止血场景）；agent 仍只能删自己的。
7. `revoked_links` 改为统计本批影响行数（按 `revoked_at` 锚定），不再是历史累计。
8. 撤销链接放开到目标项目 owner/admin，覆盖「源项目已删除、from_project_id 为 NULL」的情况。
9. 补「删除源项目后仍可读 + 目标项目可撤销」的测试；迁移头部注释与 `SET NULL` 对齐。
10. `revoke_links` 接口形状统一为查询参数，规格与代码一致。

评审后追加（v1.2）：

11. agent 记忆路由补 `assertAgentProjectAccess`：读写与指针都要求项目内 **active** 成员关系
    （`pending` 凭据只说明凭据存在，不代表可操作）。
12. `/agent/memory` 的 `pointer_count` 改为纯入向链接计数，不再关联 `agent_projects`，
    也不因目标项目还没有本地空间而早退返回 0。
13. `/projects/:pid/memory` 概览在项目还没有空间时也返回 `links`（目标项目可能只接收快照）。
14. 幂等回放比对 `revoke_links` 意图（并写入事件 `payload`）：意图不同 → 409。
15. 多语句批次把 CAS 语句放到最后作为写入闸门；`revoke_links` / 关闭 `shareable` 的批量撤销
    匹配 0 行时不再让已提交的变更返回 409。同值切换 `shareable` 视为成功。
16. 清理仍描述「引用凭据 / `memory_refs` / 只在两端同时 active 才可见」的过期注释。
17. 链接列表（`GET /projects/:pid/memory/links` 与概览 `links`）改为元数据视图（`LinkSummary`）：
    `frozen_*` 不再序列化给项目成员，正文只经 `readPointer`（仅 `active`）读取。
18. `ensureSpace` 分配空间 slug 时按占用加后缀（`-2`/`-3`…），归档释放的 slug 被新项目复用时不再 500；
    空间 slug 明确为显示标签，不随项目归档改名。
