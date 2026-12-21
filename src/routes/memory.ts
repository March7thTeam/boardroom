import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context";
import {
  approveLink,
  createEntry,
  deleteEntry,
  findExistingProjectEvent,
  linkSummary,
  listEntries,
  listLinks,
  listPointers,
  loadEntry,
  pointerLinkView,
  readPointer,
  rejectLink,
  requestLink,
  revokeLink,
  setShareable,
  spaceFor,
  type Actor,
  type LinkRow,
} from "../domain/memory";
import { HttpError } from "../lib/http-error";
import { parseBody } from "../lib/http";
import { requireUser } from "../middleware/identity";
import { requireProjectMember } from "../middleware/project";

/**
 * 人类侧记忆接口（P1）。
 *
 * 权限收敛为两条：
 *   * 项目成员可读写本项目空间的条目（写入一律过密钥扫描）；
 *   * 打开/关闭 `shareable` 是「条目作者本人」或「项目 owner/admin」的人类动作——
 *     对外可见属于人类决策，agent 凭借项目内写权限也拿不到。
 */
export const memoryRoutes = new Hono<AppEnv>();

function humanActor(c: Context<AppEnv>): Actor {
  return { type: "user", id: c.get("user").id };
}

function expectedVersion(c: Context<AppEnv>): number {
  const raw = c.req.header("If-Match");
  if (!raw) throw new HttpError(428, "PRECONDITION_REQUIRED", "If-Match header is required");
  const value = Number(raw.trim().replace(/^W\//, "").replace(/^"|"$/g, ""));
  if (!Number.isInteger(value) || value < 1) {
    throw new HttpError(400, "INVALID_ARGUMENT", "If-Match must be a memory entry version");
  }
  return value;
}

function queryMessageId(c: Context<AppEnv>): string | null {
  const raw = c.req.query("message_id");
  if (raw === undefined) return null;
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 200) throw new HttpError(400, "INVALID_ARGUMENT", "message_id must be at most 200 characters");
  return value;
}

const entryInput = z.object({
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string().max(64)).max(20).optional(),
  source_card_id: z.string().trim().min(1).max(64).optional().nullable(),
  message_id: z.string().trim().min(1).max(200).optional(),
});

const shareableInput = z.object({
  shareable: z.boolean(),
  message_id: z.string().trim().min(1).max(200).optional(),
});

/** 申请链接：pid 是目标项目，entry_id 来自另一个项目。 */
const linkInput = z.object({
  entry_id: z.string().trim().min(1).max(64),
  message_id: z.string().trim().min(1).max(200).optional(),
});

const linkActionInput = z.object({
  reason: z.string().trim().max(500).optional(),
  message_id: z.string().trim().min(1).max(200).optional(),
});

async function loadLink(db: D1Database, linkId: string): Promise<LinkRow> {
  const link = await db.prepare("SELECT * FROM memory_entry_links WHERE id = ?1").bind(linkId).first<LinkRow>();
  if (!link) throw new HttpError(404, "NOT_FOUND", "memory link not found");
  return link;
}

/** pid 决定确认的是哪一侧；两侧都要人类确认才生效。 */
function sideFor(link: LinkRow, projectId: string): "source" | "target" {
  if (link.from_project_id === projectId) return "source";
  if (link.to_project_id === projectId) return "target";
  throw new HttpError(404, "NOT_FOUND", "memory link not found");
}

/** 审批与撤销是 owner/admin 动作：普通成员不能替他所在的项目放行内容。 */
function requireOwnerAdmin(c: Context<AppEnv>): void {
  const role = c.get("projectRole");
  if (role !== "owner" && role !== "admin") {
    throw new HttpError(403, "FORBIDDEN", "project owner/admin required");
  }
}

memoryRoutes.get("/projects/:pid/memory", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const space = await spaceFor(c.env.DB, project.id);
  // A target project can receive snapshots before it ever creates an entry, so
  // the overview must still list inbound links when no space exists yet.
  const counts = await c.env.DB
    .prepare(`SELECT
      (SELECT COUNT(*) FROM memory_entries WHERE space_id = ?1 AND status = 'active') AS entry_count,
      (SELECT COUNT(*) FROM memory_entry_links l JOIN memory_entries e ON e.id = l.entry_id
        WHERE e.space_id = ?1 AND l.state = 'active') AS link_count`)
    .bind(space?.id ?? "")
    .first<{ entry_count: number; link_count: number }>();
  return c.json({
    project_id: project.id,
    space: space ? { id: space.id, slug: space.slug, name: space.name, created_at: space.created_at } : null,
    entry_count: counts?.entry_count ?? 0,
    link_count: counts?.link_count ?? 0,
    links: await listLinks(c.env.DB, project.id),
  });
});

memoryRoutes.get("/projects/:pid/memory/entries", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const space = await spaceFor(c.env.DB, project.id);
  if (!space) return c.json({ entries: [], next_cursor: null, has_more: false });
  const limitRaw = Number(c.req.query("limit") ?? 50);
  const result = await listEntries(c.env.DB, space.id, {
    since: c.req.query("since"),
    cursor: c.req.query("cursor"),
    limit: Number.isInteger(limitRaw) ? limitRaw : 50,
  });
  return c.json(result);
});

memoryRoutes.post("/projects/:pid/memory/entries", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const body = await parseBody(c, entryInput);
  const actor = humanActor(c);

  if (body.message_id) {
    const previous = await findExistingProjectEvent(c, project.id, body.message_id);
    if (previous) return c.json({ ...previous }, 200);
  }

  const result = await createEntry(c, {
    projectId: project.id,
    actor,
    title: body.title,
    body: body.body,
    tags: body.tags,
    sourceCardId: body.source_card_id ?? null,
    messageId: body.message_id ?? null,
  });
  return c.json({ entry: result.entry, ...result.event }, result.event.duplicate ? 200 : 201);
});

memoryRoutes.delete("/projects/:pid/memory/entries/:eid", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const actor = humanActor(c);
  const version = expectedVersion(c);
  const revokeLinks = ["1", "true"].includes((c.req.query("revoke_links") ?? "").toLowerCase());
  const messageId = queryMessageId(c);

  if (messageId) {
    const previous = await findExistingProjectEvent(c, project.id, messageId);
    if (previous) {
      // `revoke_links` is a query flag, so it is not part of the request hash.
      // A replay that changes the containment intent must not be answered with
      // the earlier receipt: that would report success without revoking.
      if ((previous.revoke_links ?? false) !== revokeLinks) {
        throw new HttpError(409, "CONFLICT", "message_id already belongs to a different request");
      }
      return c.json({ ...previous }, 200);
    }
  }

  const result = await deleteEntry(c, {
    projectId: project.id,
    actor,
    entryId: c.req.param("eid"),
    expectedVersion: version,
    messageId,
    revokeLinks,
    projectRole: c.get("projectRole"),
  });
  return c.json(result);
});

memoryRoutes.post("/projects/:pid/memory/entries/:eid/shareable", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const body = await parseBody(c, shareableInput);
  const actor = humanActor(c);
  const entry = await loadEntry(c.env.DB, c.req.param("eid"));
  if (entry.project_id !== project.id) throw new HttpError(404, "NOT_FOUND", "memory entry not found");

  const role = c.get("projectRole");
  const isAuthor = entry.created_by_type === "user" && entry.created_by_id === actor.id;
  if (!isAuthor && role !== "owner" && role !== "admin") {
    throw new HttpError(403, "FORBIDDEN", "only the entry author or a project owner/admin can change the sharing flag");
  }

  if (body.message_id) {
    const previous = await findExistingProjectEvent(c, project.id, body.message_id);
    if (previous) return c.json({ ...previous }, 200);
  }

  const result = await setShareable(c, {
    projectId: project.id,
    entryId: entry.id,
    shareable: body.shareable,
    actor,
    messageId: body.message_id ?? null,
  });
  return c.json({ entry: result.entry, revoked_links: result.revoked_links, ...result.event });
});

memoryRoutes.get("/projects/:pid/memory/links", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  return c.json({ project_id: project.id, links: await listLinks(c.env.DB, project.id) });
});

/** 入向指针列表：目标项目任意成员可见，只返回元数据与标题。 */
memoryRoutes.get("/projects/:pid/memory/pointers", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const pointers = await listPointers(c.env.DB, project.id);
  return c.json({
    project_id: project.id,
    pointers: pointers.map(({ link, entry }) => ({
      link_id: link.id,
      entry_id: entry.id,
      title: entry.title,
      source_deleted: entry.source_deleted,
      from_project_id: link.from_project_id,
      activated_at: link.target_approved_at,
    })),
  });
});

/** 读取生效快照正文：仅目标项目成员且链接 state='active'。 */
memoryRoutes.get("/projects/:pid/memory/pointers/:lid", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const { link, entry } = await readPointer(c.env.DB, project.id, c.req.param("lid"));
  return c.json({ link: pointerLinkView(link), entry });
});

/** 发起申请；pid 是**目标**项目（要引入这条记忆的项目）。 */
memoryRoutes.post("/projects/:pid/memory/links", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  const body = await parseBody(c, linkInput);
  const actor = humanActor(c);

  if (body.message_id) {
    const previous = await findExistingProjectEvent(c, project.id, body.message_id);
    if (previous) return c.json({ ...previous }, 200);
  }

  const result = await requestLink(c, {
    toProjectId: project.id,
    entryId: body.entry_id,
    actor,
    messageId: body.message_id ?? null,
  });
  return c.json({ link: linkSummary(result.link), ...result.event }, result.event.duplicate ? 200 : 201);
});

/** 确认链接：pid 决定是哪一侧（源项目 / 目标项目），两侧都确认才 active。 */
memoryRoutes.post("/projects/:pid/memory/links/:lid/approve", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  requireOwnerAdmin(c);
  const actor = humanActor(c);
  const link = await loadLink(c.env.DB, c.req.param("lid"));
  const side = sideFor(link, project.id);
  const body = await parseBody(c, linkActionInput);

  if (body.message_id) {
    const previous = await findExistingProjectEvent(c, project.id, body.message_id);
    if (previous) return c.json({ ...previous }, 200);
  }

  const result = await approveLink(c, {
    projectId: project.id,
    linkId: link.id,
    side,
    actor,
    messageId: body.message_id ?? null,
  });
  return c.json({ link: linkSummary(result.link), ...result.event });
});

memoryRoutes.post("/projects/:pid/memory/links/:lid/reject", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  requireOwnerAdmin(c);
  const actor = humanActor(c);
  const link = await loadLink(c.env.DB, c.req.param("lid"));
  sideFor(link, project.id);
  const body = await parseBody(c, linkActionInput);

  if (body.message_id) {
    const previous = await findExistingProjectEvent(c, project.id, body.message_id);
    if (previous) return c.json({ ...previous }, 200);
  }

  const result = await rejectLink(c, {
    projectId: project.id,
    linkId: link.id,
    actor,
    reason: body.reason ?? null,
    messageId: body.message_id ?? null,
  });
  return c.json({ link: linkSummary(result.link), ...result.event });
});

/** 撤销可由源项目或目标项目执行：源项目删除后 from_project_id 为 NULL，此时只剩目标项目。 */
memoryRoutes.post("/projects/:pid/memory/links/:lid/revoke", requireUser, requireProjectMember, async (c) => {
  const project = c.get("project");
  requireOwnerAdmin(c);
  const actor = humanActor(c);
  const link = await loadLink(c.env.DB, c.req.param("lid"));
  // 源项目删除后 from_project_id 为 NULL；此后由目标项目负责移除这条链接。
  if (link.from_project_id !== project.id && link.to_project_id !== project.id) {
    throw new HttpError(404, "NOT_FOUND", "memory link not found");
  }
  const body = await parseBody(c, linkActionInput);

  if (body.message_id) {
    const previous = await findExistingProjectEvent(c, project.id, body.message_id);
    if (previous) return c.json({ ...previous }, 200);
  }

  const result = await revokeLink(c, {
    projectId: project.id,
    linkId: link.id,
    actor,
    reason: body.reason ?? null,
    messageId: body.message_id ?? null,
  });
  return c.json({ link: linkSummary(result.link), ...result.event });
});
