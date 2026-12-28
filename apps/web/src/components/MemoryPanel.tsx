import React, { useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  BookOpen,
  Check,
  Eye,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Share2,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { api, ApiError } from "../api";
import type {
  MemoryEntry,
  MemoryLinkState,
  ProjectMember,
  ProjectRole,
  ProjectSummary,
} from "../types";
import { useI18n } from "../i18n";
import { formatDateTime, formatShortId } from "./statusMeta";

type MemoryPanelProps = {
  projectId: string;
  projectRole: ProjectRole;
  currentUserId: string;
  projects: ProjectSummary[];
  members: ProjectMember[];
  agentNameMap: ReadonlyMap<string, string>;
  onClose: () => void;
  windowed?: boolean;
};

type MemoryTab = "entries" | "links" | "pointers";
type Banner = { type: "success" | "error" | "warning"; text: string };
type LinkActionKind = "reject" | "revoke";

function describeError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return `${error.message} (${error.code})`;
  if (error instanceof Error) return error.message;
  return fallback;
}

function isEventPending(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const value = result as { event_pending?: boolean; event?: { event_pending?: boolean } };
  return value.event_pending === true || value.event?.event_pending === true;
}

function linkStateKey(state: MemoryLinkState): string {
  return `memory.linkState_${state}`;
}

export function MemoryPanel({
  projectId,
  projectRole,
  currentUserId,
  projects,
  members,
  agentNameMap,
  onClose,
  windowed = false,
}: MemoryPanelProps): React.ReactElement {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<MemoryTab>("entries");
  const [banner, setBanner] = useState<Banner | null>(null);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [sourceCardId, setSourceCardId] = useState("");
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const [linkEntryId, setLinkEntryId] = useState("");
  const [linkAction, setLinkAction] = useState<{ linkId: string; kind: LinkActionKind } | null>(null);
  const [linkReason, setLinkReason] = useState("");
  const [selectedPointerId, setSelectedPointerId] = useState<string | null>(null);

  const memberNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      map.set(member.id, member.display_name || member.email);
    }
    return map;
  }, [members]);

  const projectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      map.set(project.id, project.name);
    }
    return map;
  }, [projects]);

  const canManageLinks = projectRole === "owner" || projectRole === "admin";

  const overviewQuery = useQuery({
    queryKey: ["memory", projectId, "overview"],
    queryFn: () => api.getProjectMemory(projectId),
  });

  const entriesQuery = useInfiniteQuery({
    queryKey: ["memory", projectId, "entries"],
    queryFn: ({ pageParam }) =>
      api.getProjectMemoryEntries(projectId, { limit: 100, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor ? lastPage.next_cursor : undefined,
  });

  const linksQuery = useQuery({
    queryKey: ["memory", projectId, "links"],
    queryFn: () => api.getProjectMemoryLinks(projectId),
  });

  const pointersQuery = useQuery({
    queryKey: ["memory", projectId, "pointers"],
    queryFn: () => api.getProjectMemoryPointers(projectId),
  });

  const pointerDetailQuery = useQuery({
    queryKey: ["memory", projectId, "pointer", selectedPointerId],
    queryFn: () => api.readProjectMemoryPointer(projectId, selectedPointerId!),
    enabled: Boolean(selectedPointerId),
  });

  const refreshMemory = () => {
    void queryClient.invalidateQueries({ queryKey: ["memory", projectId] });
  };

  const doneBanner = (result: unknown, successText: string): Banner =>
    isEventPending(result)
      ? { type: "warning", text: t("common.eventPending") }
      : { type: "success", text: successText };

  const createEntryMutation = useMutation({
    mutationFn: (input: {
      title: string;
      body: string;
      tags?: string[];
      source_card_id?: string | null;
    }) =>
      api.createProjectMemoryEntry(projectId, {
        ...input,
        message_id: crypto.randomUUID(),
      }),
    onSuccess: (result) => {
      setTitle("");
      setBody("");
      setTagsText("");
      setSourceCardId("");
      setBanner(doneBanner(result, t("memory.created")));
      refreshMemory();
    },
    onError: (error) => {
      setBanner({ type: "error", text: describeError(error, t("memory.actionFailed")) });
    },
  });

  const deleteEntryMutation = useMutation({
    mutationFn: (input: { entryId: string; version: number; revokeLinks: boolean }) =>
      api.deleteProjectMemoryEntry(projectId, input.entryId, input.version, {
        revokeLinks: input.revokeLinks,
        messageId: crypto.randomUUID(),
      }),
    onSuccess: (result, variables) => {
      setPendingDeleteId(null);
      const revoked = result.revoked_links ?? 0;
      const text =
        variables.revokeLinks && revoked > 0
          ? t("memory.deletedAndRevoked", { count: revoked })
          : t("memory.deleted");
      setBanner(doneBanner(result, text));
      refreshMemory();
    },
    onError: (error) => {
      setBanner({ type: "error", text: describeError(error, t("memory.actionFailed")) });
    },
  });

  const shareableMutation = useMutation({
    mutationFn: (input: { entryId: string; shareable: boolean }) =>
      api.setProjectMemoryEntryShareable(
        projectId,
        input.entryId,
        input.shareable,
        crypto.randomUUID(),
      ),
    onSuccess: (result, variables) => {
      const text = variables.shareable
        ? t("memory.shareableOnDone")
        : t("memory.shareableOffDone", { count: result.revoked_links ?? 0 });
      setBanner(doneBanner(result, text));
      refreshMemory();
    },
    onError: (error) => {
      setBanner({ type: "error", text: describeError(error, t("memory.actionFailed")) });
    },
  });

  const requestLinkMutation = useMutation({
    mutationFn: (entryId: string) =>
      api.requestProjectMemoryLink(projectId, entryId, crypto.randomUUID()),
    onSuccess: (result) => {
      setLinkEntryId("");
      setBanner(doneBanner(result, t("memory.linkRequested")));
      refreshMemory();
    },
    onError: (error) => {
      setBanner({ type: "error", text: describeError(error, t("memory.actionFailed")) });
    },
  });

  const approveLinkMutation = useMutation({
    mutationFn: (linkId: string) =>
      api.approveProjectMemoryLink(projectId, linkId, crypto.randomUUID()),
    onSuccess: (result) => {
      setBanner(doneBanner(result, t("memory.linkApproved")));
      refreshMemory();
    },
    onError: (error) => {
      setBanner({ type: "error", text: describeError(error, t("memory.actionFailed")) });
    },
  });

  const linkActionMutation = useMutation({
    mutationFn: (input: { linkId: string; kind: LinkActionKind; reason?: string }) =>
      input.kind === "reject"
        ? api.rejectProjectMemoryLink(projectId, input.linkId, input.reason, crypto.randomUUID())
        : api.revokeProjectMemoryLink(projectId, input.linkId, input.reason, crypto.randomUUID()),
    onSuccess: (result, variables) => {
      setLinkAction(null);
      setLinkReason("");
      setBanner(
        doneBanner(
          result,
          t(variables.kind === "reject" ? "memory.linkRejectedDone" : "memory.linkRevokedDone"),
        ),
      );
      refreshMemory();
    },
    onError: (error) => {
      setBanner({ type: "error", text: describeError(error, t("memory.actionFailed")) });
    },
  });

  const submitCreateEntry = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    const trimmedBody = body.trim();
    if (!trimmedTitle) {
      setBanner({ type: "error", text: t("memory.titleRequired") });
      return;
    }
    if (!trimmedBody) {
      setBanner({ type: "error", text: t("memory.bodyRequired") });
      return;
    }
    const tags = tagsText
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean);
    createEntryMutation.mutate({
      title: trimmedTitle,
      body: trimmedBody,
      ...(tags.length > 0 ? { tags } : {}),
      ...(sourceCardId.trim() ? { source_card_id: sourceCardId.trim() } : {}),
    });
  };

  const submitRequestLink = (event: React.FormEvent) => {
    event.preventDefault();
    const entryId = linkEntryId.trim();
    if (!entryId) {
      setBanner({ type: "error", text: t("memory.linkEntryRequired") });
      return;
    }
    requestLinkMutation.mutate(entryId);
  };

  const actorLabel = (type: MemoryEntry["created_by"]["type"], id: string): string => {
    if (type === "system") return t("memory.createdBySystem");
    if (type === "agent") {
      return t("memory.createdByAgent", {
        id: agentNameMap.get(id) ?? formatShortId(id),
      });
    }
    return t("memory.createdByUser", {
      id: memberNameMap.get(id) ?? formatShortId(id),
    });
  };

  const userLabel = (id: string | null): string => {
    if (!id) return "—";
    return memberNameMap.get(id) ?? formatShortId(id);
  };

  const projectLabel = (id: string | null): string => {
    if (!id) return t("memory.deletedProject");
    return projectNameMap.get(id) ?? formatShortId(id);
  };

  const entries = entriesQuery.data?.pages.flatMap((page) => page.entries) ?? [];
  const links = linksQuery.data?.links ?? [];
  const pointers = pointersQuery.data?.pointers ?? [];
  const overview = overviewQuery.data;
  const entryCount = overview?.entry_count ?? entries.length;

  const renderEntriesSection = () => {
    const canManageEntry = (entry: MemoryEntry): boolean =>
      (entry.created_by.type === "user" && entry.created_by.id === currentUserId) ||
      canManageLinks;

    return (
      <div className="memory-section">
        <form className="memory-form-card" onSubmit={submitCreateEntry}>
          <div className="section-subtitle">
            <Plus size={13} aria-hidden="true" />
            <span>{t("memory.createTitle")}</span>
          </div>
          <div className="form-row-2col">
            <div className="form-field">
              <label htmlFor="memory-entry-title">{t("memory.titleLabel")}</label>
              <input
                id="memory-entry-title"
                className="input"
                value={title}
                maxLength={200}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={t("memory.titlePlaceholder")}
              />
            </div>
            <div className="form-field">
              <label htmlFor="memory-entry-tags">{t("memory.tagsLabel")}</label>
              <input
                id="memory-entry-tags"
                className="input"
                value={tagsText}
                onChange={(event) => setTagsText(event.target.value)}
                placeholder={t("memory.tagsPlaceholder")}
              />
              <span className="field-hint">{t("memory.tagsHint")}</span>
            </div>
          </div>
          <div className="form-field">
            <label htmlFor="memory-entry-body">{t("memory.bodyLabel")}</label>
            <textarea
              id="memory-entry-body"
              className="textarea"
              rows={4}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder={t("memory.bodyPlaceholder")}
            />
          </div>
          <div className="form-field">
            <label htmlFor="memory-entry-card">{t("memory.sourceCardLabel")}</label>
            <input
              id="memory-entry-card"
              className="input input-mono"
              value={sourceCardId}
              onChange={(event) => setSourceCardId(event.target.value)}
              placeholder={t("memory.sourceCardPlaceholder")}
            />
          </div>
          <div className="form-actions">
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={createEntryMutation.isPending}
            >
              <Plus size={12} aria-hidden="true" />
              <span>
                {createEntryMutation.isPending ? t("memory.creating") : t("memory.create")}
              </span>
            </button>
          </div>
        </form>

        <div className="memory-toolbar">
          <h3 className="section-title">
            {t("memory.entriesTitle")} ({entryCount})
          </h3>
        </div>

        {entriesQuery.isLoading ? (
          <div className="loading-state">{t("common.loading")}</div>
        ) : entriesQuery.isError ? (
          <div className="alert alert-error" role="alert">
            <span>
              {describeError(entriesQuery.error, t("memory.loadFailed"))}
            </span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void entriesQuery.refetch()}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>{t("common.retry")}</span>
            </button>
          </div>
        ) : entries.length === 0 ? (
          <div className="empty-inline">{t("memory.noEntries")}</div>
        ) : (
          <div className="memory-list">
            {entries.map((entry) => {
              const manageable = canManageEntry(entry);
              const deletingThis =
                deleteEntryMutation.isPending &&
                deleteEntryMutation.variables?.entryId === entry.id;
              return (
                <article key={entry.id} className="memory-item">
                  <div className="memory-item-head">
                    <h4 className="memory-item-title">{entry.title}</h4>
                    <div className="memory-item-meta">
                      <span
                        className={`badge ${
                          entry.shareable
                            ? "memory-badge-shareable"
                            : "memory-badge-private"
                        }`}
                      >
                        {entry.shareable ? (
                          <Share2 size={11} aria-hidden="true" />
                        ) : (
                          <Lock size={11} aria-hidden="true" />
                        )}
                        {entry.shareable
                          ? t("memory.shareableBadge")
                          : t("memory.privateBadge")}
                      </span>
                      <span>
                        {t("memory.entryMeta", {
                          version: entry.version,
                          time: formatDateTime(entry.updated_at),
                        })}
                      </span>
                    </div>
                  </div>

                  <div className="memory-item-meta">
                    <span>{actorLabel(entry.created_by.type, entry.created_by.id)}</span>
                    <span>
                      {t("memory.entryId")}: <code>{entry.id}</code>
                    </span>
                    {entry.source_card_id && (
                      <span>
                        {t("memory.sourceCardLabel")}: <code>{entry.source_card_id}</code>
                      </span>
                    )}
                  </div>

                  <pre className="memory-body">{entry.body}</pre>

                  {entry.tags.length > 0 && (
                    <div className="memory-tags">
                      {entry.tags.map((tag) => (
                        <span key={tag} className="memory-tag">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}

                  {manageable && (
                    <div className="memory-item-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={
                          shareableMutation.isPending &&
                          shareableMutation.variables?.entryId === entry.id
                        }
                        onClick={() =>
                          shareableMutation.mutate({
                            entryId: entry.id,
                            shareable: !entry.shareable,
                          })
                        }
                      >
                        {entry.shareable ? (
                          <Lock size={12} aria-hidden="true" />
                        ) : (
                          <Share2 size={12} aria-hidden="true" />
                        )}
                        <span>
                          {entry.shareable
                            ? t("memory.shareableToggleOff")
                            : t("memory.shareableToggleOn")}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={deletingThis}
                        onClick={() =>
                          setPendingDeleteId((current) =>
                            current === entry.id ? null : entry.id,
                          )
                        }
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t("memory.deleteAction")}</span>
                      </button>
                    </div>
                  )}

                  {pendingDeleteId === entry.id && (
                    <div className="memory-confirm-box" role="group" aria-label={t("memory.deleteConfirmTitle")}>
                      <strong>{t("memory.deleteConfirmTitle")}</strong>
                      <span className="field-hint">{t("memory.deleteConfirmHint")}</span>
                      <div className="memory-item-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={deletingThis}
                          onClick={() => setPendingDeleteId(null)}
                        >
                          {t("memory.deleteCancel")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={deletingThis}
                          onClick={() =>
                            deleteEntryMutation.mutate({
                              entryId: entry.id,
                              version: entry.version,
                              revokeLinks: false,
                            })
                          }
                        >
                          {deletingThis ? t("memory.deleting") : t("memory.deletePreserve")}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={deletingThis}
                          onClick={() =>
                            deleteEntryMutation.mutate({
                              entryId: entry.id,
                              version: entry.version,
                              revokeLinks: true,
                            })
                          }
                        >
                          <Ban size={12} aria-hidden="true" />
                          <span>{t("memory.deleteAndRevoke")}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {entriesQuery.hasNextPage && (
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={entriesQuery.isFetchingNextPage}
              onClick={() => void entriesQuery.fetchNextPage()}
            >
              {entriesQuery.isFetchingNextPage
                ? t("memory.loadingMore")
                : t("memory.loadMore")}
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderLinksSection = () => (
    <div className="memory-section">
      <form className="memory-form-card" onSubmit={submitRequestLink}>
        <div className="section-subtitle">
          <Link2 size={13} aria-hidden="true" />
          <span>{t("memory.requestLinkTitle")}</span>
        </div>
        <div className="form-field">
          <label htmlFor="memory-link-entry">{t("memory.linkEntryLabel")}</label>
          <input
            id="memory-link-entry"
            className="input input-mono"
            value={linkEntryId}
            onChange={(event) => setLinkEntryId(event.target.value)}
            placeholder={t("memory.linkEntryPlaceholder")}
          />
          <span className="field-hint">{t("memory.linkEntryHint")}</span>
        </div>
        <div className="form-actions">
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={requestLinkMutation.isPending}
          >
            <Link2 size={12} aria-hidden="true" />
            <span>
              {requestLinkMutation.isPending
                ? t("memory.requestingLink")
                : t("memory.requestLink")}
            </span>
          </button>
        </div>
      </form>

      <div className="memory-toolbar">
        <h3 className="section-title">
          {t("memory.linksTitle")} ({links.length})
        </h3>
        {!canManageLinks && <span className="field-hint">{t("memory.linksOwnerOnly")}</span>}
      </div>

      {linksQuery.isLoading ? (
        <div className="loading-state">{t("common.loading")}</div>
      ) : linksQuery.isError ? (
        <div className="alert alert-error" role="alert">
          <span>{describeError(linksQuery.error, t("memory.loadFailed"))}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void linksQuery.refetch()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t("common.retry")}</span>
          </button>
        </div>
      ) : links.length === 0 ? (
        <div className="empty-inline">{t("memory.noLinks")}</div>
      ) : (
        <div className="memory-list">
          {links.map((link) => {
            const isOutbound = link.from_project_id === projectId;
            const canApproveSource =
              canManageLinks && link.state === "pending_source" && link.from_project_id === projectId;
            const canApproveTarget =
              canManageLinks && link.state === "pending_target" && link.to_project_id === projectId;
            const canReject =
              canManageLinks && (link.state === "pending_source" || link.state === "pending_target");
            const canRevoke =
              canManageLinks && (link.state === "pending_target" || link.state === "active");
            const actionOpen = linkAction?.linkId === link.id;
            const actionPending =
              linkActionMutation.isPending && linkActionMutation.variables?.linkId === link.id;
            return (
              <article key={link.id} className="memory-item">
                <div className="memory-item-head">
                  <div className="memory-item-meta">
                    <span
                      className={`badge memory-state-badge memory-state-${link.state}`}
                    >
                      {t(linkStateKey(link.state) as Parameters<typeof t>[0])}
                    </span>
                    <span className="badge badge-neutral">
                      {isOutbound ? (
                        <ArrowUpRight size={11} aria-hidden="true" />
                      ) : (
                        <ArrowDownLeft size={11} aria-hidden="true" />
                      )}
                      {isOutbound
                        ? t("memory.directionOutbound")
                        : t("memory.directionInbound")}
                    </span>
                  </div>
                  <code className="memory-code">{link.id}</code>
                </div>

                <div className="meta-grid memory-link-meta">
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.linkEntry")}</span>
                    <span className="meta-value">
                      <code>{link.entry_id ?? "—"}</code>
                    </span>
                  </div>
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.linkFrom")}</span>
                    <span className="meta-value">{projectLabel(link.from_project_id)}</span>
                  </div>
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.linkTo")}</span>
                    <span className="meta-value">{projectLabel(link.to_project_id)}</span>
                  </div>
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.linkRequestedBy")}</span>
                    <span className="meta-value">
                      {actorLabel(link.requested_by_type, link.requested_by_id)}
                    </span>
                  </div>
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.linkRequestedAt")}</span>
                    <span className="meta-value">{formatDateTime(link.requested_at)}</span>
                  </div>
                  {link.source_approved_at && (
                    <div className="meta-item">
                      <span className="meta-label">{t("memory.linkSourceApproved")}</span>
                      <span className="meta-value">
                        {userLabel(link.source_approved_by)} ·{" "}
                        {formatDateTime(link.source_approved_at)}
                      </span>
                    </div>
                  )}
                  {link.target_approved_at && (
                    <div className="meta-item">
                      <span className="meta-label">{t("memory.linkTargetApproved")}</span>
                      <span className="meta-value">
                        {userLabel(link.target_approved_by)} ·{" "}
                        {formatDateTime(link.target_approved_at)}
                      </span>
                    </div>
                  )}
                  {link.rejected_at && (
                    <>
                      <div className="meta-item">
                        <span className="meta-label">{t("memory.linkRejectedBy")}</span>
                        <span className="meta-value">
                          {userLabel(link.rejected_by)} · {formatDateTime(link.rejected_at)}
                        </span>
                      </div>
                      {link.rejected_reason && (
                        <div className="meta-item">
                          <span className="meta-label">{t("memory.linkRejectedReason")}</span>
                          <span className="meta-value">{link.rejected_reason}</span>
                        </div>
                      )}
                    </>
                  )}
                  {link.revoked_at && (
                    <div className="meta-item">
                      <span className="meta-label">{t("memory.linkRevokedBy")}</span>
                      <span className="meta-value">
                        {userLabel(link.revoked_by)} · {formatDateTime(link.revoked_at)}
                      </span>
                    </div>
                  )}
                </div>

                {(canApproveSource || canApproveTarget || canReject || canRevoke) && (
                  <div className="memory-item-actions">
                    {canApproveSource && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={approveLinkMutation.isPending}
                        onClick={() => approveLinkMutation.mutate(link.id)}
                      >
                        <Check size={12} aria-hidden="true" />
                        <span>{t("memory.approveSource")}</span>
                      </button>
                    )}
                    {canApproveTarget && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={approveLinkMutation.isPending}
                        onClick={() => approveLinkMutation.mutate(link.id)}
                      >
                        <Check size={12} aria-hidden="true" />
                        <span>{t("memory.approveTarget")}</span>
                      </button>
                    )}
                    {canReject && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setLinkAction({ linkId: link.id, kind: "reject" });
                          setLinkReason("");
                        }}
                      >
                        <XCircle size={12} aria-hidden="true" />
                        <span>{t("memory.rejectLink")}</span>
                      </button>
                    )}
                    {canRevoke && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() => {
                          setLinkAction({ linkId: link.id, kind: "revoke" });
                          setLinkReason("");
                        }}
                      >
                        <Ban size={12} aria-hidden="true" />
                        <span>{t("memory.revokeLink")}</span>
                      </button>
                    )}
                  </div>
                )}

                {actionOpen && linkAction && (
                  <div className="memory-confirm-box">
                    <div className="form-field">
                      <label htmlFor={`memory-link-reason-${link.id}`}>
                        {linkAction.kind === "reject"
                          ? t("memory.rejectReasonLabel")
                          : t("memory.revokeReasonLabel")}
                      </label>
                      <input
                        id={`memory-link-reason-${link.id}`}
                        className="input"
                        value={linkReason}
                        maxLength={500}
                        onChange={(event) => setLinkReason(event.target.value)}
                        placeholder={
                          linkAction.kind === "reject"
                            ? t("memory.rejectReasonPlaceholder")
                            : t("memory.revokeReasonPlaceholder")
                        }
                      />
                    </div>
                    <div className="form-actions">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={actionPending}
                        onClick={() => {
                          setLinkAction(null);
                          setLinkReason("");
                        }}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className={linkAction.kind === "reject" ? "btn btn-secondary btn-sm" : "btn btn-danger btn-sm"}
                        disabled={actionPending}
                        onClick={() =>
                          linkActionMutation.mutate({
                            linkId: link.id,
                            kind: linkAction.kind,
                            reason: linkReason.trim() || undefined,
                          })
                        }
                      >
                        {linkAction.kind === "reject"
                          ? t("memory.confirmReject")
                          : t("memory.confirmRevoke")}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );

  const renderPointersSection = () => (
    <div className="memory-section">
      <div className="memory-toolbar">
        <h3 className="section-title">
          {t("memory.pointersTitle")} ({pointers.length})
        </h3>
      </div>

      {pointersQuery.isLoading ? (
        <div className="loading-state">{t("common.loading")}</div>
      ) : pointersQuery.isError ? (
        <div className="alert alert-error" role="alert">
          <span>{describeError(pointersQuery.error, t("memory.loadFailed"))}</span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void pointersQuery.refetch()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t("common.retry")}</span>
          </button>
        </div>
      ) : pointers.length === 0 ? (
        <div className="empty-inline">{t("memory.noPointers")}</div>
      ) : (
        <div className="memory-list">
          {pointers.map((pointer) => {
            const selected = selectedPointerId === pointer.link_id;
            return (
              <article key={pointer.link_id} className="memory-item">
                <div className="memory-item-head">
                  <h4 className="memory-item-title">{pointer.title}</h4>
                  <div className="memory-item-meta">
                    {pointer.source_deleted && (
                      <span className="badge memory-state-badge memory-state-revoked">
                        {t("memory.sourceDeleted")}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setSelectedPointerId((current) =>
                          current === pointer.link_id ? null : pointer.link_id,
                        )
                      }
                    >
                      <Eye size={12} aria-hidden="true" />
                      <span>
                        {selected ? t("memory.hideSnapshot") : t("memory.readSnapshot")}
                      </span>
                    </button>
                  </div>
                </div>

                <div className="meta-grid memory-link-meta">
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.linkEntry")}</span>
                    <span className="meta-value">
                      <code>{pointer.entry_id || "—"}</code>
                    </span>
                  </div>
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.pointerFrom")}</span>
                    <span className="meta-value">{projectLabel(pointer.from_project_id)}</span>
                  </div>
                  <div className="meta-item">
                    <span className="meta-label">{t("memory.pointerActivatedAt")}</span>
                    <span className="meta-value">
                      {formatDateTime(pointer.activated_at)}
                    </span>
                  </div>
                </div>

                {selected && (
                  <div className="memory-snapshot-card">
                    <div className="section-subtitle">{t("memory.snapshotTitle")}</div>
                    {pointerDetailQuery.isLoading ? (
                      <div className="loading-state">{t("memory.readingSnapshot")}</div>
                    ) : pointerDetailQuery.isError ? (
                      <div className="alert alert-error" role="alert">
                        <span>
                          {describeError(
                            pointerDetailQuery.error,
                            t("memory.snapshotReadFailed"),
                          )}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void pointerDetailQuery.refetch()}
                        >
                          <RefreshCw size={12} aria-hidden="true" />
                          <span>{t("common.retry")}</span>
                        </button>
                      </div>
                    ) : pointerDetailQuery.data ? (
                      <>
                        <div className="memory-item-head">
                          <h4 className="memory-item-title">
                            {pointerDetailQuery.data.entry.title}
                          </h4>
                          <div className="memory-item-meta">
                            {pointerDetailQuery.data.entry.source_missing && (
                              <span className="badge memory-state-badge memory-state-rejected">
                                {t("memory.sourceMissing")}
                              </span>
                            )}
                            {pointerDetailQuery.data.entry.source_deleted &&
                              !pointerDetailQuery.data.entry.source_missing && (
                                <span className="badge memory-state-badge memory-state-revoked">
                                  {t("memory.sourceDeleted")}
                                </span>
                              )}
                          </div>
                        </div>
                        <div className="memory-item-meta">
                          <span>
                            {t("memory.snapshotHash")}:{" "}
                            <code>{pointerDetailQuery.data.entry.body_hash}</code>
                          </span>
                        </div>
                        <pre className="memory-body">
                          {pointerDetailQuery.data.entry.body}
                        </pre>
                      </>
                    ) : null}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );

  return (
    <section
      className={`editor-card-fullview memory-fullview${windowed ? " is-windowed" : ""}`}
      aria-label={t("memory.title")}
    >
      <header className="drawer-header">
        <div className="drawer-header-meta">
          <span className="dock-panel-heading">
            <BookOpen size={14} aria-hidden="true" />
            <span>{t("memory.title")}</span>
          </span>
          <div className="admin-subtabs" role="tablist" aria-label={t("memory.title")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "entries"}
              className={`admin-subtab ${activeTab === "entries" ? "is-active" : ""}`}
              onClick={() => setActiveTab("entries")}
            >
              <BookOpen size={12} aria-hidden="true" />
              <span>
                {t("memory.tabsEntries")} ({entryCount})
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "links"}
              className={`admin-subtab ${activeTab === "links" ? "is-active" : ""}`}
              onClick={() => setActiveTab("links")}
            >
              <Link2 size={12} aria-hidden="true" />
              <span>
                {t("memory.tabsLinks")} ({links.length})
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "pointers"}
              className={`admin-subtab ${activeTab === "pointers" ? "is-active" : ""}`}
              onClick={() => setActiveTab("pointers")}
            >
              <ArrowDownLeft size={12} aria-hidden="true" />
              <span>
                {t("memory.tabsPointers")} ({pointers.length})
              </span>
            </button>
          </div>
        </div>

        <div className="drawer-header-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={refreshMemory}
            aria-label={t("memory.refresh")}
            title={t("memory.refresh")}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="drawer-body">
        {banner && (
          <div className={`alert alert-${banner.type}`} role="alert">
            <span>{banner.text}</span>
            <button
              type="button"
              className="btn-inline-close"
              onClick={() => setBanner(null)}
              aria-label={t("common.close")}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        )}

        {overviewQuery.isError && (
          <div className="alert alert-error" role="alert">
            <span>{describeError(overviewQuery.error, t("memory.loadFailed"))}</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void overviewQuery.refetch()}
            >
              <RefreshCw size={12} aria-hidden="true" />
              <span>{t("common.retry")}</span>
            </button>
          </div>
        )}

        <div className="memory-summary-grid">
          <div className="memory-summary-card memory-summary-space">
            <span className="meta-label">{t("memory.spaceLabel")}</span>
            {overviewQuery.isLoading ? (
              <span className="field-hint">{t("common.loading")}</span>
            ) : overview?.space ? (
              <>
                <strong>{overview.space.name}</strong>
                <span className="field-hint">
                  {t("memory.spaceSlug", { slug: overview.space.slug })}
                </span>
                <span className="field-hint">
                  {t("memory.spaceCreated", {
                    time: formatDateTime(overview.space.created_at),
                  })}
                </span>
              </>
            ) : (
              <span className="field-hint">{t("memory.spaceEmpty")}</span>
            )}
          </div>
          <div className="memory-summary-card">
            <span className="meta-label">{t("memory.summaryEntries")}</span>
            <strong>{entryCount}</strong>
          </div>
          <div className="memory-summary-card">
            <span className="meta-label">{t("memory.summaryLinks")}</span>
            <strong>{links.length}</strong>
          </div>
          <div className="memory-summary-card">
            <span className="meta-label">{t("memory.summaryPointers")}</span>
            <strong>{pointers.length}</strong>
          </div>
        </div>

        {activeTab === "entries" && renderEntriesSection()}
        {activeTab === "links" && renderLinksSection()}
        {activeTab === "pointers" && renderPointersSection()}
      </div>
    </section>
  );
}
