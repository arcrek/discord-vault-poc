import crypto from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import type { InternalShareDto } from "../../shared/types.js";
import type { NodeRecord, UserRecord, VaultDb, WebDavLockRecord } from "../db.js";
import { authenticateWebDavBasic, getClientIp } from "../middleware/auth.js";
import { FsError, FsService, VIRTUAL_SHARED_DIR_NAME } from "../services/fs.js";
import {
  NoWebhookConfiguredError,
  QuotaExceededError,
  RangeNotSatisfiableError,
  StorageService,
} from "../services/storage.js";

const DAV_METHODS = [
  "OPTIONS",
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "PROPFIND",
  "PROPPATCH",
  "MKCOL",
  "COPY",
  "MOVE",
  "LOCK",
  "UNLOCK",
] as const;

const ALLOW_HEADER = DAV_METHODS.join(", ");

function escapeXml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function encodeHrefPath(segments: string[], isCollection: boolean): string {
  const encoded = segments.map((s) => encodeURIComponent(s)).join("/");
  if (!encoded) return "/dav/";
  return isCollection ? `/dav/${encoded}/` : `/dav/${encoded}`;
}

function parseDavPathSegments(rawPath: string): string[] | null {
  let stripped = rawPath;
  if (stripped === "/dav" || stripped === "/dav/") {
    return [];
  }
  if (stripped.startsWith("/dav/")) {
    stripped = stripped.slice(5);
  } else {
    return null;
  }
  const rawParts = stripped.split("/").filter((s) => s.length > 0);
  const decoded: string[] = [];
  for (const part of rawParts) {
    let seg: string;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return null;
    }
    decoded.push(seg);
  }
  return decoded;
}

function parseDestinationSegments(destinationHeader: string | undefined): string[] | null {
  if (!destinationHeader) return null;
  const trimmed = destinationHeader.trim();
  let pathname: string;
  if (trimmed.startsWith("/")) {
    pathname = trimmed.split("?")[0]!;
  } else {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }
  return parseDavPathSegments(pathname);
}

function normalizeLockPath(segments: string[]): string {
  return `/${segments.join("/")}`;
}

function parseTimeoutSeconds(header: string | undefined): number {
  if (!header) return 1800;
  const match = /Second-(\d+)/i.exec(header);
  if (!match) return 1800;
  const val = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(val) || val <= 0) return 1800;
  return Math.min(86400, Math.max(60, val));
}

function extractLockTokenHeader(header: string | undefined): string | null {
  if (!header) return null;
  const match = /<([^>]+)>/.exec(header.trim());
  if (match) return match[1]!;
  return header.trim() || null;
}

function extractIfTokens(ifHeader: string | undefined): string[] {
  if (!ifHeader) return [];
  const tokens: string[] = [];
  const regex = /<([^>]+)>/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(ifHeader)) !== null) {
    tokens.push(m[1]!);
  }
  return tokens;
}

interface SharedMountEntry {
  displayName: string;
  share: InternalShareDto;
  node: NodeRecord;
}

type ResolvedTarget =
  | { kind: "root"; canWrite: boolean }
  | { kind: "shared-root"; canWrite: false }
  | {
      kind: "node";
      node: NodeRecord;
      canWrite: boolean;
      isSharedTopLevel: boolean;
      displayName: string;
    }
  | {
      kind: "missing";
      parentNode: NodeRecord | null;
      parentOwnerId: string | null;
      parentCanWrite: boolean;
      leafName: string;
      inSharedRoot: boolean;
    };

function buildSharedMountEntries(db: VaultDb, userId: string): SharedMountEntry[] {
  const shares = db.listSharesWithUser(userId);
  const nameCounts = new Map<string, number>();
  for (const s of shares) {
    nameCounts.set(s.nodeName, (nameCounts.get(s.nodeName) ?? 0) + 1);
  }
  const entries: SharedMountEntry[] = [];
  for (const share of shares) {
    const node = db.getNode(share.nodeId);
    if (!node || node.trashedAt !== null || node.status !== "ready") continue;
    const displayName =
      (nameCounts.get(share.nodeName) ?? 0) > 1
        ? `${share.nodeName} (${share.ownerUsername})`
        : share.nodeName;
    entries.push({ displayName, share, node });
  }
  return entries;
}

function resolveDavTarget(
  db: VaultDb,
  user: UserRecord,
  tokenCanWrite: boolean,
  segments: string[]
): ResolvedTarget {
  if (segments.length === 0) {
    return { kind: "root", canWrite: tokenCanWrite };
  }

  // Virtual _Shared namespace
  if (segments[0] === VIRTUAL_SHARED_DIR_NAME) {
    if (segments.length === 1) {
      return { kind: "shared-root", canWrite: false };
    }
    const mounts = buildSharedMountEntries(db, user.id);
    const matched = mounts.find((m) => m.displayName === segments[1]);
    if (!matched) {
      return {
        kind: "missing",
        parentNode: null,
        parentOwnerId: null,
        parentCanWrite: false,
        leafName: segments[segments.length - 1]!,
        inSharedRoot: true,
      };
    }

    const effectiveCanWrite = tokenCanWrite && matched.share.permission === "write";
    if (segments.length === 2) {
      return {
        kind: "node",
        node: matched.node,
        canWrite: effectiveCanWrite,
        isSharedTopLevel: true,
        displayName: matched.displayName,
      };
    }

    let current: NodeRecord = matched.node;
    for (let i = 2; i < segments.length; i++) {
      const seg = segments[i]!;
      if (current.type !== "folder") {
        return {
          kind: "missing",
          parentNode: null,
          parentOwnerId: null,
          parentCanWrite: false,
          leafName: seg,
          inSharedRoot: false,
        };
      }
      const next = db.findActiveChildByName(current.ownerId, current.id, seg);
      if (!next) {
        if (i === segments.length - 1) {
          return {
            kind: "missing",
            parentNode: current,
            parentOwnerId: current.ownerId,
            parentCanWrite: effectiveCanWrite,
            leafName: seg,
            inSharedRoot: false,
          };
        }
        return {
          kind: "missing",
          parentNode: null,
          parentOwnerId: null,
          parentCanWrite: false,
          leafName: segments[segments.length - 1]!,
          inSharedRoot: false,
        };
      }
      current = next;
    }

    return {
      kind: "node",
      node: current,
      canWrite: effectiveCanWrite,
      isSharedTopLevel: false,
      displayName: current.name,
    };
  }

  // User's personal drive
  let parent: NodeRecord | null = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (parent && parent.type !== "folder") {
      return {
        kind: "missing",
        parentNode: null,
        parentOwnerId: null,
        parentCanWrite: false,
        leafName: seg,
        inSharedRoot: false,
      };
    }
    const next = db.findActiveChildByName(user.id, parent ? parent.id : null, seg);
    if (!next) {
      if (i === segments.length - 1) {
        return {
          kind: "missing",
          parentNode: parent,
          parentOwnerId: user.id,
          parentCanWrite: tokenCanWrite,
          leafName: seg,
          inSharedRoot: false,
        };
      }
      return {
        kind: "missing",
        parentNode: null,
        parentOwnerId: null,
        parentCanWrite: false,
        leafName: segments[segments.length - 1]!,
        inSharedRoot: false,
      };
    }
    parent = next;
  }

  return {
    kind: "node",
    node: parent!,
    canWrite: tokenCanWrite,
    isSharedTopLevel: false,
    displayName: parent!.name,
  };
}

function renderLockDiscoveryXml(lock: WebDavLockRecord | null): string {
  if (!lock) return "<D:lockdiscovery/>";
  const remainingSec = Math.max(1, Math.ceil((lock.expiresAt - Date.now()) / 1000));
  return `<D:lockdiscovery>
        <D:activelock>
          <D:locktype><D:write/></D:locktype>
          <D:lockscope><D:${lock.scope === "shared" ? "shared" : "exclusive"}/></D:lockscope>
          <D:depth>${escapeXml(lock.depth)}</D:depth>
          <D:owner>${escapeXml(lock.ownerInfo ?? "DiscordVault")}</D:owner>
          <D:timeout>Second-${remainingSec}</D:timeout>
          <D:locktoken><D:href>${escapeXml(lock.token)}</D:href></D:locktoken>
        </D:activelock>
      </D:lockdiscovery>`;
}

function renderPropfindResponseXml(entry: {
  href: string;
  displayName: string;
  isCollection: boolean;
  size: number;
  mimeType: string;
  createdAt: string;
  updatedAt: string;
  etag: string;
  lock: WebDavLockRecord | null;
}): string {
  const lastMod = new Date(entry.updatedAt).toUTCString();
  const created = new Date(entry.createdAt).toISOString();
  const resType = entry.isCollection ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>";
  const fileProps = entry.isCollection
    ? ""
    : `<D:getcontentlength>${entry.size}</D:getcontentlength>
        <D:getcontenttype>${escapeXml(entry.mimeType || "application/octet-stream")}</D:getcontenttype>`;

  return `  <D:response>
    <D:href>${escapeXml(entry.href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(entry.displayName)}</D:displayname>
        ${resType}
        ${fileProps}
        <D:creationdate>${escapeXml(created)}</D:creationdate>
        <D:getlastmodified>${escapeXml(lastMod)}</D:getlastmodified>
        <D:getetag>${escapeXml(entry.etag)}</D:getetag>
        <D:supportedlock>
          <D:lockentry>
            <D:lockscope><D:exclusive/></D:lockscope>
            <D:locktype><D:write/></D:locktype>
          </D:lockentry>
        </D:supportedlock>
        ${renderLockDiscoveryXml(entry.lock)}
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

function xmlResponse(xml: string, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(`<?xml version="1.0" encoding="utf-8"?>\n${xml}`, {
    status,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      ...extraHeaders,
    },
  });
}

export function createWebDavRoutes(
  db: VaultDb,
  fsService: FsService,
  storage: StorageService
): Hono {
  const router = new Hono();

  const handleDav = async (c: Context): Promise<Response> => {
    const method = c.req.method.toUpperCase();

    // Unauthenticated OPTIONS preflight still needs auth for WebDAV clients to prompt credentials,
    // except if client checks capabilities after auth; standard RFC 4918 allows requiring auth on /dav/*.
    const auth = authenticateWebDavBasic(c.req.header("authorization"), db);
    if (!auth) {
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Basic realm="DiscordVault WebDAV", charset="UTF-8"',
          DAV: "1, 2",
          Allow: ALLOW_HEADER,
        },
      });
    }

    const { user, scope } = auth;
    const tokenCanWrite = scope === "write";

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 200,
        headers: {
          DAV: "1, 2",
          "MS-Author-Via": "DAV",
          Allow: ALLOW_HEADER,
          "Content-Length": "0",
        },
      });
    }

    const url = new URL(c.req.url);
    const segments = parseDavPathSegments(url.pathname);
    if (segments === null) {
      return new Response("Bad WebDAV path", { status: 400 });
    }

    const lockPath = normalizeLockPath(segments);
    const checkLockConflict = (pathToCheck: string): Response | null => {
      const activeLock = db.getActiveWebDavLock(user.id, pathToCheck);
      if (!activeLock) return null;
      const provided = extractIfTokens(c.req.header("if"));
      if (provided.includes(activeLock.token)) {
        return null;
      }
      return new Response("Locked", { status: 423 });
    };

    const target = resolveDavTarget(db, user, tokenCanWrite, segments);

    try {
      // --- PROPFIND ---
      if (method === "PROPFIND") {
        const depthHeader = (c.req.header("depth") ?? "1").trim().toLowerCase();
        if (depthHeader === "infinity") {
          return xmlResponse(
            `<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>`,
            403
          );
        }
        const depth = depthHeader === "0" ? 0 : 1;

        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }

        const responses: string[] = [];
        const nowIso = new Date().toISOString();

        if (target.kind === "root") {
          responses.push(
            renderPropfindResponseXml({
              href: "/dav/",
              displayName: user.username,
              isCollection: true,
              size: 0,
              mimeType: "httpd/unix-directory",
              createdAt: user.createdAt,
              updatedAt: nowIso,
              etag: `"root-${user.id}"`,
              lock: db.getActiveWebDavLock(user.id, "/"),
            })
          );
          if (depth === 1) {
            // Virtual _Shared folder
            responses.push(
              renderPropfindResponseXml({
                href: encodeHrefPath([VIRTUAL_SHARED_DIR_NAME], true),
                displayName: VIRTUAL_SHARED_DIR_NAME,
                isCollection: true,
                size: 0,
                mimeType: "httpd/unix-directory",
                createdAt: user.createdAt,
                updatedAt: nowIso,
                etag: `"shared-root-${user.id}"`,
                lock: null,
              })
            );
            const children = db.listChildren(user.id, null);
            for (const child of children) {
              const childSegs = [child.name];
              responses.push(
                renderPropfindResponseXml({
                  href: encodeHrefPath(childSegs, child.type === "folder"),
                  displayName: child.name,
                  isCollection: child.type === "folder",
                  size: child.size,
                  mimeType: child.mimeType,
                  createdAt: child.createdAt,
                  updatedAt: child.updatedAt,
                  etag: `"${child.id}-${child.size}-${Date.parse(child.updatedAt) || 0}"`,
                  lock: db.getActiveWebDavLock(user.id, normalizeLockPath(childSegs)),
                })
              );
            }
          }
        } else if (target.kind === "shared-root") {
          responses.push(
            renderPropfindResponseXml({
              href: encodeHrefPath([VIRTUAL_SHARED_DIR_NAME], true),
              displayName: VIRTUAL_SHARED_DIR_NAME,
              isCollection: true,
              size: 0,
              mimeType: "httpd/unix-directory",
              createdAt: user.createdAt,
              updatedAt: nowIso,
              etag: `"shared-root-${user.id}"`,
              lock: null,
            })
          );
          if (depth === 1) {
            const mounts = buildSharedMountEntries(db, user.id);
            for (const m of mounts) {
              const segs = [VIRTUAL_SHARED_DIR_NAME, m.displayName];
              responses.push(
                renderPropfindResponseXml({
                  href: encodeHrefPath(segs, m.node.type === "folder"),
                  displayName: m.displayName,
                  isCollection: m.node.type === "folder",
                  size: m.node.size,
                  mimeType: m.node.mimeType,
                  createdAt: m.node.createdAt,
                  updatedAt: m.node.updatedAt,
                  etag: `"${m.node.id}-${m.node.size}-${Date.parse(m.node.updatedAt) || 0}"`,
                  lock: db.getActiveWebDavLock(user.id, normalizeLockPath(segs)),
                })
              );
            }
          }
        } else {
          const { node, displayName } = target;
          const isCol = node.type === "folder";
          responses.push(
            renderPropfindResponseXml({
              href: encodeHrefPath(segments, isCol),
              displayName,
              isCollection: isCol,
              size: node.size,
              mimeType: node.mimeType,
              createdAt: node.createdAt,
              updatedAt: node.updatedAt,
              etag: `"${node.id}-${node.size}-${Date.parse(node.updatedAt) || 0}"`,
              lock: db.getActiveWebDavLock(user.id, lockPath),
            })
          );
          if (depth === 1 && isCol) {
            const children = db.listChildren(node.ownerId, node.id);
            for (const child of children) {
              const childSegs = [...segments, child.name];
              responses.push(
                renderPropfindResponseXml({
                  href: encodeHrefPath(childSegs, child.type === "folder"),
                  displayName: child.name,
                  isCollection: child.type === "folder",
                  size: child.size,
                  mimeType: child.mimeType,
                  createdAt: child.createdAt,
                  updatedAt: child.updatedAt,
                  etag: `"${child.id}-${child.size}-${Date.parse(child.updatedAt) || 0}"`,
                  lock: db.getActiveWebDavLock(user.id, normalizeLockPath(childSegs)),
                })
              );
            }
          }
        }

        return xmlResponse(
          `<D:multistatus xmlns:D="DAV:">\n${responses.join("\n")}\n</D:multistatus>`,
          207
        );
      }

      // --- GET / HEAD ---
      if (method === "GET" || method === "HEAD") {
        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind !== "node" || target.node.type === "folder") {
          const bodyText = `DiscordVault WebDAV collection: /dav/${segments.join("/")}\n`;
          return new Response(method === "HEAD" ? null : bodyText, {
            status: 200,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Length": String(Buffer.byteLength(bodyText)),
            },
          });
        }

        const streamed = storage.streamFileContent(target.node, {
          rangeHeader: c.req.header("range"),
          headOnly: method === "HEAD",
        });
        return new Response(streamed.body, {
          status: streamed.status,
          headers: streamed.headers,
        });
      }

      // --- PUT ---
      if (method === "PUT") {
        const locked = checkLockConflict(lockPath);
        if (locked) return locked;

        if (target.kind === "root" || target.kind === "shared-root") {
          return new Response("Method Not Allowed", { status: 405 });
        }

        let parentId: string | null;
        let leafName: string;
        let canWrite: boolean;

        if (target.kind === "node") {
          if (target.node.type === "folder") {
            return new Response("Cannot PUT over a collection", { status: 405 });
          }
          parentId = target.node.parentId;
          leafName = target.node.name;
          canWrite = target.canWrite;
        } else {
          if (target.inSharedRoot) {
            return new Response("Cannot create files directly inside _Shared", { status: 403 });
          }
          if (target.parentOwnerId === null) {
            return new Response("Parent collection does not exist", { status: 409 });
          }
          parentId = target.parentNode ? target.parentNode.id : null;
          leafName = target.leafName;
          canWrite = target.parentCanWrite;
        }

        if (!canWrite) {
          return new Response("Forbidden", { status: 403 });
        }

        const clHeader = c.req.header("content-length");
        const contentLength = clHeader && /^\d+$/.test(clHeader) ? Number.parseInt(clHeader, 10) : null;
        const contentType = c.req.header("content-type") || undefined;

        const uploaded = await fsService.uploadFileStream(user.id, {
          parentId,
          name: leafName,
          mimeType: contentType,
          contentLength,
          stream: c.req.raw.body,
          overwrite: true,
        });

        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "webdav.put",
          targetType: "file",
          targetId: uploaded.node.id,
          detail: `${lockPath} (${uploaded.node.size} B)`,
          ip: getClientIp(c),
        });

        const etag = `"${uploaded.node.id}-${uploaded.node.size}-${Date.parse(uploaded.node.updatedAt) || 0}"`;
        return new Response(null, {
          status: uploaded.overwritten ? 204 : 201,
          headers: { ETag: etag },
        });
      }

      // --- MKCOL ---
      if (method === "MKCOL") {
        const clHeader = c.req.header("content-length");
        if (clHeader && Number.parseInt(clHeader, 10) > 0) {
          return new Response("Unsupported Media Type", { status: 415 });
        }
        if (target.kind !== "missing") {
          return new Response("Collection or resource already exists", { status: 405 });
        }
        if (target.inSharedRoot) {
          return new Response("Forbidden", { status: 403 });
        }
        if (target.parentOwnerId === null) {
          return new Response("Parent collection does not exist", { status: 409 });
        }
        if (!target.parentCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }

        const created = fsService.createFolder(
          user.id,
          target.parentNode ? target.parentNode.id : null,
          target.leafName
        );
        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "webdav.mkcol",
          targetType: "folder",
          targetId: created.id,
          detail: lockPath,
          ip: getClientIp(c),
        });
        return new Response(null, { status: 201 });
      }

      // --- DELETE ---
      if (method === "DELETE") {
        const locked = checkLockConflict(lockPath);
        if (locked) return locked;

        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind !== "node" || target.isSharedTopLevel) {
          return new Response("Forbidden", { status: 403 });
        }
        if (!target.canWrite) {
          return new Response("Forbidden", { status: 403 });
        }

        fsService.trashNode(user.id, target.node.id);
        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "webdav.delete",
          targetType: target.node.type,
          targetId: target.node.id,
          detail: lockPath,
          ip: getClientIp(c),
        });
        return new Response(null, { status: 204 });
      }

      // --- MOVE / COPY ---
      if (method === "MOVE" || method === "COPY") {
        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind !== "node") {
          return new Response("Forbidden", { status: 403 });
        }
        if (method === "MOVE" && (!target.canWrite || target.isSharedTopLevel)) {
          return new Response("Forbidden", { status: 403 });
        }

        const destSegments = parseDestinationSegments(c.req.header("destination"));
        if (!destSegments || destSegments.length === 0) {
          return new Response("Invalid Destination header", { status: 400 });
        }
        const destLockPath = normalizeLockPath(destSegments);

        if (method === "MOVE") {
          const srcLocked = checkLockConflict(lockPath);
          if (srcLocked) return srcLocked;
        }
        const dstLocked = checkLockConflict(destLockPath);
        if (dstLocked) return dstLocked;

        const overwrite = (c.req.header("overwrite") ?? "T").trim().toUpperCase() !== "F";
        const dest = resolveDavTarget(db, user, tokenCanWrite, destSegments);

        if (dest.kind === "root" || dest.kind === "shared-root") {
          return new Response("Forbidden", { status: 403 });
        }

        let targetParentId: string | null;
        let targetName: string;
        let destExists = false;

        if (dest.kind === "node") {
          if (dest.isSharedTopLevel || !dest.canWrite) {
            return new Response("Forbidden", { status: 403 });
          }
          if (!overwrite) {
            return new Response("Precondition Failed", { status: 412 });
          }
          destExists = true;
          targetParentId = dest.node.parentId;
          targetName = dest.node.name;
        } else {
          if (dest.inSharedRoot) {
            return new Response("Forbidden", { status: 403 });
          }
          if (dest.parentOwnerId === null) {
            return new Response("Destination parent collection does not exist", { status: 409 });
          }
          if (!dest.parentCanWrite) {
            return new Response("Forbidden", { status: 403 });
          }
          targetParentId = dest.parentNode ? dest.parentNode.id : null;
          targetName = dest.leafName;
        }

        if (method === "MOVE") {
          const moved = await fsService.moveNode(user.id, target.node.id, targetParentId, {
            newName: targetName,
            overwrite,
          });
          db.addAuditLog({
            userId: user.id,
            username: user.username,
            action: "webdav.move",
            targetType: moved.node.type,
            targetId: moved.node.id,
            detail: `${lockPath} -> ${destLockPath}`,
            ip: getClientIp(c),
          });
          return new Response(null, { status: destExists || moved.overwritten ? 204 : 201 });
        } else {
          const copied = await fsService.copyNode(user.id, target.node.id, targetParentId, {
            newName: targetName,
            overwrite,
          });
          db.addAuditLog({
            userId: user.id,
            username: user.username,
            action: "webdav.copy",
            targetType: copied.node.type,
            targetId: copied.node.id,
            detail: `${lockPath} -> ${destLockPath}`,
            ip: getClientIp(c),
          });
          return new Response(null, { status: destExists || copied.overwritten ? 204 : 201 });
        }
      }

      // --- LOCK ---
      if (method === "LOCK") {
        if (!tokenCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }
        if (target.kind === "shared-root" || (target.kind === "node" && !target.canWrite)) {
          return new Response("Forbidden", { status: 403 });
        }

        const timeoutSec = parseTimeoutSeconds(c.req.header("timeout"));
        const expiresAt = Date.now() + timeoutSec * 1000;
        const depth = c.req.header("depth")?.trim() || "0";

        // Lock refresh via If header
        const ifTokens = extractIfTokens(c.req.header("if"));
        if (ifTokens.length > 0) {
          const refreshed = db.refreshWebDavLock(ifTokens[0]!, user.id, expiresAt);
          if (refreshed) {
            return xmlResponse(
              `<D:prop xmlns:D="DAV:">${renderLockDiscoveryXml(refreshed)}</D:prop>`,
              200,
              { "Lock-Token": `<${refreshed.token}>` }
            );
          }
        }

        const existing = db.getActiveWebDavLock(user.id, lockPath);
        if (existing) {
          return new Response("Locked", { status: 423 });
        }

        const bodyText = await c.req.text().catch(() => "");
        const ownerMatch = /<(?:[a-zA-Z0-9_-]+:)?owner[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?owner>/i.exec(
          bodyText
        );
        const ownerInfo = ownerMatch
          ? ownerMatch[1]!.replace(/<[^>]+>/g, "").trim().slice(0, 128)
          : user.username;
        const scopeVal = /<(?:[a-zA-Z0-9_-]+:)?shared\s*\/?>/i.test(bodyText)
          ? "shared"
          : "exclusive";

        const token = `opaquelocktoken:${crypto.randomUUID()}`;
        const created = db.createWebDavLock({
          token,
          nodePath: lockPath,
          ownerId: user.id,
          scope: scopeVal,
          depth,
          ownerInfo,
          expiresAt,
        });

        return xmlResponse(
          `<D:prop xmlns:D="DAV:">${renderLockDiscoveryXml(created)}</D:prop>`,
          200,
          { "Lock-Token": `<${created.token}>` }
        );
      }

      // --- UNLOCK ---
      if (method === "UNLOCK") {
        if (!tokenCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }
        const token = extractLockTokenHeader(c.req.header("lock-token"));
        if (!token) {
          return new Response("Missing Lock-Token header", { status: 400 });
        }
        db.deleteWebDavLock(token, user.id);
        return new Response(null, { status: 204 });
      }

      // --- PROPPATCH ---
      if (method === "PROPPATCH") {
        if (!tokenCanWrite) {
          return new Response("Forbidden", { status: 403 });
        }
        if (target.kind === "missing") {
          return new Response("Not Found", { status: 404 });
        }
        if (target.kind === "node" && !target.canWrite) {
          return new Response("Forbidden", { status: 403 });
        }
        const isCol = target.kind !== "node" || target.node.type === "folder";
        const href = encodeHrefPath(segments, isCol);
        return xmlResponse(
          `<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${escapeXml(href)}</D:href>
    <D:propstat>
      <D:prop/>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`,
          207
        );
      }

      return new Response("Method Not Allowed", { status: 405, headers: { Allow: ALLOW_HEADER } });
    } catch (err) {
      if (err instanceof FsError) {
        return new Response(err.message, { status: err.status });
      }
      if (err instanceof QuotaExceededError) {
        return new Response(err.message, { status: 507 });
      }
      if (err instanceof NoWebhookConfiguredError) {
        return new Response(err.message, { status: 503 });
      }
      if (err instanceof RangeNotSatisfiableError) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${err.totalSize}` },
        });
      }
      throw err;
    }
  };

  for (const m of DAV_METHODS) {
    router.on(m, "/dav", handleDav);
    router.on(m, "/dav/*", handleDav);
  }

  return router;
}
