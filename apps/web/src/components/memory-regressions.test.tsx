// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, ApiError } from "../api";
import { I18nProvider } from "../i18n";
import type {
  MemoryEntry,
  MemoryLink,
  MemoryPointer,
  MemoryPointerSnapshot,
  ProjectMember,
  ProjectSummary,
} from "../types";
import { MemoryPanel } from "./MemoryPanel";

const clients: QueryClient[] = [];
const projectId = "prj_test";
const otherProjectId = "prj_other";
const ownerId = "usr_owner";
const now = "2026-12-28T00:00:00.000Z";

const projects: ProjectSummary[] = [
  { id: projectId, slug: "alpha", name: "Alpha", role: "owner" },
  { id: otherProjectId, slug: "beta", name: "Beta", role: "owner" },
];

const members: ProjectMember[] = [
  {
    id: ownerId,
    email: "owner@example.com",
    display_name: "Owner",
    global_role: "member",
    global_status: "active",
    role: "owner",
    added_at: now,
  },
];

const entry: MemoryEntry = {
  id: "me_test",
  space_id: "ms_test",
  project_id: projectId,
  title: "Release checklist",
  body: "step 1",
  tags: ["ops"],
  status: "active",
  version: 1,
  shareable: true,
  source_card_id: null,
  created_by: { type: "user", id: ownerId },
  created_at: now,
  updated_at: now,
};

const pendingLink: MemoryLink = {
  id: "ml_test",
  entry_id: entry.id,
  from_project_id: projectId,
  to_project_id: otherProjectId,
  state: "pending_source",
  requested_by_type: "user",
  requested_by_id: ownerId,
  requested_at: now,
  source_approved_by: null,
  source_approved_at: null,
  target_approved_by: null,
  target_approved_at: null,
  rejected_by: null,
  rejected_at: null,
  rejected_reason: null,
  revoked_by: null,
  revoked_at: null,
};

const pointer: MemoryPointer = {
  link_id: "ml_inbound",
  entry_id: "me_other",
  title: "Inbound knowledge",
  source_deleted: false,
  from_project_id: otherProjectId,
  activated_at: now,
};

const snapshot: MemoryPointerSnapshot = {
  link: {
    id: pointer.link_id,
    entry_id: pointer.entry_id,
    from_project_id: otherProjectId,
    to_project_id: projectId,
    state: "active",
    activated_at: now,
  },
  entry: {
    id: pointer.entry_id,
    title: pointer.title,
    body: "Frozen snapshot body",
    body_hash: "hash-123",
    source_deleted: false,
    source_missing: false,
  },
};

function mockReads() {
  vi.spyOn(api, "getProjectMemory").mockResolvedValue({
    project_id: projectId,
    space: { id: "ms_test", slug: "alpha", name: "Alpha", created_at: now },
    entry_count: 1,
    link_count: 0,
    links: [pendingLink],
  });
  vi.spyOn(api, "getProjectMemoryEntries").mockResolvedValue({
    entries: [entry],
    next_cursor: null,
    has_more: false,
  });
  vi.spyOn(api, "getProjectMemoryLinks").mockResolvedValue({
    project_id: projectId,
    links: [pendingLink],
  });
  vi.spyOn(api, "getProjectMemoryPointers").mockResolvedValue({
    project_id: projectId,
    pointers: [pointer],
  });
  vi.spyOn(api, "readProjectMemoryPointer").mockResolvedValue(snapshot);
}

function mount(
  props: Partial<React.ComponentProps<typeof MemoryPanel>> = {},
  client?: QueryClient,
) {
  const queryClient =
    client ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity, refetchOnWindowFocus: false, gcTime: 0 },
      },
    });
  clients.push(queryClient);
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <MemoryPanel
          projectId={projectId}
          projectRole="owner"
          currentUserId={ownerId}
          projects={projects}
          members={members}
          agentNameMap={new Map()}
          onClose={vi.fn()}
          {...props}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.setItem("boardroom.locale", "zh");
  mockReads();
});

afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("memory panel UI contracts", () => {
  it("creates an entry, approves a link, and reads a frozen pointer snapshot", async () => {
    const create = vi.spyOn(api, "createProjectMemoryEntry").mockResolvedValue({
      entry: { ...entry, id: "me_new", title: "New memory", body: "Body text" },
      seq: 1,
      event_id: "e_create",
      event_pending: false,
    });
    const approve = vi.spyOn(api, "approveProjectMemoryLink").mockResolvedValue({
      link: { ...pendingLink, state: "active", source_approved_at: now },
      seq: 2,
      event_id: "e_approve",
      event_pending: false,
    });
    mount();

    expect(await screen.findByText("Release checklist")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "New memory" } });
    fireEvent.change(screen.getByLabelText("正文"), { target: { value: "Body text" } });
    fireEvent.click(screen.getByRole("button", { name: /创建条目/ }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        projectId,
        expect.objectContaining({
          title: "New memory",
          body: "Body text",
          message_id: expect.any(String),
        }),
      ),
    );

    fireEvent.click(screen.getByRole("tab", { name: /跨项目链接/ }));
    fireEvent.click(await screen.findByRole("button", { name: /源项目确认/ }));
    await waitFor(() =>
      expect(approve).toHaveBeenCalledWith(projectId, pendingLink.id, expect.any(String)),
    );

    fireEvent.click(screen.getByRole("tab", { name: /入向指针/ }));
    fireEvent.click(await screen.findByRole("button", { name: /读取快照/ }));
    expect(await screen.findByText("Frozen snapshot body")).toBeTruthy();
    expect(api.readProjectMemoryPointer).toHaveBeenCalledWith(projectId, pointer.link_id);
  });

  it("hides link approval actions from ordinary project members", async () => {
    mount({ projectRole: "member", currentUserId: "usr_member" });

    fireEvent.click(screen.getByRole("tab", { name: /跨项目链接/ }));
    expect(await screen.findByText(/仅项目 owner\/admin/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /源项目确认/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /拒绝/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /撤销/ })).toBeNull();
  });

  it("surfaces secret-scanning errors and supports delete-with-revoke", async () => {
    vi.spyOn(api, "createProjectMemoryEntry").mockRejectedValue(
      new ApiError({
        status: 422,
        code: "SECRET_DETECTED",
        message: "内容疑似包含凭据，已拒绝写入；请移除后重试。",
      }),
    );
    const remove = vi.spyOn(api, "deleteProjectMemoryEntry").mockResolvedValue({
      entry_id: entry.id,
      version: 2,
      revoked_links: 1,
    });
    mount();

    expect(await screen.findByText("Release checklist")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "Leak" } });
    fireEvent.change(screen.getByLabelText("正文"), {
      target: { value: "ghp_123456789012345678901234567890123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: /创建条目/ }));
    expect(await screen.findByText(/内容疑似包含凭据/)).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: /删除/ })[0]);
    const confirm = await screen.findByRole("button", { name: /删除并撤销链接/ });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith(projectId, entry.id, 1, {
        revokeLinks: true,
        messageId: expect.any(String),
      }),
    );
    expect(await screen.findByText(/撤销 1 条/)).toBeTruthy();
  });
});
