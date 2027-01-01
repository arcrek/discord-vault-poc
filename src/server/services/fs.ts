import crypto from "node:crypto";
import {
  decodeBase64Url,
  encodeBase64Url,
  inferMimeTypeFromName,
  planRandomChunks,
} from "../../shared/crypto.js";
import type {
  BreadcrumbItem,
  CompleteUploadSessionResponse,
  EffectivePermission,
  FolderTreeItem,
  InitUploadSessionRequest,
  InitUploadSessionResponse,
  ListNodesResponse,
  NodeDto,
  UploadChunkPlanItem,
  UploadChunkResponse,
} from "../../shared/types.js";
import { generateNoncePrefix } from "../crypto.js";
import type { NodeRecord, VaultDb } from "../db.js";
import { toNodeDto } from "../db.js";
import { createAbortError } from "../discord.js";
import { QuotaExceededError, StorageService } from "./storage.js";

const MAX_NAME_LENGTH = 255;
const MAX_S3_KEY_BYTES = 1024;
export const VIRTUAL_SHARED_DIR_NAME = "_Shared";
export const S3_BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export function isValidS3BucketName(name: string): boolean {
  if (!name || !S3_BUCKET_NAME_REGEX.test(name)) {
    return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) {
    return false;
  }
  if (name.toLowerCase() === VIRTUAL_SHARED_DIR_NAME.toLowerCase()) {
    return false;
  }
  return true;
}

export function splitAndValidateS3Key(key: string): {
  folderSegments: string[];
  fileName: string;
} {
  if (!key || key.length === 0) {
    throw new FsError(400, "Invalid S3 object key: key must not be empty");
  }
  if (Buffer.byteLength(key, "utf8") > MAX_S3_KEY_BYTES) {
    throw new FsError(400, `Invalid S3 object key: exceeds ${MAX_S3_KEY_BYTES} bytes`);
  }
  if (key.startsWith("/") || key.endsWith("/")) {
    throw new FsError(400, "Invalid S3 object key: must not start or end with '/'");
  }
  if (key.includes("\\") || key.includes("\0")) {
    throw new FsError(400, "Invalid S3 object key: contains forbidden characters");
  }
  const segments = key.split("/");
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg.trim().length === 0 ||
      seg.length > MAX_NAME_LENGTH ||
      seg === "." ||
      seg === ".."
    ) {
      throw new FsError(400, `Invalid S3 object key segment: '${seg}'`);
    }
  }
  return {
    folderSegments: segments.slice(0, -1),
    fileName: segments[segments.length - 1]!,
  };
}

export class FsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "FsError";
    this.status = status;
  }
}

export function validateNodeName(raw: string, isRootLevel = false): string {
  const name = raw.trim();
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw new FsError(400, "Invalid name length");
  }
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
    throw new FsError(400, "Name contains forbidden characters");
  }
  if (isRootLevel && name.toLowerCase() === VIRTUAL_SHARED_DIR_NAME.toLowerCase()) {
    throw new FsError(400, `Name '${VIRTUAL_SHARED_DIR_NAME}' is reserved at root for WebDAV shared items`);
  }
  return name;
}

async function readExactBytesInto(
  stream: ReadableStream<Uint8Array> | null,
  target: Buffer,
  expectedSize: number
): Promise<void> {
  if (expectedSize === 0) {
    if (!stream) {
      return;
    }
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await reader.cancel().catch(() => {});
          throw new FsError(400, "Chunk size exceeds expected 0 bytes");
        }
      }
      return;
    } finally {
      reader.releaseLock();
    }
  }

  if (!stream) {
    throw new FsError(400, `Missing chunk body: expected ${expectedSize} bytes`);
  }

  let received = 0;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (received + value.byteLength > expectedSize) {
        await reader.cancel().catch(() => {});
        throw new FsError(400, `Chunk size exceeds expected ${expectedSize} bytes`);
      }
      target.set(value, received);
      received += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  if (received !== expectedSize) {
    throw new FsError(
      400,
      `Chunk size mismatch: received ${received} bytes, expected ${expectedSize} bytes`
    );
  }
}

export class FsService {
  private readonly db: VaultDb;
  private readonly storage: StorageService;

  constructor(db: VaultDb, storage: StorageService) {
    this.db = db;
    this.storage = storage;
  }

  getEffectivePermission(userId: string, node: NodeRecord): EffectivePermission | null {
    if (node.ownerId === userId) {
      return "owner";
    }
    if (node.trashedAt !== null) {
      return null;
    }
    const ancestors = this.db.getAncestors(node.id);
    if (ancestors.some((a) => a.trashedAt !== null)) {
      return null;
    }
    const share = this.db.findShareForUserOnNodes(
      userId,
      ancestors.map((a) => a.id)
    );
    return share ? share.permission : null;
  }

  assertRead(userId: string, nodeId: string): { node: NodeRecord; permission: EffectivePermission } {
    const node = this.db.getNode(nodeId);
    if (!node || node.status !== "ready") {
      throw new FsError(404, "Item not found");
    }
    const perm = this.getEffectivePermission(userId, node);
    if (!perm) {
      throw new FsError(403, "Access denied");
    }
    return { node, permission: perm };
  }

  assertWrite(userId: string, nodeId: string): { node: NodeRecord; permission: EffectivePermission } {
    const { node, permission } = this.assertRead(userId, nodeId);
    if (permission !== "owner" && permission !== "write") {
      throw new FsError(403, "Write permission required");
    }
    return { node, permission };
  }

  assertOwner(userId: string, nodeId: string, allowTrashed = false): NodeRecord {
    const node = this.db.getNode(nodeId);
    if (!node) {
      throw new FsError(404, "Item not found");
    }
    if (node.ownerId !== userId) {
      throw new FsError(403, "Only the owner can perform this action");
    }
    if (!allowTrashed && node.trashedAt !== null) {
      throw new FsError(404, "Item is in trash");
    }
    return node;
  }

  private resolveTargetContainer(
    actorUserId: string,
    parentId: string | null
  ): { ownerId: string; parentNode: NodeRecord | null; permission: EffectivePermission } {
    if (parentId === null) {
      return { ownerId: actorUserId, parentNode: null, permission: "owner" };
    }
    const { node, permission } = this.assertWrite(actorUserId, parentId);
    if (node.type !== "folder" || node.trashedAt !== null) {
      throw new FsError(400, "Target parent must be an active folder");
    }
    return { ownerId: node.ownerId, parentNode: node, permission };
  }

  listFolder(actorUserId: string, folderId: string | null): ListNodesResponse {
    if (folderId === null) {
      const children = this.db.listChildren(actorUserId, null);
      return {
        folder: null,
        breadcrumbs: [{ id: null, name: "Ổ đĩa của tôi" }],
        nodes: children.map((n) => toNodeDto(n, { permission: "owner" })),
      };
    }

    const { node: folder, permission } = this.assertRead(actorUserId, folderId);
    if (folder.type !== "folder" || folder.trashedAt !== null) {
      throw new FsError(400, "Target is not an active folder");
    }

    const children = this.db.listChildren(folder.ownerId, folder.id);
    const ownerUser = this.db.getUserById(folder.ownerId);

    let breadcrumbs: BreadcrumbItem[];
    if (permission === "owner") {
      const ancestors = this.db.getAncestors(folder.id);
      breadcrumbs = [
        { id: null, name: "Ổ đĩa của tôi" },
        ...ancestors.map((a) => ({ id: a.id, name: a.name })),
      ];
    } else {
      const ancestors = this.db.getAncestors(folder.id);
      let sharedRootIndex = 0;
      for (let i = 0; i < ancestors.length; i++) {
        const share = this.db.findShareForUserOnNodes(actorUserId, [ancestors[i]!.id]);
        if (share) {
          sharedRootIndex = i;
          break;
        }
      }
      breadcrumbs = [
        { id: null, name: "Được chia sẻ" },
        ...ancestors.slice(sharedRootIndex).map((a) => ({ id: a.id, name: a.name })),
      ];
    }

    return {
      folder: toNodeDto(folder, { permission, ownerUsername: ownerUser?.username }),
      breadcrumbs,
      nodes: children.map((n) =>
        toNodeDto(n, { permission, ownerUsername: ownerUser?.username })
      ),
    };
  }

  getFolderTree(userId: string): FolderTreeItem[] {
    return this.db.listAllFolders(userId).map((f) => ({
      id: f.id,
      parentId: f.parentId,
      name: f.name,
    }));
  }

  search(userId: string, query: string, mimeFilter?: string): NodeDto[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    return this.db
      .searchNodes(userId, trimmed, mimeFilter)
      .map((n) => toNodeDto(n, { permission: "owner" }));
  }

  createFolder(actorUserId: string, parentId: string | null, rawName: string): NodeDto {
    const { ownerId, permission } = this.resolveTargetContainer(actorUserId, parentId);
    const name = validateNodeName(rawName, parentId === null);

    const existing = this.db.findActiveChildByName(ownerId, parentId, name);
    if (existing) {
      throw new FsError(409, `An item named '${name}' already exists here`);
    }

    const created = this.db.createNode({
      ownerId,
      parentId,
      name,
      type: "folder",
      status: "ready",
    });
    return toNodeDto(created, { permission });
  }

  /**
   * Atomically overwrites an existing authorized file IN PLACE by incrementing its activeGeneration,
   * preserving its node ID, internal shares, public links, WebDAV locks, and dead properties.
   * Works cleanly for directly-shared files without requiring parent-folder write permission.
   */
  async overwriteExistingFileStream(
    actorUserId: string,
    targetNodeId: string,
    input: {
      mimeType?: string;
      contentLength?: number | null;
      stream: ReadableStream<Uint8Array> | null;
      extraCommitCheck?: () => void;
      signal?: AbortSignal;
    }
  ): Promise<{ node: NodeDto; overwritten: true }> {
    const { node: existing, permission } = this.assertWrite(actorUserId, targetNodeId);
    if (existing.type !== "file" || existing.trashedAt !== null) {
      throw new FsError(409, `Cannot overwrite non-file item '${existing.name}'`);
    }

    const owner = this.db.getUserById(existing.ownerId);
    if (!owner || owner.disabled) {
      throw new FsError(403, "Owner account is unavailable");
    }

    const mimeType =
      input.mimeType && input.mimeType.trim() !== "" && input.mimeType !== "application/octet-stream"
        ? input.mimeType.trim().toLowerCase()
        : existing.mimeType || inferMimeTypeFromName(existing.name);

    const availableQuotaBytes = Math.max(0, owner.quotaBytes - (owner.usedBytes - existing.size));
    if (
      typeof input.contentLength === "number" &&
      Number.isFinite(input.contentLength) &&
      input.contentLength > availableQuotaBytes
    ) {
      throw new QuotaExceededError();
    }

    // Atomically reserve a strictly unique generation in SQLite so concurrent writers never collide!
    const nextGeneration = this.db.allocateNodeGeneration(existing.id);
    const noncePrefixBytes = generateNoncePrefix();
    const noncePrefix = encodeBase64Url(noncePrefixBytes);

    const uploadRes = await this.storage.uploadStreamToNode({
      nodeId: existing.id,
      cryptoFileId: existing.id,
      generation: nextGeneration,
      ownerId: existing.ownerId,
      noncePrefix: noncePrefixBytes,
      stream: input.stream,
      availableQuotaBytes,
      signal: input.signal,
    });

    try {
      this.db.transaction(() => {
        if (input.extraCommitCheck) {
          input.extraCommitCheck();
        }
        const { node: freshNode } = this.assertWrite(actorUserId, existing.id);
        if (freshNode.type !== "file" || freshNode.trashedAt !== null) {
          throw new FsError(409, "Target file is no longer active");
        }
        const freshOwner = this.db.getUserById(freshNode.ownerId);
        if (!freshOwner || freshOwner.disabled) {
          throw new FsError(403, "Owner account is unavailable");
        }
        const effectiveUsed = freshOwner.usedBytes - freshNode.size + uploadRes.totalSize;
        if (effectiveUsed > freshOwner.quotaBytes) {
          throw new QuotaExceededError();
        }

        const prevGeneration = freshNode.activeGeneration;
        this.db.finalizeFileNode(freshNode.id, {
          size: uploadRes.totalSize,
          chunkSize: uploadRes.chunkSizeCeiling,
          totalChunks: uploadRes.totalChunks,
          mimeType,
          noncePrefix,
          activeGeneration: nextGeneration,
          cryptoFileId: null,
          etag: uploadRes.md5Hex,
        });
        // Retire ONLY the previous active generation (never another concurrent writer's in-flight generation!)
        if (prevGeneration !== nextGeneration) {
          this.db.enqueueAndDeleteChunksForGeneration(freshNode.id, prevGeneration);
        }
        this.db.recalculateUserUsage(freshNode.ownerId);
      });
    } catch (err) {
      // Roll back ONLY our own reserved generation directly in SQLite!
      const queued = this.db.transaction(() =>
        this.db.enqueueAndDeleteChunksForGeneration(existing.id, nextGeneration)
      );
      if (queued > 0) {
        await this.storage.drainPendingDiscordDeletes();
      }
      throw err;
    }

    await this.storage.drainPendingDiscordDeletes();
    const finalNode = this.db.getNode(existing.id)!;
    return {
      node: toNodeDto(finalNode, { permission }),
      overwritten: true,
    };
  }

  async uploadFileStream(
    actorUserId: string,
    input: {
      parentId: string | null;
      name: string;
      mimeType?: string;
      contentLength?: number | null;
      stream: ReadableStream<Uint8Array> | null;
      overwrite?: boolean;
      resolveTrailingParentId?: () => Promise<string | null>;
      signal?: AbortSignal;
    }
  ): Promise<{ node: NodeDto; overwritten: boolean }> {
    const { ownerId, permission } = this.resolveTargetContainer(actorUserId, input.parentId);
    const name = validateNodeName(input.name, input.parentId === null);

    // Only take in-place fast-path when parentId is already known upfront
    const existing = !input.resolveTrailingParentId
      ? this.db.findActiveChildByName(ownerId, input.parentId, name)
      : null;
    if (existing) {
      if (!input.overwrite) {
        throw new FsError(409, `An item named '${name}' already exists`);
      }
      if (existing.type !== "file") {
        throw new FsError(409, `Cannot overwrite folder '${name}' with a file`);
      }
      return this.overwriteExistingFileStream(actorUserId, existing.id, {
        mimeType: input.mimeType,
        contentLength: input.contentLength,
        stream: input.stream,
        signal: input.signal,
      });
    }

    const mimeType =
      input.mimeType && input.mimeType.trim() !== "" && input.mimeType !== "application/octet-stream"
        ? input.mimeType.trim().toLowerCase()
        : inferMimeTypeFromName(name);

    const owner = this.db.getUserById(ownerId);
    if (!owner || owner.disabled) {
      throw new FsError(403, "Owner account is unavailable");
    }

    const availableQuotaBytes = Math.max(0, owner.quotaBytes - owner.usedBytes);
    if (
      typeof input.contentLength === "number" &&
      Number.isFinite(input.contentLength) &&
      input.contentLength > availableQuotaBytes
    ) {
      throw new QuotaExceededError();
    }

    const nodeId = crypto.randomUUID();
    const noncePrefixBytes = generateNoncePrefix();
    const noncePrefix = encodeBase64Url(noncePrefixBytes);

    this.db.createNode({
      id: nodeId,
      ownerId,
      parentId: input.parentId,
      name,
      type: "file",
      mimeType,
      size: 0,
      chunkSize: 0,
      totalChunks: 0,
      noncePrefix,
      activeGeneration: 1,
      status: "uploading",
    });

    let uploadRes;
    try {
      uploadRes = await this.storage.uploadStreamToNode({
        nodeId,
        generation: 1,
        ownerId,
        noncePrefix: noncePrefixBytes,
        stream: input.stream,
        availableQuotaBytes,
        signal: input.signal,
      });
    } catch (err) {
      this.db.deleteNodeRow(nodeId);
      throw err;
    }

    let finalParentId = input.parentId;
    if (input.resolveTrailingParentId) {
      try {
        finalParentId = await input.resolveTrailingParentId();
      } catch (err) {
        this.db.transaction(() => {
          this.db.enqueueSubtreeChunksForDelete(nodeId);
          this.db.deleteNodeRow(nodeId);
        });
        await this.storage.drainPendingDiscordDeletes();
        throw err;
      }
    }

    let finalOwnerId = ownerId;
    let finalPermission = permission;
    let finalNodeId: string = nodeId;
    let overwritten = false;
    try {
      this.db.transaction(() => {
        const resolvedTarget = this.resolveTargetContainer(actorUserId, finalParentId);
        finalOwnerId = resolvedTarget.ownerId;
        finalPermission = resolvedTarget.permission;
        const validatedFinalName = validateNodeName(input.name, finalParentId === null);

        const freshOwner = this.db.getUserById(finalOwnerId);
        if (!freshOwner || freshOwner.disabled) {
          throw new FsError(403, "Owner account is unavailable");
        }

        const currentExisting = this.db.findActiveChildByName(
          finalOwnerId,
          finalParentId,
          validatedFinalName
        );
        if (currentExisting) {
          if (!input.overwrite || currentExisting.type !== "file") {
            throw new FsError(409, `An item named '${validatedFinalName}' already exists`);
          }
          const effectiveUsed = freshOwner.usedBytes - currentExisting.size + uploadRes.totalSize;
          if (effectiveUsed > freshOwner.quotaBytes) {
            throw new QuotaExceededError();
          }
          // Preserve currentExisting's logical ID, shares, public links, locks & dead properties!
          const prevGen = currentExisting.activeGeneration;
          const nextGen = this.db.reserveNextGenerationInTx(currentExisting.id);
          this.db.reassignStagingChunksToNode(nodeId, currentExisting.id, nextGen);
          this.db.finalizeFileNode(currentExisting.id, {
            size: uploadRes.totalSize,
            chunkSize: uploadRes.chunkSizeCeiling,
            totalChunks: uploadRes.totalChunks,
            mimeType,
            noncePrefix,
            activeGeneration: nextGen,
            cryptoFileId: nodeId, // Preserve AAD/key binding to the staging fileId!
            etag: uploadRes.md5Hex,
          });
          this.db.enqueueAndDeleteChunksForGeneration(currentExisting.id, prevGen);
          this.db.deleteNodeRow(nodeId);
          finalNodeId = currentExisting.id;
          overwritten = true;
        } else {
          if (freshOwner.usedBytes + uploadRes.totalSize > freshOwner.quotaBytes) {
            throw new QuotaExceededError();
          }
          if (finalParentId !== input.parentId || finalOwnerId !== ownerId) {
            this.db.updateNodeMetadata(nodeId, {
              ownerId: finalOwnerId,
              parentId: finalParentId,
              name: validatedFinalName,
            });
          }
          this.db.finalizeFileNode(nodeId, {
            size: uploadRes.totalSize,
            chunkSize: uploadRes.chunkSizeCeiling,
            totalChunks: uploadRes.totalChunks,
            mimeType,
            noncePrefix,
            activeGeneration: 1,
            etag: uploadRes.md5Hex,
          });
        }
        this.db.recalculateUserUsage(finalOwnerId);
      });
    } catch (err) {
      this.db.transaction(() => {
        this.db.enqueueSubtreeChunksForDelete(nodeId);
        this.db.deleteNodeRow(nodeId);
      });
      await this.storage.drainPendingDiscordDeletes();
      throw err;
    }

    if (overwritten) {
      await this.storage.drainPendingDiscordDeletes();
    }

    const finalNode = this.db.getNode(finalNodeId)!;
    return {
      node: toNodeDto(finalNode, { permission: finalPermission }),
      overwritten,
    };
  }

  // --- Chunked Parallel Upload Sessions ---
  initChunkedUpload(
    actorUserId: string,
    req: InitUploadSessionRequest
  ): InitUploadSessionResponse {
    const parentId =
      typeof req.parentId === "string" && req.parentId.trim() !== ""
        ? req.parentId.trim()
        : null;
    const { ownerId } = this.resolveTargetContainer(actorUserId, parentId);
    const name = validateNodeName(req.name, parentId === null);

    if (typeof req.size !== "number" || !Number.isSafeInteger(req.size) || req.size < 0) {
      throw new FsError(400, "Invalid file size");
    }

    const overwrite = Boolean(req.overwrite);
    const existing = this.db.findActiveChildByName(ownerId, parentId, name);
    if (existing) {
      if (!overwrite) {
        throw new FsError(409, `An item named '${name}' already exists`);
      }
      if (existing.type !== "file") {
        throw new FsError(409, `Cannot overwrite folder '${name}' with a file`);
      }
    }

    const owner = this.db.getUserById(ownerId);
    if (!owner || owner.disabled) {
      throw new FsError(403, "Owner account is unavailable");
    }

    const reclaimableBytes = existing && overwrite ? existing.size : 0;
    const availableQuotaBytes = Math.max(
      0,
      owner.quotaBytes - (owner.usedBytes - reclaimableBytes)
    );
    if (req.size > availableQuotaBytes) {
      throw new QuotaExceededError();
    }

    this.storage.assertWebhookAvailable(ownerId);

    const mimeType =
      req.mimeType &&
      req.mimeType.trim() !== "" &&
      req.mimeType.trim().toLowerCase() !== "application/octet-stream"
        ? req.mimeType.trim().toLowerCase()
        : inferMimeTypeFromName(name);

    const planned = planRandomChunks(
      req.size,
      this.storage.minChunkSizeBytes,
      this.storage.chunkSizeBytes
    );
    const chunks: UploadChunkPlanItem[] = planned.map((c) => ({
      chunkIndex: c.chunkIndex,
      offset: c.offset,
      size: c.plaintextSize,
    }));

    const stagingNodeId = crypto.randomUUID();
    const uploadId = crypto.randomUUID();
    const noncePrefix = encodeBase64Url(generateNoncePrefix());

    this.db.transaction(() => {
      this.db.createNode({
        id: stagingNodeId,
        ownerId,
        parentId,
        name,
        type: "file",
        mimeType,
        size: 0,
        chunkSize: this.storage.chunkSizeBytes,
        totalChunks: chunks.length,
        noncePrefix,
        activeGeneration: 1,
        status: "uploading",
      });
      this.db.createUploadSession({
        id: uploadId,
        stagingNodeId,
        actorUserId,
        ownerId,
        targetParentId: parentId,
        targetName: name,
        mimeType,
        overwrite,
        expectedSize: req.size,
        chunkPlanJson: JSON.stringify(chunks),
      });
    });

    return {
      uploadId,
      chunks,
      recommendedConcurrency: this.storage.getRecommendedConcurrency(ownerId),
    };
  }

  async uploadSessionChunk(
    actorUserId: string,
    uploadId: string,
    chunkIndex: number,
    bodyStream: ReadableStream<Uint8Array> | null,
    contentLengthHeader: string | null,
    signal?: AbortSignal
  ): Promise<UploadChunkResponse> {
    const cancelBody = async (): Promise<void> => {
      await bodyStream?.cancel().catch(() => {});
    };

    const session = this.db.getUploadSession(uploadId);
    if (!session) {
      await cancelBody();
      throw new FsError(404, "Upload session not found");
    }
    if (session.actorUserId !== actorUserId) {
      await cancelBody();
      throw new FsError(403, "Access denied to upload session");
    }

    const stagingNode = this.db.getNode(session.stagingNodeId);
    if (!stagingNode || stagingNode.status !== "uploading" || !stagingNode.noncePrefix) {
      await cancelBody();
      throw new FsError(404, "Upload session is no longer active");
    }

    const chunkPlan = JSON.parse(session.chunkPlanJson) as UploadChunkPlanItem[];
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= chunkPlan.length) {
      await cancelBody();
      throw new FsError(400, "Chunk index out of range");
    }
    const expectedChunk = chunkPlan[chunkIndex]!;

    // Fast-path idempotency before acquiring semaphore or reading body
    const existingChunk = this.db.getChunk(session.stagingNodeId, 1, chunkIndex);
    if (existingChunk && existingChunk.plaintextSize === expectedChunk.size) {
      await cancelBody();
      return {
        chunkIndex,
        uploadedBytes: expectedChunk.size,
        alreadyUploaded: true,
      };
    }

    // Fast-path Content-Length check before acquiring semaphore
    if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
      const trimmedLen = contentLengthHeader.trim();
      if (!/^\d+$/.test(trimmedLen)) {
        await cancelBody();
        throw new FsError(400, "Invalid Content-Length header");
      }
      const declaredLen = Number.parseInt(trimmedLen, 10);
      if (declaredLen !== expectedChunk.size) {
        await cancelBody();
        throw new FsError(
          400,
          `Chunk size mismatch: declared ${declaredLen} bytes, expected ${expectedChunk.size} bytes`
        );
      }
    }

    try {
      this.storage.assertNotIpBanned();
      await this.storage.chunkSemaphore.acquire(signal);
    } catch (err) {
      await cancelBody();
      throw err;
    }
    try {
      // Re-verify session & idempotency after acquiring semaphore
      const freshSession = this.db.getUploadSession(uploadId);
      const freshStaging = freshSession ? this.db.getNode(freshSession.stagingNodeId) : null;
      if (!freshSession || !freshStaging || freshStaging.status !== "uploading" || !freshStaging.noncePrefix) {
        await cancelBody();
        throw new FsError(404, "Upload session is no longer active");
      }

      const recheckExisting = this.db.getChunk(freshSession.stagingNodeId, 1, chunkIndex);
      if (recheckExisting && recheckExisting.plaintextSize === expectedChunk.size) {
        await cancelBody();
        return {
          chunkIndex,
          uploadedBytes: expectedChunk.size,
          alreadyUploaded: true,
        };
      }

      const slotBuf = this.storage.acquireChunkBuffer(expectedChunk.size + 16);
      let handedToUpload = false;
      let bufferSafeToReuse = false;
      try {
        await readExactBytesInto(bodyStream, slotBuf, expectedChunk.size);
        const noncePrefixBytes = decodeBase64Url(freshStaging.noncePrefix);
        const isFinal = chunkIndex === chunkPlan.length - 1;

        const ciphertext = this.storage.encryptNodeChunkInPlace(slotBuf, {
          fileId: freshSession.stagingNodeId,
          noncePrefix: noncePrefixBytes,
          chunkIndex,
          isFinal,
          chunkByteOffset: expectedChunk.offset,
          plaintextSize: expectedChunk.size,
        });

        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        const attachmentName = `${freshSession.stagingNodeId}.g1.chunk.${chunkIndex}.enc`;
        handedToUpload = true;
        const {
          uploaded,
          webhookId,
          webhookUrl,
          bufferSafeToReuse: uploadSafe,
        } = await this.storage.uploadCiphertextWithFailover(
          freshSession.ownerId,
          ciphertext,
          attachmentName,
          signal
        );
        bufferSafeToReuse = uploadSafe;
        const ciphertextSize = ciphertext.byteLength;

        let abortedWhileUploading = false;
        let duplicateRace = false;

        this.db.transaction(() => {
          const currentSession = this.db.getUploadSession(uploadId);
          const currentStaging = currentSession ? this.db.getNode(currentSession.stagingNodeId) : null;
          if (!currentSession || !currentStaging || currentStaging.status !== "uploading") {
            this.db.enqueuePendingDiscordDeleteRaw(uploaded.messageId, webhookUrl);
            abortedWhileUploading = true;
            return;
          }

          const alreadyPresent = this.db.getChunk(currentSession.stagingNodeId, 1, chunkIndex);
          if (alreadyPresent && alreadyPresent.plaintextSize === expectedChunk.size) {
            this.db.enqueuePendingDiscordDeleteRaw(uploaded.messageId, webhookUrl);
            duplicateRace = true;
            return;
          }

          this.db.upsertChunk({
            nodeId: currentSession.stagingNodeId,
            generation: 1,
            chunkIndex,
            byteOffset: expectedChunk.offset,
            messageId: uploaded.messageId,
            webhookId,
            webhookUrl,
            plaintextSize: expectedChunk.size,
            ciphertextSize,
            cdnUrl: uploaded.cdnUrl,
            cdnExpiresAt: uploaded.expiresAt,
          });
          this.db.touchUploadSession(uploadId);
        });

        if (abortedWhileUploading) {
          await this.storage.drainPendingDiscordDeletes();
          throw new FsError(404, "Upload session was aborted");
        }

        if (duplicateRace) {
          await this.storage.drainPendingDiscordDeletes();
          return {
            chunkIndex,
            uploadedBytes: expectedChunk.size,
            alreadyUploaded: true,
          };
        }

        return {
          chunkIndex,
          uploadedBytes: expectedChunk.size,
          alreadyUploaded: false,
        };
      } finally {
        if (!handedToUpload || bufferSafeToReuse) {
          this.storage.releaseChunkBuffer(slotBuf);
        }
      }
    } finally {
      this.storage.chunkSemaphore.release();
    }
  }

  async completeChunkedUpload(
    actorUserId: string,
    uploadId: string
  ): Promise<CompleteUploadSessionResponse> {
    const session = this.db.getUploadSession(uploadId);
    if (!session) {
      throw new FsError(404, "Upload session not found");
    }
    if (session.actorUserId !== actorUserId) {
      throw new FsError(403, "Access denied to upload session");
    }

    const stagingNode = this.db.getNode(session.stagingNodeId);
    if (!stagingNode || stagingNode.status !== "uploading" || !stagingNode.noncePrefix) {
      throw new FsError(404, "Upload session is no longer active");
    }

    const chunkPlan = JSON.parse(session.chunkPlanJson) as UploadChunkPlanItem[];

    let finalNodeId = session.stagingNodeId;
    let finalPermission: EffectivePermission = "owner";
    let overwritten = false;

    this.db.transaction(() => {
      const freshSession = this.db.getUploadSession(uploadId);
      if (!freshSession) {
        throw new FsError(404, "Upload session not found");
      }
      const freshStaging = this.db.getNode(freshSession.stagingNodeId);
      if (!freshStaging || freshStaging.status !== "uploading" || !freshStaging.noncePrefix) {
        throw new FsError(404, "Upload session is no longer active");
      }

      const uploadedCount = this.db.countChunksForGeneration(freshSession.stagingNodeId, 1);
      const uploadedBytes = this.db.sumChunkPlaintextSizeForGeneration(
        freshSession.stagingNodeId,
        1
      );
      if (uploadedCount !== chunkPlan.length || uploadedBytes !== freshSession.expectedSize) {
        throw new FsError(400, "Upload is incomplete: missing chunks");
      }

      const resolvedTarget = this.resolveTargetContainer(
        actorUserId,
        freshSession.targetParentId
      );
      const freshOwnerId = resolvedTarget.ownerId;
      finalPermission = resolvedTarget.permission;

      const freshOwner = this.db.getUserById(freshOwnerId);
      if (!freshOwner || freshOwner.disabled) {
        throw new FsError(403, "Owner account is unavailable");
      }

      const currentExisting = this.db.findActiveChildByName(
        freshOwnerId,
        freshSession.targetParentId,
        freshSession.targetName
      );

      if (currentExisting) {
        if (!freshSession.overwrite || currentExisting.type !== "file") {
          throw new FsError(409, `An item named '${freshSession.targetName}' already exists`);
        }
        const effectiveUsed =
          freshOwner.usedBytes - currentExisting.size + freshSession.expectedSize;
        if (effectiveUsed > freshOwner.quotaBytes) {
          throw new QuotaExceededError();
        }

        const prevGen = currentExisting.activeGeneration;
        const nextGen = this.db.reserveNextGenerationInTx(currentExisting.id);
        this.db.reassignStagingChunksToNode(
          freshSession.stagingNodeId,
          currentExisting.id,
          nextGen
        );
        this.db.finalizeFileNode(currentExisting.id, {
          size: freshSession.expectedSize,
          chunkSize: this.storage.chunkSizeBytes,
          totalChunks: chunkPlan.length,
          mimeType: freshSession.mimeType,
          noncePrefix: freshStaging.noncePrefix,
          activeGeneration: nextGen,
          cryptoFileId: freshSession.stagingNodeId,
          etag: null,
        });
        this.db.enqueueAndDeleteChunksForGeneration(currentExisting.id, prevGen);
        // Deleting the staging node cascade-deletes the upload_sessions row
        this.db.deleteNodeRow(freshSession.stagingNodeId);
        finalNodeId = currentExisting.id;
        overwritten = true;
      } else {
        if (freshOwner.usedBytes + freshSession.expectedSize > freshOwner.quotaBytes) {
          throw new QuotaExceededError();
        }
        if (freshOwnerId !== freshSession.ownerId) {
          this.db.updateNodeMetadata(freshSession.stagingNodeId, {
            ownerId: freshOwnerId,
          });
        }
        this.db.finalizeFileNode(freshSession.stagingNodeId, {
          size: freshSession.expectedSize,
          chunkSize: this.storage.chunkSizeBytes,
          totalChunks: chunkPlan.length,
          mimeType: freshSession.mimeType,
          noncePrefix: freshStaging.noncePrefix,
          activeGeneration: 1,
        });
        this.db.deleteUploadSession(uploadId);
        finalNodeId = freshSession.stagingNodeId;
        overwritten = false;
      }

      this.db.recalculateUserUsage(freshOwnerId);
    });

    if (overwritten) {
      await this.storage.drainPendingDiscordDeletes();
    }

    const finalNode = this.db.getNode(finalNodeId)!;
    return {
      node: toNodeDto(finalNode, { permission: finalPermission }),
      overwritten,
    };
  }

  async abortChunkedUpload(
    actorUserId: string,
    uploadId: string
  ): Promise<{ ok: true; deletedMessages: number; failedMessages: number }> {
    const session = this.db.getUploadSession(uploadId);
    if (!session) {
      throw new FsError(404, "Upload session not found");
    }
    if (session.actorUserId !== actorUserId) {
      throw new FsError(403, "Access denied to upload session");
    }

    this.db.transaction(() => {
      const freshSession = this.db.getUploadSession(uploadId);
      if (!freshSession) {
        return;
      }
      this.db.enqueueSubtreeChunksForDelete(freshSession.stagingNodeId);
      // Deleting the staging node cascade-deletes upload_sessions & chunks
      this.db.deleteNodeRow(freshSession.stagingNodeId);
    });

    const drained = await this.storage.drainPendingDiscordDeletes();
    return {
      ok: true,
      deletedMessages: drained.deleted,
      failedMessages: drained.failed,
    };
  }

  renameNode(actorUserId: string, nodeId: string, rawNewName: string): NodeDto {
    const { node, permission } = this.assertWrite(actorUserId, nodeId);
    if (node.trashedAt !== null) {
      throw new FsError(400, "Cannot rename a trashed item");
    }
    const newName = validateNodeName(rawNewName, node.parentId === null);
    if (newName === node.name) {
      return toNodeDto(node, { permission });
    }
    const conflict = this.db.findActiveChildByName(node.ownerId, node.parentId, newName);
    if (conflict) {
      throw new FsError(409, `An item named '${newName}' already exists here`);
    }
    const updatedMime =
      node.type === "file" ? inferMimeTypeFromName(newName, node.mimeType) : node.mimeType;
    const updated = this.db.updateNodeMetadata(node.id, { name: newName, mimeType: updatedMime })!;
    return toNodeDto(updated, { permission });
  }

  async moveNode(
    actorUserId: string,
    nodeId: string,
    targetParentId: string | null,
    options: {
      newName?: string;
      overwrite?: boolean;
      extraCommitCheck?: (conflict: NodeRecord | null) => void;
    } = {}
  ): Promise<{ node: NodeDto; overwritten: boolean }> {
    const { node, permission } = this.assertWrite(actorUserId, nodeId);
    if (node.trashedAt !== null) {
      throw new FsError(400, "Cannot move a trashed item");
    }

    const { ownerId: targetOwnerId } = this.resolveTargetContainer(actorUserId, targetParentId);
    if (targetOwnerId !== node.ownerId) {
      throw new FsError(403, "Moving items across different owners is not supported; use Copy instead");
    }

    if (node.type === "folder" && targetParentId !== null) {
      const targetAncestors = this.db.getAncestors(targetParentId);
      if (targetAncestors.some((a) => a.id === node.id)) {
        throw new FsError(400, "Cannot move a folder into itself or its subfolder");
      }
    }

    const finalName = options.newName
      ? validateNodeName(options.newName, targetParentId === null)
      : validateNodeName(node.name, targetParentId === null);

    if (node.parentId === targetParentId && node.name === finalName) {
      return { node: toNodeDto(node, { permission }), overwritten: false };
    }

    let overwritten = false;
    let updated!: NodeRecord;

    this.db.transaction(() => {
      // Re-verify inside transaction
      const { node: freshNode } = this.assertWrite(actorUserId, nodeId);
      if (freshNode.trashedAt !== null) {
        throw new FsError(400, "Cannot move a trashed item");
      }
      const { ownerId: freshTargetOwnerId } = this.resolveTargetContainer(actorUserId, targetParentId);
      if (freshTargetOwnerId !== freshNode.ownerId) {
        throw new FsError(403, "Moving items across different owners is not supported; use Copy instead");
      }
      if (freshNode.type === "folder" && targetParentId !== null) {
        const targetAncestors = this.db.getAncestors(targetParentId);
        if (targetAncestors.some((a) => a.id === freshNode.id)) {
          throw new FsError(400, "Cannot move a folder into itself or its subfolder");
        }
      }

      const conflict = this.db.findActiveChildByName(freshTargetOwnerId, targetParentId, finalName);
      if (options.extraCommitCheck) {
        options.extraCommitCheck(conflict && conflict.id !== freshNode.id ? conflict : null);
      }
      if (conflict && conflict.id !== freshNode.id) {
        if (!options.overwrite) {
          throw new FsError(409, `An item named '${finalName}' already exists at destination`);
        }
        const sourceAncestors = this.db.getAncestors(freshNode.id);
        if (sourceAncestors.some((a) => a.id === conflict.id)) {
          throw new FsError(400, "Cannot overwrite an ancestor of the source item");
        }
        this.db.enqueueSubtreeChunksForDelete(conflict.id);
        this.db.deleteNodeRow(conflict.id);
        overwritten = true;
      }

      const updatedMime =
        freshNode.type === "file" ? inferMimeTypeFromName(finalName, freshNode.mimeType) : freshNode.mimeType;
      updated = this.db.updateNodeMetadata(freshNode.id, {
        parentId: targetParentId,
        name: finalName,
        mimeType: updatedMime,
      })!;
      if (overwritten) {
        this.db.recalculateUserUsage(freshNode.ownerId);
      }
    });

    if (overwritten) {
      await this.storage.drainPendingDiscordDeletes();
    }

    return { node: toNodeDto(updated, { permission }), overwritten };
  }

  /**
   * Non-destructive staged COPY:
   * - Rejects identical & overlapping (self/ancestor/descendant) destinations BEFORE touching anything.
   * - Stages the entire copied subtree with status='uploading'.
   * - Inside a single BEGIN IMMEDIATE commit transaction: re-checks permissions & quota,
   *   atomically replaces destination (if overwrite), flips staged subtree to 'ready',
   *   and enqueues old replaced chunks into pending_discord_deletes.
   * - On ANY error, deletes the staged subtree and enqueues/drains all staged Discord chunks.
   */
  async copyNode(
    actorUserId: string,
    nodeId: string,
    targetParentId: string | null,
    options: {
      newName?: string;
      overwrite?: boolean;
      extraCommitCheck?: (conflict: NodeRecord | null) => void;
    } = {}
  ): Promise<{ node: NodeDto; overwritten: boolean }> {
    const { node: source } = this.assertRead(actorUserId, nodeId);
    if (source.trashedAt !== null) {
      throw new FsError(400, "Cannot copy a trashed item");
    }

    const { ownerId: targetOwnerId, permission } = this.resolveTargetContainer(
      actorUserId,
      targetParentId
    );

    if (source.type === "folder" && targetParentId !== null) {
      const targetAncestors = this.db.getAncestors(targetParentId);
      if (targetAncestors.some((a) => a.id === source.id)) {
        throw new FsError(400, "Cannot copy a folder into itself or its subfolder");
      }
    }

    const baseName = options.newName
      ? validateNodeName(options.newName, targetParentId === null)
      : validateNodeName(source.name, targetParentId === null);

    let finalName = baseName;
    const existingConflict = this.db.findActiveChildByName(targetOwnerId, targetParentId, baseName);

    if (existingConflict) {
      if (existingConflict.id === source.id) {
        if (!options.newName && !options.overwrite && targetParentId === source.parentId) {
          finalName = this.generateUniqueName(targetOwnerId, targetParentId, baseName);
        } else {
          throw new FsError(400, "Cannot copy an item onto itself");
        }
      } else if (!options.overwrite) {
        if (!options.newName && targetParentId === source.parentId) {
          finalName = this.generateUniqueName(targetOwnerId, targetParentId, baseName);
        } else {
          throw new FsError(409, `An item named '${baseName}' already exists at destination`);
        }
      } else {
        // Prevent overwriting an ancestor of source!
        const sourceAncestors = this.db.getAncestors(source.id);
        if (sourceAncestors.some((a) => a.id === existingConflict.id)) {
          throw new FsError(400, "Cannot overwrite an ancestor of the source item");
        }
      }
    }

    const subtree = this.db
      .getSubtreeNodes(source.id)
      .filter((n) => n.trashedAt === null && n.status === "ready");
    const totalCopySize = subtree
      .filter((n) => n.type === "file")
      .reduce((acc, n) => acc + n.size, 0);

    const targetOwner = this.db.getUserById(targetOwnerId);
    if (!targetOwner || targetOwner.disabled) {
      throw new FsError(403, "Target owner unavailable");
    }

    const conflictExistingSize =
      existingConflict && options.overwrite && existingConflict.id !== source.id
        ? this.db
            .getSubtreeNodes(existingConflict.id)
            .filter((n) => n.type === "file" && n.status === "ready")
            .reduce((acc, n) => acc + n.size, 0)
        : 0;
    const availableForCopy = Math.max(
      0,
      targetOwner.quotaBytes - (targetOwner.usedBytes - conflictExistingSize)
    );
    if (totalCopySize > availableForCopy) {
      throw new QuotaExceededError();
    }

    // Special fast-path: overwriting an existing file preserves its logical ID & shares,
    // while strictly revalidating source read authorization inside the commit transaction!
    if (
      source.type === "file" &&
      existingConflict &&
      existingConflict.id !== source.id &&
      options.overwrite &&
      existingConflict.type === "file"
    ) {
      const streamed = this.storage.streamFileContent(source, { forWebDav: true });
      const res = await this.overwriteExistingFileStream(actorUserId, existingConflict.id, {
        mimeType: source.mimeType,
        contentLength: source.size,
        stream: streamed.body,
        extraCommitCheck: () => {
          const { node: freshSource } = this.assertRead(actorUserId, source.id);
          if (freshSource.trashedAt !== null) {
            throw new FsError(404, "Source item is no longer available");
          }
          if (options.extraCommitCheck) {
            const freshConflict = this.db.getNode(existingConflict.id);
            options.extraCommitCheck(freshConflict);
          }
        },
      });
      return { node: res.node, overwritten: true };
    }

    // Stage the entire copy tree as status='uploading' (invisible until atomic commit)
    let stagedRootId: string | null = null;
    const remainingBudget = { bytes: availableForCopy };

    try {
      const stagedRoot = await this.stageCopySubtreeRecursive(
        source,
        targetOwnerId,
        targetParentId,
        finalName,
        remainingBudget
      );
      stagedRootId = stagedRoot.id;
    } catch (err) {
      if (stagedRootId) {
        await this.cleanupStagedSubtree(stagedRootId);
      }
      throw err;
    }

    let overwritten = false;
    try {
      this.db.transaction(() => {
        // Re-verify authorization, BOTH ancestry/overlap checks, & quota atomically at commit time!
        const { node: freshSource } = this.assertRead(actorUserId, source.id);
        if (freshSource.trashedAt !== null) {
          throw new FsError(404, "Source item is no longer available");
        }
        this.resolveTargetContainer(actorUserId, targetParentId);

        if (freshSource.type === "folder" && targetParentId !== null) {
          const targetAncestors = this.db.getAncestors(targetParentId);
          if (targetAncestors.some((a) => a.id === freshSource.id)) {
            throw new FsError(400, "Cannot copy a folder into itself or its subfolder");
          }
        }

        const freshOwner = this.db.getUserById(targetOwnerId);
        if (!freshOwner || freshOwner.disabled) {
          throw new FsError(403, "Target owner unavailable");
        }

        const stagedNodes = this.db.getSubtreeNodes(stagedRootId!);
        const stagedTotalBytes = stagedNodes
          .filter((n) => n.type === "file")
          .reduce((acc, n) => acc + n.size, 0);

        const currentConflict = this.db.findActiveChildByName(targetOwnerId, targetParentId, finalName);
        if (options.extraCommitCheck) {
          options.extraCommitCheck(currentConflict);
        }
        let freedBytes = 0;

        if (currentConflict) {
          if (currentConflict.id === freshSource.id) {
            throw new FsError(400, "Cannot copy an item onto itself");
          }
          if (!options.overwrite) {
            throw new FsError(409, `An item named '${finalName}' already exists at destination`);
          }
          const sourceAncestors = this.db.getAncestors(freshSource.id);
          if (sourceAncestors.some((a) => a.id === currentConflict.id)) {
            throw new FsError(400, "Cannot overwrite an ancestor of the source item");
          }
          const conflictSubtree = this.db.getSubtreeNodes(currentConflict.id);
          freedBytes = conflictSubtree
            .filter((n) => n.type === "file" && n.status === "ready")
            .reduce((acc, n) => acc + n.size, 0);

          if (freshOwner.usedBytes - freedBytes + stagedTotalBytes > freshOwner.quotaBytes) {
            throw new QuotaExceededError();
          }

          this.db.enqueueSubtreeChunksForDelete(currentConflict.id);
          this.db.deleteNodeRow(currentConflict.id);
          overwritten = true;
        } else if (freshOwner.usedBytes + stagedTotalBytes > freshOwner.quotaBytes) {
          throw new QuotaExceededError();
        }

        this.db.markSubtreeReady(stagedRootId!);
        this.db.recalculateUserUsage(targetOwnerId);
      });
    } catch (err) {
      await this.cleanupStagedSubtree(stagedRootId!);
      throw err;
    }

    if (overwritten) {
      await this.storage.drainPendingDiscordDeletes();
    }

    const finalRoot = this.db.getNode(stagedRootId!)!;
    return { node: toNodeDto(finalRoot, { permission }), overwritten };
  }

  private async cleanupStagedSubtree(stagedRootId: string): Promise<void> {
    this.db.transaction(() => {
      this.db.enqueueSubtreeChunksForDelete(stagedRootId);
      this.db.deleteNodeRow(stagedRootId);
    });
    await this.storage.drainPendingDiscordDeletes();
  }

  private async stageCopySubtreeRecursive(
    source: NodeRecord,
    targetOwnerId: string,
    targetParentId: string | null,
    targetName: string,
    remainingBudget: { bytes: number }
  ): Promise<NodeRecord> {
    if (source.type === "folder") {
      const stagedFolder = this.db.createNode({
        ownerId: targetOwnerId,
        parentId: targetParentId,
        name: targetName,
        type: "folder",
        status: "uploading",
      });
      try {
        const children = this.db.listChildren(source.ownerId, source.id);
        for (const child of children) {
          await this.stageCopySubtreeRecursive(
            child,
            targetOwnerId,
            stagedFolder.id,
            child.name,
            remainingBudget
          );
        }
        return stagedFolder;
      } catch (err) {
        await this.cleanupStagedSubtree(stagedFolder.id);
        throw err;
      }
    }

    const newId = crypto.randomUUID();
    const noncePrefixBytes = generateNoncePrefix();
    const noncePrefix = encodeBase64Url(noncePrefixBytes);

    this.db.createNode({
      id: newId,
      ownerId: targetOwnerId,
      parentId: targetParentId,
      name: targetName,
      type: "file",
      mimeType: source.mimeType,
      noncePrefix,
      activeGeneration: 1,
      status: "uploading",
    });

    try {
      const copyRes = await this.storage.copyFileContent({
        sourceNode: source,
        targetNodeId: newId,
        targetGeneration: 1,
        targetOwnerId,
        targetNoncePrefix: noncePrefixBytes,
        availableQuotaBytes: remainingBudget.bytes,
      });
      remainingBudget.bytes = Math.max(0, remainingBudget.bytes - copyRes.totalSize);
      this.db.updateStagingFileMetadata(newId, {
        size: copyRes.totalSize,
        chunkSize: copyRes.chunkSizeCeiling,
        totalChunks: copyRes.totalChunks,
        etag: copyRes.md5Hex,
      });
      return this.db.getNode(newId)!;
    } catch (err) {
      await this.cleanupStagedSubtree(newId);
      throw err;
    }
  }

  trashNode(actorUserId: string, nodeId: string): NodeDto {
    const { node, permission } = this.assertWrite(actorUserId, nodeId);
    if (node.trashedAt !== null) {
      return toNodeDto(node, { permission });
    }
    const now = new Date().toISOString();
    const batchId = crypto.randomUUID();
    this.db.markSubtreeTrashed(node.id, now, batchId);
    return toNodeDto(this.db.getNode(node.id)!, { permission });
  }

  restoreNode(userId: string, nodeId: string): NodeDto {
    const node = this.assertOwner(userId, nodeId, true);
    if (node.trashedAt === null) {
      return toNodeDto(node, { permission: "owner" });
    }

    let targetParentId = node.parentId;
    if (targetParentId !== null) {
      const parent = this.db.getNode(targetParentId);
      if (!parent || parent.trashedAt !== null) {
        targetParentId = null;
      }
    }

    this.db.transaction(() => {
      const fresh = this.assertOwner(userId, nodeId, true);
      let finalName = fresh.name;
      const conflict = this.db.findActiveChildByName(userId, targetParentId, finalName);
      if (conflict && conflict.id !== fresh.id) {
        finalName = this.generateUniqueName(userId, targetParentId, finalName);
      }
      this.db.updateNodeMetadata(fresh.id, { parentId: targetParentId, name: finalName });
      // Restore ONLY descendants belonging to the same trash batch so independently trashed children stay in trash!
      this.db.restoreSubtreeByBatch(fresh.id, fresh.trashBatchId);
    });

    return toNodeDto(this.db.getNode(node.id)!, { permission: "owner" });
  }

  async permanentlyDeleteNode(
    userId: string,
    nodeId: string
  ): Promise<{ deletedMessages: number; failedMessages: number }> {
    const node = this.assertOwner(userId, nodeId, true);
    return this.permanentlyDeleteNodeInternal(node);
  }

  async permanentlyDeleteNodeInternal(
    node: NodeRecord
  ): Promise<{ deletedMessages: number; failedMessages: number }> {
    this.db.transaction(() => {
      this.db.enqueueSubtreeChunksForDelete(node.id);
      this.db.deleteNodeRow(node.id);
      this.db.recalculateUserUsage(node.ownerId);
    });

    const drained = await this.storage.drainPendingDiscordDeletes();
    return {
      deletedMessages: drained.deleted,
      failedMessages: drained.failed,
    };
  }

  async emptyTrash(userId: string): Promise<{ deletedNodes: number; deletedMessages: number; failedMessages: number }> {
    const roots = this.db.listTrashedRoots(userId);
    let deletedMessages = 0;
    let failedMessages = 0;
    for (const root of roots) {
      // Re-fetch in case a prior parent deletion already cascaded this row
      const fresh = this.db.getNode(root.id);
      if (!fresh) continue;
      const res = await this.permanentlyDeleteNodeInternal(fresh);
      deletedMessages += res.deletedMessages;
      failedMessages += res.failedMessages;
    }
    return {
      deletedNodes: roots.length,
      deletedMessages,
      failedMessages,
    };
  }

  // --- S3 Unified Bucket <-> Drive Operations ---

  listS3Buckets(ownerId: string): NodeRecord[] {
    return this.db
      .listChildren(ownerId, null)
      .filter((n) => n.type === "folder" && isValidS3BucketName(n.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  getS3Bucket(ownerId: string, bucketName: string): NodeRecord | null {
    if (!isValidS3BucketName(bucketName)) {
      return null;
    }
    const node = this.db.findActiveChildByName(ownerId, null, bucketName);
    return node && node.type === "folder" ? node : null;
  }

  createS3Bucket(ownerId: string, bucketName: string): NodeRecord {
    if (!isValidS3BucketName(bucketName)) {
      throw new FsError(400, "InvalidBucketName");
    }
    const existing = this.db.findActiveChildByName(ownerId, null, bucketName);
    if (existing) {
      throw new FsError(
        409,
        existing.type === "folder" ? "BucketAlreadyOwnedByYou" : "BucketAlreadyExists"
      );
    }
    try {
      return this.db.createNode({
        ownerId,
        parentId: null,
        name: bucketName,
        type: "folder",
        status: "ready",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("UNIQUE")) {
        throw new FsError(409, "BucketAlreadyOwnedByYou");
      }
      throw err;
    }
  }

  deleteS3Bucket(ownerId: string, bucketName: string): void {
    this.db.transaction(() => {
      const bucket = this.getS3Bucket(ownerId, bucketName);
      if (!bucket) {
        throw new FsError(404, "NoSuchBucket");
      }
      if (this.db.hasAnyActiveFilesUnderFolder(ownerId, bucket.id)) {
        throw new FsError(409, "BucketNotEmpty");
      }
      // Enqueue any trashed descendant chunks (if any existed) so Discord messages are never leaked
      this.db.enqueueSubtreeChunksForDelete(bucket.id);
      this.db.deleteNodeRow(bucket.id);
      this.db.recalculateUserUsage(ownerId);
    });
  }

  ensureS3FolderPath(ownerId: string, bucketFolderId: string, folderSegments: string[]): string {
    let currentParentId = bucketFolderId;
    for (const seg of folderSegments) {
      const existing = this.db.findActiveChildByName(ownerId, currentParentId, seg);
      if (existing) {
        if (existing.type !== "folder") {
          throw new FsError(409, `Path segment '${seg}' conflicts with an existing file`);
        }
        currentParentId = existing.id;
        continue;
      }
      try {
        const created = this.db.createNode({
          ownerId,
          parentId: currentParentId,
          name: seg,
          type: "folder",
          status: "ready",
        });
        currentParentId = created.id;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("UNIQUE")) {
          const raced = this.db.findActiveChildByName(ownerId, currentParentId, seg);
          if (raced && raced.type === "folder") {
            currentParentId = raced.id;
            continue;
          }
        }
        throw err;
      }
    }
    return currentParentId;
  }

  resolveS3Object(ownerId: string, bucketFolderId: string, key: string): NodeRecord | null {
    let parsed: { folderSegments: string[]; fileName: string };
    try {
      parsed = splitAndValidateS3Key(key);
    } catch {
      return null;
    }
    let currentParentId = bucketFolderId;
    for (const seg of parsed.folderSegments) {
      const child = this.db.findActiveChildByName(ownerId, currentParentId, seg);
      if (!child || child.type !== "folder") {
        return null;
      }
      currentParentId = child.id;
    }
    const fileNode = this.db.findActiveChildByName(ownerId, currentParentId, parsed.fileName);
    return fileNode && fileNode.type === "file" ? fileNode : null;
  }

  listS3BucketObjects(
    ownerId: string,
    bucketFolderId: string
  ): Array<{ key: string; node: NodeRecord }> {
    return this.db.listActiveFilesUnderFolder(ownerId, bucketFolderId);
  }

  async putS3ObjectStream(
    ownerId: string,
    bucketFolderId: string,
    key: string,
    mimeType: string,
    stream: ReadableStream<Uint8Array> | null,
    expectedMd5Hex?: string,
    signal?: AbortSignal
  ): Promise<{ node: NodeRecord; etag: string }> {
    const cancelStream = async (): Promise<void> => {
      await stream?.cancel().catch(() => {});
    };

    let parsed: { folderSegments: string[]; fileName: string };
    try {
      parsed = splitAndValidateS3Key(key);
    } catch (err) {
      await cancelStream();
      throw err;
    }

    const bucket = this.db.getNode(bucketFolderId);
    if (
      !bucket ||
      bucket.ownerId !== ownerId ||
      bucket.type !== "folder" ||
      bucket.trashedAt !== null ||
      bucket.status !== "ready"
    ) {
      await cancelStream();
      throw new FsError(404, "NoSuchBucket");
    }

    const owner = this.db.getUserById(ownerId);
    if (!owner || owner.disabled) {
      await cancelStream();
      throw new FsError(403, "Owner account is unavailable");
    }

    // Read-only pre-flight traversal for path conflicts and quota reclaim calculation
    let existingSize = 0;
    let cursorId: string | null = bucketFolderId;
    for (const seg of parsed.folderSegments) {
      const child = this.db.findActiveChildByName(ownerId, cursorId, seg);
      if (!child) {
        cursorId = null;
        break;
      }
      if (child.type !== "folder") {
        await cancelStream();
        throw new FsError(409, `Path segment '${seg}' conflicts with an existing file`);
      }
      cursorId = child.id;
    }
    if (cursorId !== null) {
      const targetExisting = this.db.findActiveChildByName(ownerId, cursorId, parsed.fileName);
      if (targetExisting) {
        if (targetExisting.type !== "file") {
          await cancelStream();
          throw new FsError(409, `Cannot overwrite folder '${parsed.fileName}' with a file`);
        }
        existingSize = targetExisting.size;
      }
    }

    const effectiveMime =
      mimeType &&
      mimeType.trim() !== "" &&
      mimeType.trim().toLowerCase() !== "application/octet-stream"
        ? mimeType.trim().toLowerCase()
        : inferMimeTypeFromName(parsed.fileName);

    const availableQuotaBytes = Math.max(0, owner.quotaBytes - (owner.usedBytes - existingSize));
    const stagingNodeId = crypto.randomUUID();
    const noncePrefixBytes = generateNoncePrefix();
    const noncePrefix = encodeBase64Url(noncePrefixBytes);

    this.db.createNode({
      id: stagingNodeId,
      ownerId,
      parentId: null,
      name: `.s3put-${stagingNodeId}`,
      type: "file",
      mimeType: effectiveMime,
      size: 0,
      chunkSize: 0,
      totalChunks: 0,
      noncePrefix,
      activeGeneration: 1,
      status: "uploading",
    });

    let uploadRes;
    try {
      uploadRes = await this.storage.uploadStreamToNode({
        nodeId: stagingNodeId,
        cryptoFileId: stagingNodeId,
        generation: 1,
        ownerId,
        noncePrefix: noncePrefixBytes,
        stream,
        availableQuotaBytes,
        signal,
      });
    } catch (err) {
      this.db.deleteNodeRow(stagingNodeId);
      throw err;
    }

    if (expectedMd5Hex !== undefined && expectedMd5Hex !== null && expectedMd5Hex.trim() !== "") {
      const normalizedExpected = expectedMd5Hex.trim().toLowerCase();
      if (uploadRes.md5Hex.toLowerCase() !== normalizedExpected) {
        this.db.transaction(() => {
          this.db.enqueueSubtreeChunksForDelete(stagingNodeId);
          this.db.deleteNodeRow(stagingNodeId);
        });
        await this.storage.drainPendingDiscordDeletes();
        throw new FsError(400, "BadDigest");
      }
    }

    let finalNodeId: string = stagingNodeId;
    let overwritten = false;
    try {
      this.db.transaction(() => {
        const freshBucket = this.db.getNode(bucketFolderId);
        if (
          !freshBucket ||
          freshBucket.ownerId !== ownerId ||
          freshBucket.type !== "folder" ||
          freshBucket.trashedAt !== null ||
          freshBucket.status !== "ready"
        ) {
          throw new FsError(404, "NoSuchBucket");
        }
        const freshOwner = this.db.getUserById(ownerId);
        if (!freshOwner || freshOwner.disabled) {
          throw new FsError(403, "Owner account is unavailable");
        }

        const parentFolderId = this.ensureS3FolderPath(
          ownerId,
          bucketFolderId,
          parsed.folderSegments
        );
        const currentExisting = this.db.findActiveChildByName(
          ownerId,
          parentFolderId,
          parsed.fileName
        );

        if (currentExisting) {
          if (currentExisting.type !== "file") {
            throw new FsError(409, `Cannot overwrite folder '${parsed.fileName}' with a file`);
          }
          const effectiveUsed = freshOwner.usedBytes - currentExisting.size + uploadRes.totalSize;
          if (effectiveUsed > freshOwner.quotaBytes) {
            throw new QuotaExceededError();
          }
          const prevGen = currentExisting.activeGeneration;
          const nextGen = this.db.reserveNextGenerationInTx(currentExisting.id);
          this.db.reassignStagingChunksToNode(stagingNodeId, currentExisting.id, nextGen);
          this.db.finalizeFileNode(currentExisting.id, {
            size: uploadRes.totalSize,
            chunkSize: uploadRes.chunkSizeCeiling,
            totalChunks: uploadRes.totalChunks,
            mimeType: effectiveMime,
            noncePrefix,
            activeGeneration: nextGen,
            cryptoFileId: stagingNodeId,
            etag: uploadRes.md5Hex,
          });
          this.db.enqueueAndDeleteChunksForGeneration(currentExisting.id, prevGen);
          this.db.deleteNodeRow(stagingNodeId);
          finalNodeId = currentExisting.id;
          overwritten = true;
        } else {
          if (freshOwner.usedBytes + uploadRes.totalSize > freshOwner.quotaBytes) {
            throw new QuotaExceededError();
          }
          this.db.updateNodeMetadata(stagingNodeId, {
            parentId: parentFolderId,
            name: parsed.fileName,
            mimeType: effectiveMime,
          });
          this.db.finalizeFileNode(stagingNodeId, {
            size: uploadRes.totalSize,
            chunkSize: uploadRes.chunkSizeCeiling,
            totalChunks: uploadRes.totalChunks,
            mimeType: effectiveMime,
            noncePrefix,
            activeGeneration: 1,
            etag: uploadRes.md5Hex,
          });
          finalNodeId = stagingNodeId;
        }

        this.db.recalculateUserUsage(ownerId);
      });
    } catch (err) {
      this.db.transaction(() => {
        this.db.enqueueSubtreeChunksForDelete(stagingNodeId);
        this.db.deleteNodeRow(stagingNodeId);
      });
      await this.storage.drainPendingDiscordDeletes();
      throw err;
    }

    if (overwritten) {
      await this.storage.drainPendingDiscordDeletes();
    }

    const finalNode = this.db.getNode(finalNodeId)!;
    return { node: finalNode, etag: uploadRes.md5Hex };
  }

  async copyS3Object(
    ownerId: string,
    srcBucketId: string,
    srcKey: string,
    dstBucketId: string,
    dstKey: string,
    options?: { mimeType?: string; metadataDirective?: "COPY" | "REPLACE" }
  ): Promise<{ node: NodeRecord; etag: string }> {
    const srcNode = this.resolveS3Object(ownerId, srcBucketId, srcKey);
    if (!srcNode) {
      throw new FsError(404, "NoSuchKey");
    }

    const dstBucket = this.db.getNode(dstBucketId);
    if (
      !dstBucket ||
      dstBucket.ownerId !== ownerId ||
      dstBucket.type !== "folder" ||
      dstBucket.trashedAt !== null ||
      dstBucket.status !== "ready"
    ) {
      throw new FsError(404, "NoSuchBucket");
    }

    splitAndValidateS3Key(dstKey);

    const targetMimeType =
      options?.metadataDirective === "REPLACE" && options.mimeType && options.mimeType.trim() !== ""
        ? options.mimeType.trim().toLowerCase()
        : srcNode.mimeType;

    // Self-copy with MetadataDirective=REPLACE updates metadata in place without re-uploading chunks
    if (
      srcBucketId === dstBucketId &&
      srcKey === dstKey &&
      options?.metadataDirective === "REPLACE"
    ) {
      const updated = this.db.updateNodeMetadata(srcNode.id, { mimeType: targetMimeType })!;
      const fallbackEtag = `${updated.id}-g${updated.activeGeneration}-${updated.size}-${Date.parse(updated.updatedAt) || 0}`;
      return { node: updated, etag: updated.etag ?? fallbackEtag };
    }

    const streamed = this.storage.streamFileContent(srcNode, { forWebDav: true });
    return this.putS3ObjectStream(ownerId, dstBucketId, dstKey, targetMimeType, streamed.body);
  }

  async hardDeleteS3Object(
    ownerId: string,
    bucketFolderId: string,
    key: string,
    options?: { deferDrain?: boolean }
  ): Promise<boolean> {
    const node = this.resolveS3Object(ownerId, bucketFolderId, key);
    if (!node) {
      return false;
    }

    let deleted = false;
    this.db.transaction(() => {
      const fresh = this.db.getNode(node.id);
      if (!fresh || fresh.ownerId !== ownerId || fresh.trashedAt !== null || fresh.type !== "file") {
        return;
      }
      const initialParentId = fresh.parentId;
      this.db.enqueueSubtreeChunksForDelete(fresh.id);
      this.db.deleteNodeRow(fresh.id);

      // Prune empty intermediate folders inside the bucket (never crossing bucketFolderId,
      // and never cascading folders that still hold trashed or uploading rows).
      let cursorParentId = initialParentId;
      while (cursorParentId && cursorParentId !== bucketFolderId) {
        const parentNode = this.db.getNode(cursorParentId);
        if (
          !parentNode ||
          parentNode.ownerId !== ownerId ||
          parentNode.type !== "folder" ||
          parentNode.trashedAt !== null
        ) {
          break;
        }
        if (this.db.countAllDirectChildren(parentNode.id) > 0) {
          break;
        }
        const nextParentId = parentNode.parentId;
        this.db.deleteNodeRow(parentNode.id);
        cursorParentId = nextParentId;
      }

      this.db.recalculateUserUsage(ownerId);
      deleted = true;
    });

    if (deleted && !options?.deferDrain) {
      await this.storage.drainPendingDiscordDeletes();
    }
    return deleted;
  }

  private generateUniqueName(ownerId: string, parentId: string | null, originalName: string): string {
    const dotIdx = originalName.lastIndexOf(".");
    const hasExt = dotIdx > 0;
    const stem = hasExt ? originalName.slice(0, dotIdx) : originalName;
    const ext = hasExt ? originalName.slice(dotIdx) : "";
    for (let i = 1; i <= 999; i++) {
      const candidate = `${stem} (${i})${ext}`;
      if (!this.db.findActiveChildByName(ownerId, parentId, candidate)) {
        return candidate;
      }
    }
    return `${stem}-${Date.now()}${ext}`;
  }
}
