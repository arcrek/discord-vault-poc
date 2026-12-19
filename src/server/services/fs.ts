import crypto from "node:crypto";
import { encodeBase64Url, inferMimeTypeFromName } from "../../shared/crypto.js";
import type {
  BreadcrumbItem,
  EffectivePermission,
  FolderTreeItem,
  ListNodesResponse,
  NodeDto,
} from "../../shared/types.js";
import { generateNoncePrefix } from "../crypto.js";
import type { NodeRecord, VaultDb } from "../db.js";
import { toNodeDto } from "../db.js";
import { QuotaExceededError, StorageService } from "./storage.js";

const MAX_NAME_LENGTH = 255;
export const VIRTUAL_SHARED_DIR_NAME = "_Shared";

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
      // For shared folders, only expose ancestors from the shared root downward (never leak private parent names!)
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

  async uploadFileStream(
    actorUserId: string,
    input: {
      parentId: string | null;
      name: string;
      mimeType?: string;
      contentLength?: number | null;
      stream: ReadableStream<Uint8Array> | null;
      overwrite?: boolean;
    }
  ): Promise<{ node: NodeDto; overwritten: boolean }> {
    const { ownerId, permission } = this.resolveTargetContainer(actorUserId, input.parentId);
    const name = validateNodeName(input.name, input.parentId === null);
    const mimeType =
      input.mimeType && input.mimeType.trim() !== "" && input.mimeType !== "application/octet-stream"
        ? input.mimeType.trim().toLowerCase()
        : inferMimeTypeFromName(name);

    const existing = this.db.findActiveChildByName(ownerId, input.parentId, name);
    if (existing) {
      if (!input.overwrite) {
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

    const freedByOverwrite = existing ? existing.size : 0;
    const availableQuotaBytes = Math.max(0, owner.quotaBytes - (owner.usedBytes - freedByOverwrite));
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

    // Create staging node with status='uploading' (unique index only applies to status='ready')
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
      status: "uploading",
    });

    let uploadRes;
    try {
      uploadRes = await this.storage.uploadStreamToNode({
        nodeId,
        ownerId,
        noncePrefix: noncePrefixBytes,
        stream: input.stream,
        availableQuotaBytes,
      });
    } catch (err) {
      this.db.deleteNodeRow(nodeId);
      throw err;
    }

    // Re-check quota and finalize atomically inside a SQLite transaction
    let oldChunksToDelete: ReturnType<VaultDb["listChunks"]> = [];
    let overwritten = false;

    try {
      this.db.transaction(() => {
        const freshOwner = this.db.getUserById(ownerId);
        if (!freshOwner) {
          throw new FsError(404, "Owner not found");
        }
        const currentExisting = this.db.findActiveChildByName(ownerId, input.parentId, name);
        if (currentExisting) {
          if (!input.overwrite || currentExisting.type !== "file") {
            throw new FsError(409, `An item named '${name}' already exists`);
          }
          const effectiveUsed = freshOwner.usedBytes - currentExisting.size + uploadRes.totalSize;
          if (effectiveUsed > freshOwner.quotaBytes) {
            throw new QuotaExceededError();
          }
          oldChunksToDelete = this.db.listChunks(currentExisting.id);
          // Preserve shares/public links? Wait: replacing file deletes old node row; move shares/links to new nodeId!
          this.db.deleteNodeRow(currentExisting.id);
          overwritten = true;
        } else {
          if (freshOwner.usedBytes + uploadRes.totalSize > freshOwner.quotaBytes) {
            throw new QuotaExceededError();
          }
        }

        this.db.finalizeFileNode(nodeId, {
          size: uploadRes.totalSize,
          chunkSize: uploadRes.chunkSizeCeiling,
          totalChunks: uploadRes.totalChunks,
          mimeType,
        });
        this.db.recalculateUserUsage(ownerId);
      });
    } catch (err) {
      const stagedChunks = this.db.listChunks(nodeId);
      await this.storage.deleteChunksOnDiscord(stagedChunks);
      this.db.deleteNodeRow(nodeId);
      throw err;
    }

    if (oldChunksToDelete.length > 0) {
      await this.storage.deleteChunksOnDiscord(oldChunksToDelete);
    }

    const finalNode = this.db.getNode(nodeId)!;
    return {
      node: toNodeDto(finalNode, { permission }),
      overwritten,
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
    options: { newName?: string; overwrite?: boolean } = {}
  ): Promise<{ node: NodeDto; overwritten: boolean }> {
    const { node, permission } = this.assertWrite(actorUserId, nodeId);
    if (node.trashedAt !== null) {
      throw new FsError(400, "Cannot move a trashed item");
    }

    const { ownerId: targetOwnerId } = this.resolveTargetContainer(actorUserId, targetParentId);
    if (targetOwnerId !== node.ownerId) {
      throw new FsError(403, "Moving items across different owners is not supported; use Copy instead");
    }

    // Cycle check: cannot move a folder into itself or any descendant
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

    const conflict = this.db.findActiveChildByName(targetOwnerId, targetParentId, finalName);
    let overwritten = false;
    if (conflict && conflict.id !== node.id) {
      if (!options.overwrite) {
        throw new FsError(409, `An item named '${finalName}' already exists at destination`);
      }
      await this.permanentlyDeleteNodeInternal(conflict);
      overwritten = true;
    }

    const updatedMime =
      node.type === "file" ? inferMimeTypeFromName(finalName, node.mimeType) : node.mimeType;
    const updated = this.db.updateNodeMetadata(node.id, {
      parentId: targetParentId,
      name: finalName,
      mimeType: updatedMime,
    })!;
    return { node: toNodeDto(updated, { permission }), overwritten };
  }

  async copyNode(
    actorUserId: string,
    nodeId: string,
    targetParentId: string | null,
    options: { newName?: string; overwrite?: boolean } = {}
  ): Promise<{ node: NodeDto; overwritten: boolean }> {
    const { node: source } = this.assertRead(actorUserId, nodeId);
    if (source.trashedAt !== null) {
      throw new FsError(400, "Cannot copy a trashed item");
    }

    const { ownerId: targetOwnerId, permission } = this.resolveTargetContainer(
      actorUserId,
      targetParentId
    );

    // Prevent copying a folder into itself or its own descendant
    if (source.type === "folder" && targetParentId !== null) {
      const targetAncestors = this.db.getAncestors(targetParentId);
      if (targetAncestors.some((a) => a.id === source.id)) {
        throw new FsError(400, "Cannot copy a folder into itself or its subfolder");
      }
    }

    const baseName = options.newName
      ? validateNodeName(options.newName, targetParentId === null)
      : validateNodeName(source.name, targetParentId === null);

    let conflict = this.db.findActiveChildByName(targetOwnerId, targetParentId, baseName);
    let finalName = baseName;
    let overwritten = false;

    if (conflict) {
      if (options.overwrite) {
        await this.permanentlyDeleteNodeInternal(conflict);
        overwritten = true;
      } else if (!options.newName && targetParentId === source.parentId) {
        // Generate "name (copy)" when copying inside same folder from UI
        finalName = this.generateUniqueName(targetOwnerId, targetParentId, baseName);
      } else {
        throw new FsError(409, `An item named '${baseName}' already exists at destination`);
      }
    }

    // Calculate total size needed and check quota upfront
    const subtree = this.db.getSubtreeNodes(source.id).filter((n) => n.trashedAt === null && n.status === "ready");
    const totalCopySize = subtree
      .filter((n) => n.type === "file")
      .reduce((acc, n) => acc + n.size, 0);

    const targetOwner = this.db.getUserById(targetOwnerId);
    if (!targetOwner || targetOwner.disabled) {
      throw new FsError(403, "Target owner unavailable");
    }
    if (targetOwner.usedBytes + totalCopySize > targetOwner.quotaBytes) {
      throw new QuotaExceededError();
    }

    const copiedRoot = await this.copySubtreeRecursive(source, targetOwnerId, targetParentId, finalName);
    this.db.recalculateUserUsage(targetOwnerId);
    return { node: toNodeDto(copiedRoot, { permission }), overwritten };
  }

  private async copySubtreeRecursive(
    source: NodeRecord,
    targetOwnerId: string,
    targetParentId: string | null,
    targetName: string
  ): Promise<NodeRecord> {
    if (source.type === "folder") {
      const newFolder = this.db.createNode({
        ownerId: targetOwnerId,
        parentId: targetParentId,
        name: targetName,
        type: "folder",
        status: "ready",
      });
      const children = this.db.listChildren(source.ownerId, source.id);
      for (const child of children) {
        await this.copySubtreeRecursive(child, targetOwnerId, newFolder.id, child.name);
      }
      return newFolder;
    }

    const owner = this.db.getUserById(targetOwnerId)!;
    const available = Math.max(0, owner.quotaBytes - owner.usedBytes);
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
      status: "uploading",
    });

    try {
      const copyRes = await this.storage.copyFileContent({
        sourceNode: source,
        targetNodeId: newId,
        targetOwnerId,
        targetNoncePrefix: noncePrefixBytes,
        availableQuotaBytes: available,
      });
      this.db.finalizeFileNode(newId, {
        size: copyRes.totalSize,
        chunkSize: copyRes.chunkSizeCeiling,
        totalChunks: copyRes.totalChunks,
        mimeType: source.mimeType,
      });
      this.db.recalculateUserUsage(targetOwnerId);
      return this.db.getNode(newId)!;
    } catch (err) {
      this.db.deleteNodeRow(newId);
      throw err;
    }
  }

  trashNode(actorUserId: string, nodeId: string): NodeDto {
    const { node, permission } = this.assertWrite(actorUserId, nodeId);
    if (node.trashedAt !== null) {
      return toNodeDto(node, { permission });
    }
    const now = new Date().toISOString();
    this.db.markSubtreeTrashed(node.id, now);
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

    let finalName = node.name;
    const conflict = this.db.findActiveChildByName(userId, targetParentId, finalName);
    if (conflict && conflict.id !== node.id) {
      finalName = this.generateUniqueName(userId, targetParentId, finalName);
    }

    this.db.transaction(() => {
      this.db.updateNodeMetadata(node.id, { parentId: targetParentId, name: finalName });
      this.db.markSubtreeTrashed(node.id, null);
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
    const subtree = this.db.getSubtreeNodes(node.id);
    const fileIds = subtree.filter((n) => n.type === "file").map((n) => n.id);
    const chunks = this.db.listChunksForNodes(fileIds);
    const discordResult = await this.storage.deleteChunksOnDiscord(chunks);

    this.db.deleteNodeRow(node.id);
    this.db.recalculateUserUsage(node.ownerId);

    return {
      deletedMessages: discordResult.deleted,
      failedMessages: discordResult.failed,
    };
  }

  async emptyTrash(userId: string): Promise<{ deletedNodes: number; deletedMessages: number; failedMessages: number }> {
    const roots = this.db.listTrashedRoots(userId);
    let deletedMessages = 0;
    let failedMessages = 0;
    for (const root of roots) {
      const res = await this.permanentlyDeleteNodeInternal(root);
      deletedMessages += res.deletedMessages;
      failedMessages += res.failedMessages;
    }
    return {
      deletedNodes: roots.length,
      deletedMessages,
      failedMessages,
    };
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
