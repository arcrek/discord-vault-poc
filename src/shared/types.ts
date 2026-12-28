export type UserRole = "admin" | "member";
export type NodeType = "file" | "folder";
export type NodeStatus = "uploading" | "ready";
export type SharePermission = "read" | "write";
export type EffectivePermission = "owner" | "write" | "read";
export type AppPasswordScope = "read" | "write";
export type S3AccessKeyScope = "read" | "write";

export interface S3AccessKeyDto {
  id: string;
  label: string;
  accessKeyId: string;
  scope: S3AccessKeyScope;
  allowedBuckets: string[] | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreateS3AccessKeyResponse {
  accessKey: S3AccessKeyDto;
  secretAccessKey: string;
}

export interface S3ConfigInfo {
  enabled: boolean;
  host: string | null;
  region: string;
  pathPrefix: string | null;
}

export interface UserPublic {
  id: string;
  username: string;
  role: UserRole;
  quotaBytes: number;
  usedBytes: number;
  byoWebhookConfigured: boolean;
  disabled: boolean;
  createdAt: string;
}

export interface AppSettings {
  allowPublicSignup: boolean;
  allowUserByoWebhook: boolean;
  defaultQuotaBytes: number;
  trashRetentionDays: number;
  orphanUploadHours: number;
}

export interface AuthStatusResponse {
  needsSetup: boolean;
  allowPublicSignup: boolean;
  allowUserByoWebhook: boolean;
  user: UserPublic | null;
}

export interface NodeDto {
  id: string;
  ownerId: string;
  ownerUsername?: string;
  parentId: string | null;
  name: string;
  type: NodeType;
  mimeType: string;
  size: number;
  totalChunks: number;
  status: NodeStatus;
  trashedAt: string | null;
  createdAt: string;
  updatedAt: string;
  permission?: EffectivePermission;
}

export interface BreadcrumbItem {
  id: string | null;
  name: string;
}

export interface FolderTreeItem {
  id: string;
  parentId: string | null;
  name: string;
}

export interface ListNodesResponse {
  folder: NodeDto | null;
  breadcrumbs: BreadcrumbItem[];
  nodes: NodeDto[];
}

export interface InternalShareDto {
  id: string;
  nodeId: string;
  nodeName: string;
  nodeType: NodeType;
  nodeSize: number;
  nodeMimeType: string;
  ownerId: string;
  ownerUsername: string;
  targetUserId: string;
  targetUsername: string;
  permission: SharePermission;
  createdAt: string;
}

export interface PublicLinkDto {
  id: string;
  token: string;
  nodeId: string;
  nodeName: string;
  nodeType: NodeType;
  hasPassword: boolean;
  expiresAt: string | null;
  downloadCount: number;
  createdAt: string;
}

export interface PublicLinkInfoResponse {
  token: string;
  nodeId: string;
  nodeName: string;
  nodeType: NodeType;
  mimeType: string;
  size: number;
  requiresPassword: boolean;
  unlocked: boolean;
  expiresAt: string | null;
  children?: Array<{
    id: string;
    name: string;
    type: NodeType;
    mimeType: string;
    size: number;
    updatedAt: string;
  }>;
}

export interface AppPasswordDto {
  id: string;
  label: string;
  prefix: string;
  scope: AppPasswordScope;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreateAppPasswordResponse {
  appPassword: AppPasswordDto;
  secret: string;
}

export interface WebhookDto {
  id: string;
  label: string;
  maskedUrl: string;
  enabled: boolean;
  lastStatus: number | null;
  lastCheckedAt: string | null;
  createdAt: string;
  chunkCount?: number;
  totalBytes?: number;
}

export interface WebhookPoolRoutingInfo {
  mode: "byo" | "pool" | "none";
  enabledPoolCount: number;
  maxConcurrentChunks: number;
  effectiveConcurrency: number;
  minChunkSizeBytes: number;
  chunkSizeBytes: number;
  byoOverrideActive: boolean;
}

export interface AuditLogDto {
  id: number;
  userId: string | null;
  username: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  detail: string | null;
  ip: string | null;
  createdAt: string;
}

export interface AdminUserUsageItem {
  userId: string;
  username: string;
  usedBytes: number;
  quotaBytes: number;
  fileCount: number;
}

export interface AdminMimeBreakdownItem {
  category: string;
  bytes: number;
  count: number;
}

export interface AdminStatsResponse {
  totalUsers: number;
  activeUsers: number;
  totalFiles: number;
  totalFolders: number;
  totalChunks: number;
  totalUsedBytes: number;
  totalQuotaBytes: number;
  enabledWebhooks: number;
  totalWebhooks: number;
  trashedCount: number;
  userUsage: AdminUserUsageItem[];
  mimeBreakdown: AdminMimeBreakdownItem[];
}

export interface CleanupResult {
  purgedOrphans: number;
  purgedTrashed: number;
  purgedS3MultipartUploads?: number;
  deletedDiscordMessages: number;
  failedDiscordMessages: number;
}

export interface UploadChunkPlanItem {
  chunkIndex: number;
  offset: number;
  size: number;
}

export interface InitUploadSessionRequest {
  parentId: string | null;
  name: string;
  size: number;
  mimeType?: string;
  overwrite?: boolean;
}

export interface InitUploadSessionResponse {
  uploadId: string;
  chunks: UploadChunkPlanItem[];
  recommendedConcurrency: number;
}

export interface UploadChunkResponse {
  chunkIndex: number;
  uploadedBytes: number;
  alreadyUploaded?: boolean;
}

export interface CompleteUploadSessionResponse {
  node: NodeDto;
  overwritten: boolean;
}
