import type {
  AdminStatsResponse,
  AppPasswordDto,
  AppPasswordScope,
  AppSettings,
  AuditLogDto,
  AuthStatusResponse,
  CleanupResult,
  CreateAppPasswordResponse,
  FolderTreeItem,
  InternalShareDto,
  ListNodesResponse,
  NodeDto,
  PublicLinkDto,
  PublicLinkInfoResponse,
  SharePermission,
  UserPublic,
  UserRole,
  WebhookDto,
} from "../shared/types.js";

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(url, {
    ...init,
    credentials: "include",
    headers,
  });

  if (!res.ok) {
    let msg = `Yêu cầu thất bại (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch {
      // ignore non-JSON body
    }
    throw new ApiError(msg, res.status);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

// --- Auth & Account ---
export function getAuthStatus(): Promise<AuthStatusResponse> {
  return requestJson("/api/auth/status");
}

export function setupAdmin(username: string, password: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/auth/setup", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function login(username: string, password: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function register(username: string, password: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function logout(): Promise<{ ok: true }> {
  return requestJson("/api/auth/logout", { method: "POST" });
}

export function changePassword(
  currentPassword: string,
  newPassword: string
): Promise<{ ok: true }> {
  return requestJson("/api/auth/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export interface DirectoryUser {
  id: string;
  username: string;
  role: UserRole;
}

export function getUserDirectory(): Promise<{ users: DirectoryUser[] }> {
  return requestJson("/api/users/directory");
}

// --- WebDAV App Passwords ---
export function listWebDavPasswords(): Promise<{ appPasswords: AppPasswordDto[] }> {
  return requestJson("/api/account/webdav-passwords");
}

export function createWebDavPassword(
  label: string,
  scope: AppPasswordScope
): Promise<CreateAppPasswordResponse> {
  return requestJson("/api/account/webdav-passwords", {
    method: "POST",
    body: JSON.stringify({ label, scope }),
  });
}

export function revokeWebDavPassword(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/account/webdav-passwords/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// --- BYO Webhook ---
export function setByoWebhook(webhookUrl: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/account/byo-webhook", {
    method: "PUT",
    body: JSON.stringify({ webhookUrl }),
  });
}

export function clearByoWebhook(): Promise<{ user: UserPublic }> {
  return requestJson("/api/account/byo-webhook", {
    method: "DELETE",
  });
}

export function testByoWebhook(): Promise<{ ok: boolean; status: number }> {
  return requestJson("/api/account/byo-webhook/test", {
    method: "POST",
  });
}

// --- Nodes (Drive) ---
export function listNodes(parentId: string | null): Promise<ListNodesResponse> {
  const params = new URLSearchParams();
  if (parentId) params.set("parentId", parentId);
  const qs = params.toString();
  return requestJson(`/api/nodes${qs ? `?${qs}` : ""}`);
}

export function searchNodes(query: string, mime?: string): Promise<ListNodesResponse> {
  const params = new URLSearchParams({ q: query });
  if (mime) params.set("mime", mime);
  return requestJson(`/api/nodes?${params.toString()}`);
}

export function getFolderTree(): Promise<{ folders: FolderTreeItem[] }> {
  return requestJson("/api/nodes/tree");
}

export function listTrash(): Promise<{ nodes: NodeDto[] }> {
  return requestJson("/api/nodes/trash");
}

export function emptyTrash(): Promise<{
  deletedNodes: number;
  deletedMessages: number;
  failedMessages: number;
}> {
  return requestJson("/api/nodes/trash/empty", { method: "POST" });
}

export function createFolder(parentId: string | null, name: string): Promise<{ node: NodeDto }> {
  return requestJson("/api/nodes/folder", {
    method: "POST",
    body: JSON.stringify({ parentId, name }),
  });
}

export function getNode(id: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`);
}

export function nodeContentUrl(id: string, download = false): string {
  const base = `/api/nodes/${encodeURIComponent(id)}/content`;
  return download ? `${base}?download=1` : base;
}

export function uploadFileWithProgress(
  file: File,
  options: {
    parentId: string | null;
    overwrite?: boolean;
    onProgress?: (percent: number, loaded: number, total: number) => void;
    signal?: AbortSignal;
  }
): Promise<{ node: NodeDto; overwritten: boolean }> {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams();
    params.set("name", file.name);
    if (options.parentId) params.set("parentId", options.parentId);
    if (file.type) params.set("mimeType", file.type);
    if (options.overwrite) params.set("overwrite", "true");

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/nodes/upload?${params.toString()}`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    if (file.type) {
      xhr.setRequestHeader("X-File-Mime", file.type);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
        options.onProgress?.(pct, ev.loaded, ev.total);
      }
    };

    xhr.onload = () => {
      let data: { node?: NodeDto; overwritten?: boolean; error?: string } | null = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.node) {
        options.onProgress?.(100, file.size, file.size);
        resolve({ node: data.node, overwritten: Boolean(data.overwritten) });
      } else {
        reject(new ApiError(data?.error || `Tải lên thất bại (${xhr.status})`, xhr.status));
      }
    };

    xhr.onerror = () => {
      reject(new ApiError("Lỗi kết nối mạng khi tải tệp lên", 0));
    };

    xhr.onabort = () => {
      reject(new ApiError("Đã hủy tải tệp lên", 0));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        xhr.abort();
        return;
      }
      options.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }

    xhr.send(file);
  });
}

export function renameNode(id: string, name: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export function moveNode(
  id: string,
  parentId: string | null,
  options?: { name?: string; overwrite?: boolean }
): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({
      parentId,
      ...(options?.name ? { name: options.name } : {}),
      ...(options?.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
    }),
  });
}

export function copyNode(
  id: string,
  targetParentId: string | null,
  options?: { newName?: string; overwrite?: boolean }
): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}/copy`, {
    method: "POST",
    body: JSON.stringify({
      targetParentId,
      ...(options?.newName ? { newName: options.newName } : {}),
      ...(options?.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
    }),
  });
}

export function restoreNode(id: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}/restore`, {
    method: "POST",
  });
}

export function trashNode(id: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function permanentlyDeleteNode(id: string): Promise<{
  ok: true;
  deletedMessages: number;
  failedMessages: number;
}> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}?permanent=1`, {
    method: "DELETE",
  });
}

// --- Shares ---
export function listSharedWithMe(): Promise<{ shares: InternalShareDto[] }> {
  return requestJson("/api/shares/with-me");
}

export function listMyShares(nodeId?: string): Promise<{
  internalShares: InternalShareDto[];
  publicLinks: PublicLinkDto[];
}> {
  const qs = nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : "";
  return requestJson(`/api/shares/mine${qs}`);
}

export function upsertInternalShare(
  nodeId: string,
  username: string,
  permission: SharePermission
): Promise<{ share: InternalShareDto }> {
  return requestJson("/api/shares/internal", {
    method: "POST",
    body: JSON.stringify({ nodeId, username, permission }),
  });
}

export function revokeInternalShare(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/shares/internal/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function createPublicLink(payload: {
  nodeId: string;
  password?: string;
  expiresAt?: string;
}): Promise<{ link: PublicLinkDto }> {
  return requestJson("/api/shares/public", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function revokePublicLink(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/shares/public/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// --- Public Share Access ---
export function getPublicLinkInfo(
  token: string,
  folderId?: string
): Promise<PublicLinkInfoResponse> {
  const qs = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
  return requestJson(`/api/public/${encodeURIComponent(token)}${qs}`);
}

export function unlockPublicLink(token: string, password: string): Promise<{ unlocked: boolean }> {
  return requestJson(`/api/public/${encodeURIComponent(token)}/unlock`, {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export function publicLinkContentUrl(
  token: string,
  options?: { nodeId?: string; download?: boolean }
): string {
  const params = new URLSearchParams();
  if (options?.nodeId) params.set("nodeId", options.nodeId);
  if (options?.download) params.set("download", "1");
  const qs = params.toString();
  return `/api/public/${encodeURIComponent(token)}/content${qs ? `?${qs}` : ""}`;
}

// --- Admin ---
export function getAdminStats(): Promise<AdminStatsResponse> {
  return requestJson("/api/admin/stats");
}

export function getAdminSettings(): Promise<{ settings: AppSettings }> {
  return requestJson("/api/admin/settings");
}

export function updateAdminSettings(
  patch: Partial<AppSettings>
): Promise<{ settings: AppSettings }> {
  return requestJson("/api/admin/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function listAdminUsers(): Promise<{ users: UserPublic[] }> {
  return requestJson("/api/admin/users");
}

export function createAdminUser(payload: {
  username: string;
  password: string;
  role: UserRole;
  quotaBytes: number;
}): Promise<{ user: UserPublic }> {
  return requestJson("/api/admin/users", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateAdminUser(
  id: string,
  patch: {
    role?: UserRole;
    quotaBytes?: number;
    disabled?: boolean;
    password?: string;
  }
): Promise<{ user: UserPublic }> {
  return requestJson(`/api/admin/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteAdminUser(id: string): Promise<{
  ok: true;
  deletedMessages: number;
  failedMessages: number;
}> {
  return requestJson(`/api/admin/users/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function listWebhooks(): Promise<{ webhooks: WebhookDto[] }> {
  return requestJson("/api/admin/webhooks");
}

export function addWebhook(payload: {
  label: string;
  url: string;
  enabled?: boolean;
}): Promise<{ webhook: WebhookDto }> {
  return requestJson("/api/admin/webhooks", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateWebhook(
  id: string,
  patch: { label?: string; enabled?: boolean }
): Promise<{ webhooks: WebhookDto[] }> {
  return requestJson(`/api/admin/webhooks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function testWebhook(id: string): Promise<{ ok: boolean; status: number }> {
  return requestJson(`/api/admin/webhooks/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}

export function deleteWebhook(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/admin/webhooks/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function listAuditLogs(options?: {
  limit?: number;
  action?: string;
}): Promise<{ logs: AuditLogDto[] }> {
  const params = new URLSearchParams();
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.action) params.set("action", options.action);
  const qs = params.toString();
  return requestJson(`/api/admin/audit${qs ? `?${qs}` : ""}`);
}

export function runManualCleanup(): Promise<CleanupResult> {
  return requestJson("/api/admin/cleanup", { method: "POST" });
}
