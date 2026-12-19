export type WebhookMode = "pool" | "byo";
export type ChunkMode = "random" | "fixed";

export interface PublicConfigResponse {
  poolSize: number;
  defaultChunkSizeBytes: number;
  defaultMinChunkSizeBytes: number;
  maxChunkSizeBytes: number;
  defaultRandomizeChunks: boolean;
}

export interface FileInitRequest {
  name: string;
  mimeType: string;
  size: number;
  chunkSize: number; // Max chunk plaintext size ceiling (or exact fixed size when chunkMode === "fixed")
  totalChunks: number;
  noncePrefix: string; // base64url encoded 8-byte prefix (public, never secret)
  webhookMode: WebhookMode;
  chunkMode?: ChunkMode;
  webhookUrl?: string; // only when webhookMode === "byo"
}

export interface FileInitResponse {
  fileId: string;
  webhookMode: WebhookMode;
  poolSizeUsed: number;
}

export interface ChunkUploadResponse {
  fileId: string;
  chunkIndex: number;
  messageId: string;
  webhookIndex: number;
  ciphertextSize: number;
}

export interface FileMetadata {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  noncePrefix: string;
  webhookMode: WebhookMode;
  status: "uploading" | "ready";
  createdAt: string;
}

export interface FileDetailResponse {
  file: FileMetadata;
  chunks: Array<{
    chunkIndex: number;
    plaintextSize: number;
    ciphertextSize: number;
    webhookIndex: number;
    hasCachedUrl: boolean;
  }>;
}

export interface DeleteFileResponse {
  fileId: string;
  deletedMessages: number;
  failedMessages: number;
}

export interface StreamRegistrationPayload {
  type: "REGISTER_FILE";
  fileId: string;
  keyBase64Url: string;
  file: FileMetadata;
  chunkSizes: number[];
}

export interface StreamChunkEvent {
  type: "CHUNK_FETCHED";
  fileId: string;
  chunkIndex: number;
  resigned: boolean;
  cacheStatus: string;
}
