import crypto from "node:crypto";
import { encodeBase64Url, inferMimeTypeFromName } from "../../shared/crypto.js";
import { generateNoncePrefix } from "../crypto.js";
import type {
  NodeRecord,
  S3MultipartPartRecord,
  S3MultipartUploadRecord,
  VaultDb,
} from "../db.js";
import { FsError, FsService, splitAndValidateS3Key } from "./fs.js";
import { QuotaExceededError, StorageService, type StreamUploadResult } from "./storage.js";

export const DEFAULT_S3_MIN_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB (AWS S3 spec)
export const MAX_S3_PART_NUMBER = 10_000;

export interface S3MultipartServiceOptions {
  minPartSizeBytes?: number;
}

export interface CompleteMultipartPartInput {
  partNumber: number;
  etag: string;
}

function normalizeEtag(raw: string): string {
  return raw.trim().replace(/^"+|"+$/g, "").toLowerCase();
}

export class S3MultipartService {
  private readonly db: VaultDb;
  private readonly fs: FsService;
  private readonly storage: StorageService;
  private readonly minPartSizeBytes: number;

  constructor(
    db: VaultDb,
    fs: FsService,
    storage: StorageService,
    options: S3MultipartServiceOptions = {}
  ) {
    this.db = db;
    this.fs = fs;
    this.storage = storage;
    this.minPartSizeBytes = options.minPartSizeBytes ?? DEFAULT_S3_MIN_PART_SIZE_BYTES;
  }

  private assertOwnedUpload(
    ownerId: string,
    bucketName: string,
    key: string,
    uploadId: string
  ): S3MultipartUploadRecord {
    const upload = this.db.getS3MultipartUpload(uploadId);
    if (
      !upload ||
      upload.userId !== ownerId ||
      upload.bucketName !== bucketName ||
      upload.objectKey !== key
    ) {
      throw new FsError(404, "NoSuchUpload");
    }
    return upload;
  }

  createUpload(
    ownerId: string,
    bucketName: string,
    key: string,
    mimeType?: string
  ): S3MultipartUploadRecord {
    const bucket = this.fs.getS3Bucket(ownerId, bucketName);
    if (!bucket) {
      throw new FsError(404, "NoSuchBucket");
    }
    const { fileName } = splitAndValidateS3Key(key);

    const owner = this.db.getUserById(ownerId);
    if (!owner || owner.disabled) {
      throw new FsError(403, "Owner account is unavailable");
    }

    const effectiveMime =
      mimeType &&
      mimeType.trim() !== "" &&
      mimeType.trim().toLowerCase() !== "application/octet-stream"
        ? mimeType.trim().toLowerCase()
        : inferMimeTypeFromName(fileName);

    return this.db.createS3MultipartUpload({
      userId: ownerId,
      bucketName,
      objectKey: key,
      mimeType: effectiveMime,
    });
  }

  async uploadPart(
    ownerId: string,
    bucketName: string,
    key: string,
    uploadId: string,
    partNumber: number,
    stream: ReadableStream<Uint8Array> | null,
    expectedMd5Hex?: string,
    signal?: AbortSignal
  ): Promise<{ etag: string; size: number }> {
    const cancelStream = async (): Promise<void> => {
      await stream?.cancel().catch(() => {});
    };

    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_S3_PART_NUMBER) {
      await cancelStream();
      throw new FsError(400, "InvalidArgument");
    }

    try {
      this.assertOwnedUpload(ownerId, bucketName, key, uploadId);
    } catch (err) {
      await cancelStream();
      throw err;
    }

    const bucket = this.fs.getS3Bucket(ownerId, bucketName);
    if (!bucket) {
      await cancelStream();
      throw new FsError(404, "NoSuchBucket");
    }

    const owner = this.db.getUserById(ownerId);
    if (!owner || owner.disabled) {
      await cancelStream();
      throw new FsError(403, "Owner account is unavailable");
    }

    const existingParts = this.db.listS3MultipartParts(uploadId);
    const otherPartsBytes = existingParts
      .filter((p) => p.partNumber !== partNumber)
      .reduce((acc, p) => acc + p.size, 0);
    const existingTarget = this.fs.resolveS3Object(ownerId, bucket.id, key);
    const reclaimableBytes = existingTarget ? existingTarget.size : 0;
    const availableQuotaBytes = Math.max(
      0,
      owner.quotaBytes - (owner.usedBytes - reclaimableBytes + otherPartsBytes)
    );

    const stagingNodeId = crypto.randomUUID();
    const noncePrefixBytes = generateNoncePrefix();
    const noncePrefix = encodeBase64Url(noncePrefixBytes);

    this.db.createNode({
      id: stagingNodeId,
      ownerId,
      parentId: null,
      name: `.s3mp-${uploadId}-part-${partNumber}`,
      type: "file",
      mimeType: "application/octet-stream",
      size: 0,
      chunkSize: 0,
      totalChunks: 0,
      noncePrefix,
      activeGeneration: 1,
      status: "uploading",
    });

    let uploadRes: StreamUploadResult;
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

    let uploadGone = false;
    try {
      this.db.transaction(() => {
        const freshUpload = this.db.getS3MultipartUpload(uploadId);
        if (
          !freshUpload ||
          freshUpload.userId !== ownerId ||
          freshUpload.bucketName !== bucketName ||
          freshUpload.objectKey !== key
        ) {
          this.db.enqueueSubtreeChunksForDelete(stagingNodeId);
          this.db.deleteNodeRow(stagingNodeId);
          uploadGone = true;
          return;
        }

        this.db.updateStagingFileMetadata(stagingNodeId, {
          size: uploadRes.totalSize,
          chunkSize: uploadRes.chunkSizeCeiling,
          totalChunks: uploadRes.totalChunks,
          etag: uploadRes.md5Hex,
        });

        this.db.upsertS3MultipartPartInTx({
          uploadId,
          partNumber,
          stagingNodeId,
          size: uploadRes.totalSize,
          etagMd5: uploadRes.md5Hex,
        });
      });
    } catch (err) {
      this.db.transaction(() => {
        this.db.enqueueSubtreeChunksForDelete(stagingNodeId);
        this.db.deleteNodeRow(stagingNodeId);
      });
      await this.storage.drainPendingDiscordDeletes();
      throw err;
    }

    if (uploadGone) {
      await this.storage.drainPendingDiscordDeletes();
      throw new FsError(404, "NoSuchUpload");
    }

    // Drain any Discord messages enqueued when overwriting a previously uploaded part with the same partNumber
    await this.storage.drainPendingDiscordDeletes();

    return {
      etag: uploadRes.md5Hex,
      size: uploadRes.totalSize,
    };
  }

  listParts(
    ownerId: string,
    bucketName: string,
    key: string,
    uploadId: string
  ): S3MultipartPartRecord[] {
    this.assertOwnedUpload(ownerId, bucketName, key, uploadId);
    return this.db.listS3MultipartParts(uploadId);
  }

  listUploads(ownerId: string, bucketName: string, prefix?: string): S3MultipartUploadRecord[] {
    const bucket = this.fs.getS3Bucket(ownerId, bucketName);
    if (!bucket) {
      throw new FsError(404, "NoSuchBucket");
    }
    return this.db.listS3MultipartUploads(ownerId, bucketName, prefix);
  }

  async completeUpload(
    ownerId: string,
    bucketName: string,
    key: string,
    uploadId: string,
    requestedParts: CompleteMultipartPartInput[]
  ): Promise<{ node: NodeRecord; etag: string }> {
    if (!Array.isArray(requestedParts) || requestedParts.length === 0) {
      throw new FsError(400, "MalformedXML");
    }

    let prevPartNum = 0;
    for (const p of requestedParts) {
      if (
        !Number.isInteger(p.partNumber) ||
        p.partNumber < 1 ||
        p.partNumber > MAX_S3_PART_NUMBER
      ) {
        throw new FsError(400, "InvalidPart");
      }
      if (p.partNumber <= prevPartNum) {
        throw new FsError(400, "InvalidPartOrder");
      }
      prevPartNum = p.partNumber;
    }

    const { folderSegments, fileName } = splitAndValidateS3Key(key);

    let finalNodeId = "";
    let combinedEtag = "";

    this.db.transaction(() => {
      const upload = this.assertOwnedUpload(ownerId, bucketName, key, uploadId);
      const bucket = this.fs.getS3Bucket(ownerId, bucketName);
      if (!bucket) {
        throw new FsError(404, "NoSuchBucket");
      }
      const owner = this.db.getUserById(ownerId);
      if (!owner || owner.disabled) {
        throw new FsError(403, "Owner account is unavailable");
      }

      const allParts = this.db.listS3MultipartParts(uploadId);
      const partMap = new Map<number, S3MultipartPartRecord>(
        allParts.map((p) => [p.partNumber, p])
      );

      const selectedParts: Array<{
        part: S3MultipartPartRecord;
        stagingNodeId: string;
        stagingNoncePrefix: string;
        stagingCryptoFileId: string;
      }> = [];

      for (let i = 0; i < requestedParts.length; i++) {
        const reqPart = requestedParts[i]!;
        const storedPart = partMap.get(reqPart.partNumber);
        if (!storedPart) {
          throw new FsError(400, "InvalidPart");
        }
        if (normalizeEtag(reqPart.etag) !== storedPart.etagMd5.toLowerCase()) {
          throw new FsError(400, "InvalidPart");
        }
        if (i < requestedParts.length - 1 && storedPart.size < this.minPartSizeBytes) {
          throw new FsError(400, "EntityTooSmall");
        }
        const stagingNode = this.db.getNode(storedPart.stagingNodeId);
        if (!stagingNode || !stagingNode.noncePrefix) {
          throw new FsError(400, "InvalidPart");
        }
        selectedParts.push({
          part: storedPart,
          stagingNodeId: stagingNode.id,
          stagingNoncePrefix: stagingNode.noncePrefix,
          stagingCryptoFileId: stagingNode.cryptoFileId ?? stagingNode.id,
        });
      }

      const md5Concat = Buffer.concat(
        selectedParts.map((s) => Buffer.from(s.part.etagMd5, "hex"))
      );
      combinedEtag = `${crypto.createHash("md5").update(md5Concat).digest("hex")}-${selectedParts.length}`;

      const totalMultipartSize = selectedParts.reduce((acc, s) => acc + s.part.size, 0);
      const parentFolderId = this.fs.ensureS3FolderPath(ownerId, bucket.id, folderSegments);
      const existing = this.db.findActiveChildByName(ownerId, parentFolderId, fileName);

      if (existing && existing.type !== "file") {
        throw new FsError(409, `Cannot overwrite folder '${fileName}' with a file`);
      }

      const reclaimableBytes = existing ? existing.size : 0;
      if (owner.usedBytes - reclaimableBytes + totalMultipartSize > owner.quotaBytes) {
        throw new QuotaExceededError();
      }

      const reassignList = selectedParts.map((s) => ({
        stagingNodeId: s.stagingNodeId,
        stagingNoncePrefix: s.stagingNoncePrefix,
        stagingCryptoFileId: s.stagingCryptoFileId,
      }));
      const firstNoncePrefix = selectedParts[0]!.stagingNoncePrefix;

      if (existing) {
        const prevGen = existing.activeGeneration;
        const nextGen = this.db.reserveNextGenerationInTx(existing.id);
        const reassigned = this.db.reassignMultipartPartsToNodeInTx(
          existing.id,
          nextGen,
          reassignList
        );
        this.db.finalizeFileNode(existing.id, {
          size: reassigned.totalSize,
          chunkSize: this.storage.chunkSizeBytes,
          totalChunks: reassigned.totalChunks,
          mimeType: upload.mimeType,
          noncePrefix: firstNoncePrefix,
          activeGeneration: nextGen,
          cryptoFileId: null,
          etag: combinedEtag,
        });
        this.db.enqueueAndDeleteChunksForGeneration(existing.id, prevGen);
        finalNodeId = existing.id;
      } else {
        const newNodeId = crypto.randomUUID();
        this.db.createNode({
          id: newNodeId,
          ownerId,
          parentId: parentFolderId,
          name: fileName,
          type: "file",
          mimeType: upload.mimeType,
          size: 0,
          chunkSize: this.storage.chunkSizeBytes,
          totalChunks: 0,
          noncePrefix: firstNoncePrefix,
          activeGeneration: 1,
          etag: combinedEtag,
          status: "uploading",
        });
        const reassigned = this.db.reassignMultipartPartsToNodeInTx(newNodeId, 1, reassignList);
        this.db.finalizeFileNode(newNodeId, {
          size: reassigned.totalSize,
          chunkSize: this.storage.chunkSizeBytes,
          totalChunks: reassigned.totalChunks,
          mimeType: upload.mimeType,
          noncePrefix: firstNoncePrefix,
          activeGeneration: 1,
          cryptoFileId: null,
          etag: combinedEtag,
        });
        finalNodeId = newNodeId;
      }

      // Clean up any uploaded parts that were NOT included in the CompleteMultipartUpload request
      const selectedPartNumbers = new Set(selectedParts.map((s) => s.part.partNumber));
      for (const p of allParts) {
        if (!selectedPartNumbers.has(p.partNumber)) {
          this.db.enqueueSubtreeChunksForDelete(p.stagingNodeId);
          this.db.deleteNodeRow(p.stagingNodeId);
        }
      }

      this.db.deleteS3MultipartUploadRow(uploadId);
      this.db.recalculateUserUsage(ownerId);
    });

    await this.storage.drainPendingDiscordDeletes();

    const finalNode = this.db.getNode(finalNodeId)!;
    return { node: finalNode, etag: combinedEtag };
  }

  async abortUpload(
    ownerId: string,
    bucketName: string,
    key: string,
    uploadId: string
  ): Promise<{ deletedMessages: number; failedMessages: number }> {
    this.db.transaction(() => {
      this.assertOwnedUpload(ownerId, bucketName, key, uploadId);
      const parts = this.db.listS3MultipartParts(uploadId);
      for (const part of parts) {
        this.db.enqueueSubtreeChunksForDelete(part.stagingNodeId);
        this.db.deleteNodeRow(part.stagingNodeId);
      }
      this.db.deleteS3MultipartUploadRow(uploadId);
    });

    const drained = await this.storage.drainPendingDiscordDeletes();
    return {
      deletedMessages: drained.deleted,
      failedMessages: drained.failed,
    };
  }

  async purgeExpiredUploads(
    cutoffIso: string
  ): Promise<{ purgedUploads: number; deletedMessages: number; failedMessages: number }> {
    const expired = this.db.listExpiredS3MultipartUploads(cutoffIso);
    let purgedUploads = 0;

    for (const upload of expired) {
      this.db.transaction(() => {
        const fresh = this.db.getS3MultipartUpload(upload.id);
        if (!fresh || fresh.updatedAt > cutoffIso) {
          return;
        }
        const parts = this.db.listS3MultipartParts(fresh.id);
        for (const part of parts) {
          this.db.enqueueSubtreeChunksForDelete(part.stagingNodeId);
          this.db.deleteNodeRow(part.stagingNodeId);
        }
        this.db.deleteS3MultipartUploadRow(fresh.id);
        purgedUploads += 1;
      });
    }

    const drained = await this.storage.drainPendingDiscordDeletes();
    return {
      purgedUploads,
      deletedMessages: drained.deleted,
      failedMessages: drained.failed,
    };
  }
}
