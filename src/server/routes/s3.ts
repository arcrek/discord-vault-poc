import crypto from "node:crypto";
import { inferMimeTypeFromName } from "../../shared/crypto.js";
import { DEFAULT_S3_REGION, type ServerConfig } from "../config.js";
import type { NodeRecord, VaultDb } from "../db.js";
import { redactWebhookSecrets } from "../discord.js";
import { FsError, FsService, isValidS3BucketName } from "../services/fs.js";
import {
  S3AuthError,
  type S3AuthenticatedContext,
  assertS3BucketPermission,
  encodeS3UriSegment,
  verifyS3RequestAuth,
  wrapS3PayloadStream,
} from "../services/s3Auth.js";
import { MAX_S3_PART_NUMBER, type S3MultipartService } from "../services/s3Multipart.js";
import {
  NoWebhookConfiguredError,
  QuotaExceededError,
  RangeNotSatisfiableError,
  type StorageService,
  UpstreamRateLimitedError,
} from "../services/storage.js";
import {
  S3XmlParseError,
  buildCompleteMultipartUploadXml,
  buildCopyObjectResultXml,
  buildDeleteResultXml,
  buildInitiateMultipartUploadXml,
  buildListAllMyBucketsXml,
  buildListBucketV1Xml,
  buildListBucketV2Xml,
  buildListMultipartUploadsXml,
  buildListPartsXml,
  buildS3ErrorXml,
  parseCompleteMultipartUploadXml,
  parseDeleteObjectsXml,
} from "../utils/s3Xml.js";

const MAX_XML_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB safety cap for S3 XML control bodies
const MAX_LIST_KEYS = 1000;

const KNOWN_FS_S3_CODES = new Set([
  "InvalidBucketName",
  "BucketAlreadyOwnedByYou",
  "BucketAlreadyExists",
  "NoSuchBucket",
  "BucketNotEmpty",
  "NoSuchKey",
  "NoSuchUpload",
  "InvalidPart",
  "InvalidPartOrder",
  "EntityTooSmall",
  "BadDigest",
  "MalformedXML",
  "InvalidArgument",
]);

class S3RouteError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extraHeaders?: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    extraHeaders?: Record<string, string>
  ) {
    super(message);
    this.name = "S3RouteError";
    this.status = status;
    this.code = code;
    this.extraHeaders = extraHeaders;
  }
}

export interface CreateS3HandlerOptions {
  db: VaultDb;
  fsService: FsService;
  storage: StorageService;
  s3Multipart: S3MultipartService;
  config: ServerConfig;
}

export type S3RequestHandler = (req: Request, stripPrefix: string | null) => Promise<Response>;

/**
 * Matches incoming `Host` header (falling back to `req.url` host only when `Host` is absent)
 * against configured `S3_HOST`. Intentionally ignores untrusted `X-Forwarded-Host` so callers
 * cannot spoof S3 host routing; reverse proxies (Nginx) must forward `Host` (`proxy_set_header Host $http_host;`).
 * If `configuredHost` includes a port (`host:port`), requires an exact case-insensitive match;
 * otherwise compares the hostname part (stripping `:port`).
 */
export function isS3HostMatch(req: Request, configuredHost: string | null | undefined): boolean {
  if (!configuredHost) {
    return false;
  }
  const target = configuredHost.trim().toLowerCase();
  if (!target) {
    return false;
  }

  let rawHost = req.headers.get("host")?.trim() ?? "";
  if (!rawHost) {
    try {
      rawHost = new URL(req.url).host;
    } catch {
      return false;
    }
  }

  if (!rawHost) {
    return false;
  }

  const normalizedHost = rawHost.toLowerCase();
  if (target.includes(":")) {
    return normalizedHost === target;
  }

  // Strip optional :port (standard IPv4/hostname format)
  const hostnameOnly = normalizedHost.replace(/:\d+$/, "");
  return hostnameOnly === target;
}

function xmlResponse(
  status: number,
  xml: string,
  requestId: string,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    "Content-Type": "application/xml; charset=utf-8",
    "x-amz-request-id": requestId,
    ...extraHeaders,
  });
  return new Response(xml, { status, headers });
}

function s3ErrorResponse(
  method: string,
  status: number,
  code: string,
  message: string,
  requestId: string,
  resource?: string,
  extraHeaders?: Record<string, string>
): Response {
  const headers = new Headers({
    "Content-Type": "application/xml; charset=utf-8",
    "x-amz-request-id": requestId,
    ...extraHeaders,
  });
  if (method === "HEAD") {
    return new Response(null, { status, headers });
  }
  const xml = buildS3ErrorXml({ code, message, resource, requestId });
  return new Response(xml, { status, headers });
}

function mapErrorToS3Response(
  err: unknown,
  method: string,
  requestId: string,
  resource: string
): Response {
  if (err instanceof S3RouteError) {
    return s3ErrorResponse(
      method,
      err.status,
      err.code,
      err.message,
      requestId,
      resource,
      err.extraHeaders
    );
  }
  if (err instanceof S3AuthError) {
    return s3ErrorResponse(method, err.status, err.code, err.message, requestId, resource);
  }
  if (err instanceof S3XmlParseError) {
    return s3ErrorResponse(method, err.status, err.code, err.message, requestId, resource);
  }
  if (err instanceof RangeNotSatisfiableError) {
    return s3ErrorResponse(
      method,
      416,
      "InvalidRange",
      err.message,
      requestId,
      resource,
      { "Content-Range": `bytes */${err.totalSize}` }
    );
  }
  if (err instanceof QuotaExceededError) {
    return s3ErrorResponse(method, 507, "InsufficientStorage", err.message, requestId, resource);
  }
  if (err instanceof UpstreamRateLimitedError) {
    return s3ErrorResponse(method, 503, "SlowDown", err.message, requestId, resource, {
      "Retry-After": String(err.retryAfterSeconds),
    });
  }
  if (err instanceof NoWebhookConfiguredError) {
    return s3ErrorResponse(method, 503, "ServiceUnavailable", err.message, requestId, resource);
  }
  if (err instanceof FsError) {
    if (KNOWN_FS_S3_CODES.has(err.message)) {
      return s3ErrorResponse(method, err.status, err.message, err.message, requestId, resource);
    }
    const code =
      err.status === 400
        ? "InvalidArgument"
        : err.status === 403
          ? "AccessDenied"
          : err.status === 404
            ? "NoSuchKey"
            : err.status === 409
              ? "OperationAborted"
              : "InternalError";
    return s3ErrorResponse(method, err.status, code, err.message, requestId, resource);
  }

  const safeMsg = redactWebhookSecrets(
    err instanceof Error ? err.message : "Internal server error"
  );
  return s3ErrorResponse(method, 500, "InternalError", safeMsg, requestId, resource);
}

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new S3RouteError(400, "InvalidURI", "Malformed percent-encoding in request URI");
  }
}

function decodeObjectKeySegments(rawKey: string): string {
  const rawSegments = rawKey.split("/");
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    const seg = safeDecodeSegment(rawSeg);
    if (seg === "." || seg === ".." || seg.includes("\0")) {
      throw new S3RouteError(400, "InvalidArgument", "Object key contains forbidden path segment");
    }
    decodedSegments.push(seg);
  }
  const key = decodedSegments.join("/");
  if (key.includes("\0")) {
    throw new S3RouteError(400, "InvalidArgument", "Object key contains forbidden null byte");
  }
  return key;
}

type ParsedS3Target =
  | { level: "service"; bucket: null; key: null }
  | { level: "bucket"; bucket: string; key: null }
  | { level: "object"; bucket: string; key: string };

function parseS3Path(rawPathname: string, stripPrefix: string | null): ParsedS3Target {
  let s3Path = rawPathname;
  if (stripPrefix) {
    if (s3Path === stripPrefix) {
      s3Path = "/";
    } else if (s3Path.startsWith(`${stripPrefix}/`)) {
      s3Path = s3Path.slice(stripPrefix.length);
    }
  }

  if (!s3Path || s3Path === "/") {
    return { level: "service", bucket: null, key: null };
  }

  const withoutLeadingSlash = s3Path.startsWith("/") ? s3Path.slice(1) : s3Path;
  if (withoutLeadingSlash.length === 0) {
    return { level: "service", bucket: null, key: null };
  }

  const slashIdx = withoutLeadingSlash.indexOf("/");
  if (slashIdx === -1) {
    const bucket = safeDecodeSegment(withoutLeadingSlash);
    if (bucket.includes("/") || bucket.includes("\0")) {
      throw new S3RouteError(400, "InvalidBucketName", "Invalid bucket name");
    }
    return { level: "bucket", bucket, key: null };
  }

  const rawBucket = withoutLeadingSlash.slice(0, slashIdx);
  const rawKey = withoutLeadingSlash.slice(slashIdx + 1);
  const bucket = safeDecodeSegment(rawBucket);
  if (bucket.includes("/") || bucket.includes("\0")) {
    throw new S3RouteError(400, "InvalidBucketName", "Invalid bucket name");
  }

  if (rawKey.length === 0) {
    return { level: "bucket", bucket, key: null };
  }

  const key = decodeObjectKeySegments(rawKey);
  return { level: "object", bucket, key };
}

function parseContentMd5Header(req: Request): string | undefined {
  const raw = req.headers.get("content-md5");
  if (raw === null) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new S3RouteError(400, "InvalidDigest", "The Content-MD5 you specified was invalid.");
  }
  const buf = Buffer.from(trimmed, "base64");
  if (buf.byteLength !== 16 || buf.toString("base64") !== trimmed) {
    throw new S3RouteError(400, "InvalidDigest", "The Content-MD5 you specified was invalid.");
  }
  return buf.toString("hex");
}

async function readS3BodyBuffer(
  req: Request,
  auth: S3AuthenticatedContext,
  maxBytes = MAX_XML_BODY_BYTES
): Promise<Buffer> {
  const stream = wrapS3PayloadStream(req.body, auth);
  if (!stream) {
    return Buffer.alloc(0);
  }
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new S3RouteError(400, "MaxMessageLengthExceeded", "Request body exceeds maximum allowed size");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function getNodeRawEtag(node: NodeRecord): string {
  return (
    node.etag ??
    `${node.id}-g${node.activeGeneration}-${node.size}-${Date.parse(node.updatedAt) || 0}`
  );
}

function normalizeMimeHeader(raw: string | null, fallbackName?: string): string {
  if (raw) {
    const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
    if (base && base !== "application/octet-stream") {
      return base;
    }
  }
  return fallbackName ? inferMimeTypeFromName(fallbackName) : "application/octet-stream";
}

function etagMatchesHeader(headerVal: string, rawEtag: string): boolean {
  const trimmed = headerVal.trim();
  if (trimmed === "*") {
    return true;
  }
  const target = rawEtag.toLowerCase();
  for (const part of trimmed.split(",")) {
    const cleaned = part
      .trim()
      .replace(/^W\//i, "")
      .replace(/^"+|"+$/g, "")
      .toLowerCase();
    if (cleaned === "*" || cleaned === target) {
      return true;
    }
  }
  return false;
}

function evaluateObjectConditionals(
  req: Request,
  node: NodeRecord,
  rawEtag: string,
  requestId: string,
  method: string,
  resource: string
): Response | null {
  const quotedEtag = `"${rawEtag}"`;
  const lastModifiedDate = new Date(node.updatedAt);
  const lastModifiedSec = Math.floor(lastModifiedDate.getTime() / 1000);
  const lastModifiedHttp = lastModifiedDate.toUTCString();

  const ifMatch = req.headers.get("if-match");
  if (ifMatch !== null) {
    if (!etagMatchesHeader(ifMatch, rawEtag)) {
      return s3ErrorResponse(
        method,
        412,
        "PreconditionFailed",
        "At least one of the pre-conditions you specified did not hold",
        requestId,
        resource
      );
    }
  } else {
    const ifUnmodifiedSince = req.headers.get("if-unmodified-since");
    if (ifUnmodifiedSince !== null) {
      const parsedMs = Date.parse(ifUnmodifiedSince);
      if (Number.isFinite(parsedMs)) {
        const headerSec = Math.floor(parsedMs / 1000);
        if (lastModifiedSec > headerSec) {
          return s3ErrorResponse(
            method,
            412,
            "PreconditionFailed",
            "At least one of the pre-conditions you specified did not hold",
            requestId,
            resource
          );
        }
      }
    }
  }

  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    if (etagMatchesHeader(ifNoneMatch, rawEtag)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: quotedEtag,
          "Last-Modified": lastModifiedHttp,
          "x-amz-request-id": requestId,
        },
      });
    }
  } else {
    const ifModifiedSince = req.headers.get("if-modified-since");
    if (ifModifiedSince !== null) {
      const parsedMs = Date.parse(ifModifiedSince);
      if (Number.isFinite(parsedMs)) {
        const headerSec = Math.floor(parsedMs / 1000);
        if (lastModifiedSec <= headerSec) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: quotedEtag,
              "Last-Modified": lastModifiedHttp,
              "x-amz-request-id": requestId,
            },
          });
        }
      }
    }
  }

  return null;
}

function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function parseBoundedIntQuery(
  raw: string | null,
  name: string,
  defaultValue: number,
  minValue: number,
  maxValue: number
): number {
  if (raw === null || raw === "") {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new S3RouteError(400, "InvalidArgument", `Invalid ${name} parameter`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < minValue) {
    throw new S3RouteError(400, "InvalidArgument", `Invalid ${name} parameter`);
  }
  return Math.min(maxValue, parsed);
}

function parseCopySourceHeader(rawHeader: string): { srcBucket: string; srcKey: string } {
  // Strip optional query string (e.g. ?versionId=null) before percent-decoding
  const queryIdx = rawHeader.indexOf("?");
  const withoutQuery = queryIdx === -1 ? rawHeader : rawHeader.slice(0, queryIdx);
  const trimmed = withoutQuery.trim();
  const withoutLeading = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
  const slashIdx = withoutLeading.indexOf("/");
  if (slashIdx <= 0 || slashIdx === withoutLeading.length - 1) {
    throw new S3RouteError(400, "InvalidArgument", "Invalid x-amz-copy-source header");
  }

  const rawBucket = withoutLeading.slice(0, slashIdx);
  const rawKey = withoutLeading.slice(slashIdx + 1);
  const srcBucket = safeDecodeSegment(rawBucket);
  if (!srcBucket || srcBucket.includes("/") || srcBucket.includes("\0")) {
    throw new S3RouteError(400, "InvalidArgument", "Invalid source bucket in x-amz-copy-source");
  }
  const srcKey = decodeObjectKeySegments(rawKey);
  return { srcBucket, srcKey };
}

function validateResponseHeaderOverride(raw: string | null, paramName: string, maxLen: number): string | null {
  if (raw === null) return null;
  if (raw.length === 0 || raw.length > maxLen || !/^[\t\x20-\x7E]+$/.test(raw)) {
    throw new S3RouteError(400, "InvalidArgument", `Invalid ${paramName} query parameter`);
  }
  return raw;
}

export function createS3Handler(options: CreateS3HandlerOptions): S3RequestHandler {
  const { db, fsService, storage, s3Multipart, config } = options;
  const region = config.s3Region ?? DEFAULT_S3_REGION;

  return async function handleS3Request(
    req: Request,
    stripPrefix: string | null
  ): Promise<Response> {
    const requestId = crypto.randomUUID().replace(/-/g, "");
    const method = req.method.toUpperCase();
    const url = new URL(req.url);
    const resource = url.pathname;

    try {
      // 1. Authenticate using the ORIGINAL Request (preserves exact canonical URI & Host signed by client)
      const auth = verifyS3RequestAuth(req, {
        region,
        lookup: (accessKeyId) => {
          const rec = db.getS3AccessKeyByAccessKeyId(accessKeyId);
          if (!rec) return null;
          const user = db.getUserById(rec.userId);
          if (!user) return null;
          return {
            keyId: rec.id,
            accessKeyId: rec.accessKeyId,
            secretAccessKey: db.decryptS3AccessKeySecret(rec),
            userId: user.id,
            username: user.username,
            disabled: user.disabled,
            scope: rec.scope,
            allowedBuckets: rec.allowedBuckets,
          };
        },
      });

      db.touchS3AccessKey(auth.keyId);

      // 2. Parse S3 path after stripping configured prefix (if mounted via prefix)
      const target = parseS3Path(url.pathname, stripPrefix);

      // --- SERVICE LEVEL: GET / ---
      if (target.level === "service") {
        if (method !== "GET") {
          throw new S3RouteError(405, "MethodNotAllowed", `Method ${method} is not allowed on service root`);
        }
        const allBuckets = fsService.listS3Buckets(auth.userId);
        const visibleBuckets =
          auth.allowedBuckets !== null
            ? allBuckets.filter((b) => auth.allowedBuckets!.includes(b.name))
            : allBuckets;

        const xml = buildListAllMyBucketsXml({
          ownerId: auth.userId,
          ownerDisplayName: auth.username,
          buckets: visibleBuckets.map((b) => ({
            name: b.name,
            creationDate: b.createdAt,
          })),
        });
        return xmlResponse(200, xml, requestId);
      }

      // --- BUCKET LEVEL: /:bucket ---
      if (target.level === "bucket") {
        const { bucket } = target;

        if (method === "HEAD") {
          assertS3BucketPermission(auth, bucket, "read");
          const bucketNode = fsService.getS3Bucket(auth.userId, bucket);
          if (!bucketNode) {
            return s3ErrorResponse(method, 404, "NoSuchBucket", "The specified bucket does not exist", requestId, resource);
          }
          return new Response(null, {
            status: 200,
            headers: {
              "x-amz-bucket-region": region,
              "x-amz-request-id": requestId,
            },
          });
        }

        if (method === "PUT") {
          assertS3BucketPermission(auth, bucket, "write");
          // Drain/verify any optional CreateBucketConfiguration body
          await readS3BodyBuffer(req, auth, 64 * 1024);
          if (!isValidS3BucketName(bucket)) {
            throw new S3RouteError(400, "InvalidBucketName", "The specified bucket is not valid.");
          }
          fsService.createS3Bucket(auth.userId, bucket);
          return new Response(null, {
            status: 200,
            headers: {
              Location: `/${encodeS3UriSegment(bucket)}`,
              "x-amz-request-id": requestId,
            },
          });
        }

        if (method === "DELETE") {
          assertS3BucketPermission(auth, bucket, "write");
          fsService.deleteS3Bucket(auth.userId, bucket);
          await storage.drainPendingDiscordDeletes();
          return new Response(null, {
            status: 204,
            headers: { "x-amz-request-id": requestId },
          });
        }

        if (method === "POST" && url.searchParams.has("delete")) {
          assertS3BucketPermission(auth, bucket, "write");
          const bucketNode = fsService.getS3Bucket(auth.userId, bucket);
          if (!bucketNode) {
            await req.body?.cancel().catch(() => {});
            throw new S3RouteError(404, "NoSuchBucket", "The specified bucket does not exist");
          }
          const expectedMd5Hex = parseContentMd5Header(req);
          const bodyBuf = await readS3BodyBuffer(req, auth);
          if (expectedMd5Hex) {
            const actualMd5 = crypto.createHash("md5").update(bodyBuf).digest("hex");
            if (actualMd5 !== expectedMd5Hex) {
              throw new S3RouteError(
                400,
                "BadDigest",
                "The Content-MD5 you specified did not match what we received."
              );
            }
          }

          const { quiet, objects } = parseDeleteObjectsXml(bodyBuf.toString("utf8"));
          const deleted: Array<{ key: string }> = [];
          const errors: Array<{ key: string; code: string; message: string }> = [];

          let anyDeleted = false;
          for (const obj of objects) {
            try {
              const didDelete = await fsService.hardDeleteS3Object(
                auth.userId,
                bucketNode.id,
                obj.key,
                { deferDrain: true }
              );
              if (didDelete) {
                anyDeleted = true;
              }
              if (!quiet) {
                deleted.push({ key: obj.key });
              }
            } catch (delErr) {
              errors.push({
                key: obj.key,
                code: delErr instanceof FsError && delErr.status === 400 ? "InvalidKey" : "InternalError",
                message: redactWebhookSecrets(
                  delErr instanceof Error ? delErr.message : "Failed to delete object"
                ),
              });
            }
          }

          if (anyDeleted) {
            await storage.drainPendingDiscordDeletes();
          }

          const xml = buildDeleteResultXml({ deleted, errors });
          return xmlResponse(200, xml, requestId);
        }

        if (method === "GET") {
          assertS3BucketPermission(auth, bucket, "read");
          const bucketNode = fsService.getS3Bucket(auth.userId, bucket);
          if (!bucketNode) {
            throw new S3RouteError(404, "NoSuchBucket", "The specified bucket does not exist");
          }

          // ListMultipartUploads: GET /:bucket?uploads
          if (url.searchParams.has("uploads")) {
            const prefix = url.searchParams.get("prefix") ?? undefined;
            const maxUploads = parseBoundedIntQuery(
              url.searchParams.get("max-uploads"),
              "max-uploads",
              MAX_LIST_KEYS,
              0,
              MAX_LIST_KEYS
            );
            const allUploads = s3Multipart.listUploads(auth.userId, bucket, prefix);
            const page = maxUploads === 0 ? [] : allUploads.slice(0, maxUploads);
            const isTruncated = maxUploads > 0 && allUploads.length > maxUploads;
            const xml = buildListMultipartUploadsXml({
              bucket,
              prefix,
              maxUploads,
              isTruncated,
              uploads: page.map((u) => ({
                key: u.objectKey,
                uploadId: u.id,
                initiated: u.createdAt,
              })),
            });
            return xmlResponse(200, xml, requestId);
          }

          // ListObjectsV2 (?list-type=2) or ListObjects V1
          const listType = url.searchParams.get("list-type");
          const isV2 = listType === "2";
          if (listType !== null && listType !== "2") {
            throw new S3RouteError(400, "InvalidArgument", `Unsupported list-type '${listType}'`);
          }

          const prefix = url.searchParams.get("prefix") ?? "";
          const rawDelimiter = url.searchParams.get("delimiter");
          const delimiter = rawDelimiter && rawDelimiter.length > 0 ? rawDelimiter : undefined;
          const rawEncodingType = url.searchParams.get("encoding-type");
          if (rawEncodingType !== null && rawEncodingType !== "url") {
            throw new S3RouteError(
              400,
              "InvalidArgument",
              `Invalid Encoding Method specified in Request: '${rawEncodingType}'`
            );
          }
          const encodingType: "url" | undefined = rawEncodingType === "url" ? "url" : undefined;

          const maxKeys = parseBoundedIntQuery(
            url.searchParams.get("max-keys"),
            "max-keys",
            MAX_LIST_KEYS,
            0,
            MAX_LIST_KEYS
          );

          const allObjects = fsService.listS3BucketObjects(auth.userId, bucketNode.id);

          type ListEntry =
            | { kind: "object"; sortKey: string; key: string; node: NodeRecord }
            | { kind: "prefix"; sortKey: string; prefix: string };

          const entries: ListEntry[] = [];
          const seenCommonPrefixes = new Set<string>();

          for (const item of allObjects) {
            if (prefix && !item.key.startsWith(prefix)) {
              continue;
            }
            if (delimiter) {
              const rest = item.key.slice(prefix.length);
              const delimIdx = rest.indexOf(delimiter);
              if (delimIdx !== -1) {
                const cp = prefix + rest.slice(0, delimIdx + delimiter.length);
                if (!seenCommonPrefixes.has(cp)) {
                  seenCommonPrefixes.add(cp);
                  entries.push({ kind: "prefix", sortKey: cp, prefix: cp });
                }
                continue;
              }
            }
            entries.push({ kind: "object", sortKey: item.key, key: item.key, node: item.node });
          }

          entries.sort((a, b) => compareUtf8(a.sortKey, b.sortKey));

          if (isV2) {
            const continuationToken = url.searchParams.get("continuation-token") ?? undefined;
            const startAfter = url.searchParams.get("start-after") ?? undefined;
            let cursorKey: string | null = null;
            if (continuationToken !== undefined && continuationToken.length > 0) {
              if (!/^[A-Za-z0-9_-]+$/.test(continuationToken)) {
                throw new S3RouteError(
                  400,
                  "InvalidArgument",
                  "The continuation token provided is incorrect"
                );
              }
              cursorKey = Buffer.from(continuationToken, "base64url").toString("utf8");
            } else if (startAfter !== undefined && startAfter.length > 0) {
              cursorKey = startAfter;
            }

            const filtered =
              cursorKey !== null
                ? entries.filter((e) => compareUtf8(e.sortKey, cursorKey!) > 0)
                : entries;

            const page = maxKeys === 0 ? [] : filtered.slice(0, maxKeys);
            const isTruncated = maxKeys > 0 && filtered.length > maxKeys;

            const contents: Array<{ key: string; lastModified: string; etag: string; size: number }> = [];
            const commonPrefixes: string[] = [];
            for (const entry of page) {
              if (entry.kind === "object") {
                contents.push({
                  key: entry.key,
                  lastModified: entry.node.updatedAt,
                  etag: `"${getNodeRawEtag(entry.node)}"`,
                  size: entry.node.size,
                });
              } else {
                commonPrefixes.push(entry.prefix);
              }
            }

            const nextContinuationToken =
              isTruncated && page.length > 0
                ? Buffer.from(page[page.length - 1]!.sortKey, "utf8").toString("base64url")
                : undefined;

            const xml = buildListBucketV2Xml({
              name: bucket,
              prefix,
              delimiter,
              maxKeys,
              isTruncated,
              keyCount: contents.length + commonPrefixes.length,
              continuationToken,
              nextContinuationToken,
              startAfter,
              encodingType,
              contents,
              commonPrefixes,
            });
            return xmlResponse(200, xml, requestId);
          }

          // ListObjects V1
          const marker = url.searchParams.get("marker") ?? undefined;
          const filtered =
            marker !== undefined && marker.length > 0
              ? entries.filter((e) => compareUtf8(e.sortKey, marker) > 0)
              : entries;

          const page = maxKeys === 0 ? [] : filtered.slice(0, maxKeys);
          const isTruncated = maxKeys > 0 && filtered.length > maxKeys;

          const contents: Array<{ key: string; lastModified: string; etag: string; size: number }> = [];
          const commonPrefixes: string[] = [];
          for (const entry of page) {
            if (entry.kind === "object") {
              contents.push({
                key: entry.key,
                lastModified: entry.node.updatedAt,
                etag: `"${getNodeRawEtag(entry.node)}"`,
                size: entry.node.size,
              });
            } else {
              commonPrefixes.push(entry.prefix);
            }
          }

          const nextMarker =
            isTruncated && page.length > 0 ? page[page.length - 1]!.sortKey : undefined;

          const xml = buildListBucketV1Xml({
            name: bucket,
            prefix,
            delimiter,
            marker,
            nextMarker,
            maxKeys,
            isTruncated,
            encodingType,
            contents,
            commonPrefixes,
          });
          return xmlResponse(200, xml, requestId);
        }

        throw new S3RouteError(405, "MethodNotAllowed", `Method ${method} is not allowed on bucket`);
      }

      // --- OBJECT LEVEL: /:bucket/:key ---
      const { bucket, key } = target;

      if (method === "HEAD") {
        assertS3BucketPermission(auth, bucket, "read");
        const bucketNode = fsService.getS3Bucket(auth.userId, bucket);
        if (!bucketNode) {
          return s3ErrorResponse(method, 404, "NoSuchBucket", "The specified bucket does not exist", requestId, resource);
        }
        const node = fsService.resolveS3Object(auth.userId, bucketNode.id, key);
        if (!node) {
          return s3ErrorResponse(method, 404, "NoSuchKey", "The specified key does not exist", requestId, resource);
        }

        const rawEtag = getNodeRawEtag(node);
        const condRes = evaluateObjectConditionals(req, node, rawEtag, requestId, method, resource);
        if (condRes) {
          return condRes;
        }

        const streamed = storage.streamFileContent(node, {
          rangeHeader: req.headers.get("range"),
          headOnly: true,
          forWebDav: true,
        });
        streamed.headers.set("x-amz-request-id", requestId);
        return new Response(null, { status: streamed.status, headers: streamed.headers });
      }

      if (method === "GET") {
        assertS3BucketPermission(auth, bucket, "read");
        const bucketNode = fsService.getS3Bucket(auth.userId, bucket);
        if (!bucketNode) {
          throw new S3RouteError(404, "NoSuchBucket", "The specified bucket does not exist");
        }

        // ListParts: GET /:bucket/:key?uploadId=ID
        const uploadId = url.searchParams.get("uploadId");
        if (uploadId !== null) {
          const allParts = s3Multipart.listParts(auth.userId, bucket, key, uploadId);
          const maxParts = parseBoundedIntQuery(
            url.searchParams.get("max-parts"),
            "max-parts",
            MAX_LIST_KEYS,
            0,
            MAX_LIST_KEYS
          );
          const partNumberMarker = parseBoundedIntQuery(
            url.searchParams.get("part-number-marker"),
            "part-number-marker",
            0,
            0,
            MAX_S3_PART_NUMBER
          );

          const filtered = allParts.filter((p) => p.partNumber > partNumberMarker);
          const page = maxParts === 0 ? [] : filtered.slice(0, maxParts);
          const isTruncated = maxParts > 0 && filtered.length > maxParts;
          const nextPartNumberMarker =
            isTruncated && page.length > 0 ? page[page.length - 1]!.partNumber : undefined;

          const xml = buildListPartsXml({
            bucket,
            key,
            uploadId,
            maxParts,
            isTruncated,
            partNumberMarker,
            nextPartNumberMarker,
            parts: page.map((p) => ({
              partNumber: p.partNumber,
              lastModified: p.createdAt,
              etag: `"${p.etagMd5}"`,
              size: p.size,
            })),
          });
          return xmlResponse(200, xml, requestId);
        }

        // GetObject
        const node = fsService.resolveS3Object(auth.userId, bucketNode.id, key);
        if (!node) {
          throw new S3RouteError(404, "NoSuchKey", "The specified key does not exist");
        }

        const rawEtag = getNodeRawEtag(node);
        const condRes = evaluateObjectConditionals(req, node, rawEtag, requestId, method, resource);
        if (condRes) {
          return condRes;
        }

        const overrideContentType = validateResponseHeaderOverride(
          url.searchParams.get("response-content-type"),
          "response-content-type",
          255
        );
        const overrideDisposition = validateResponseHeaderOverride(
          url.searchParams.get("response-content-disposition"),
          "response-content-disposition",
          512
        );

        const streamed = storage.streamFileContent(node, {
          rangeHeader: req.headers.get("range"),
          forWebDav: true,
        });
        if (overrideContentType !== null) {
          streamed.headers.set("Content-Type", overrideContentType);
        }
        if (overrideDisposition !== null) {
          streamed.headers.set("Content-Disposition", overrideDisposition);
        }
        streamed.headers.set("x-amz-request-id", requestId);
        return new Response(streamed.body, { status: streamed.status, headers: streamed.headers });
      }

      if (method === "PUT") {
        assertS3BucketPermission(auth, bucket, "write");

        // UploadPart: PUT /:bucket/:key?partNumber=N&uploadId=ID
        const uploadId = url.searchParams.get("uploadId");
        const rawPartNumber = url.searchParams.get("partNumber");
        if (uploadId !== null || rawPartNumber !== null) {
          if (!uploadId || !rawPartNumber || !/^\d+$/.test(rawPartNumber.trim())) {
            await req.body?.cancel().catch(() => {});
            throw new S3RouteError(400, "InvalidArgument", "Invalid uploadId or partNumber");
          }
          const partNumber = Number.parseInt(rawPartNumber.trim(), 10);
          if (
            !Number.isSafeInteger(partNumber) ||
            partNumber < 1 ||
            partNumber > MAX_S3_PART_NUMBER
          ) {
            await req.body?.cancel().catch(() => {});
            throw new S3RouteError(
              400,
              "InvalidArgument",
              `Part number must be an integer between 1 and ${MAX_S3_PART_NUMBER}`
            );
          }

          let expectedMd5Hex: string | undefined;
          try {
            expectedMd5Hex = parseContentMd5Header(req);
          } catch (err) {
            await req.body?.cancel().catch(() => {});
            throw err;
          }

          const payloadStream = wrapS3PayloadStream(req.body, auth);
          const partRes = await s3Multipart.uploadPart(
            auth.userId,
            bucket,
            key,
            uploadId,
            partNumber,
            payloadStream,
            expectedMd5Hex,
            req.signal
          );

          return new Response(null, {
            status: 200,
            headers: {
              ETag: `"${partRes.etag}"`,
              "x-amz-request-id": requestId,
            },
          });
        }

        // CopyObject: PUT /:bucket/:key with x-amz-copy-source
        const rawCopySource = req.headers.get("x-amz-copy-source");
        if (rawCopySource !== null) {
          if (!auth.signedHeaders.has("x-amz-copy-source")) {
            await req.body?.cancel().catch(() => {});
            throw new S3AuthError(
              403,
              "SignatureDoesNotMatch",
              "The x-amz-copy-source header must be included in SignedHeaders."
            );
          }
          if (
            req.headers.get("x-amz-metadata-directive") !== null &&
            !auth.signedHeaders.has("x-amz-metadata-directive")
          ) {
            await req.body?.cancel().catch(() => {});
            throw new S3AuthError(
              403,
              "SignatureDoesNotMatch",
              "The x-amz-metadata-directive header must be included in SignedHeaders."
            );
          }
          const { srcBucket, srcKey } = parseCopySourceHeader(rawCopySource);
          assertS3BucketPermission(auth, srcBucket, "read");

          const dstBucketNode = fsService.getS3Bucket(auth.userId, bucket);
          if (!dstBucketNode) {
            throw new S3RouteError(404, "NoSuchBucket", "The specified destination bucket does not exist");
          }
          const srcBucketNode = fsService.getS3Bucket(auth.userId, srcBucket);
          if (!srcBucketNode) {
            throw new S3RouteError(404, "NoSuchBucket", "The specified source bucket does not exist");
          }

          const rawDirective = req.headers.get("x-amz-metadata-directive")?.trim().toUpperCase();
          let metadataDirective: "COPY" | "REPLACE" = "COPY";
          if (rawDirective && rawDirective !== "COPY") {
            if (rawDirective === "REPLACE") {
              metadataDirective = "REPLACE";
            } else {
              throw new S3RouteError(
                400,
                "InvalidArgument",
                `Unknown x-amz-metadata-directive value '${rawDirective}'`
              );
            }
          }

          const replaceMime =
            metadataDirective === "REPLACE"
              ? normalizeMimeHeader(req.headers.get("content-type"), key.split("/").pop())
              : undefined;

          const copyRes = await fsService.copyS3Object(
            auth.userId,
            srcBucketNode.id,
            srcKey,
            dstBucketNode.id,
            key,
            { metadataDirective, mimeType: replaceMime }
          );

          const xml = buildCopyObjectResultXml({
            etag: `"${copyRes.etag}"`,
            lastModified: copyRes.node.updatedAt,
          });
          return xmlResponse(200, xml, requestId);
        }

        // PutObject: PUT /:bucket/:key
        const bucketNode = fsService.getS3Bucket(auth.userId, bucket);
        if (!bucketNode) {
          await req.body?.cancel().catch(() => {});
          throw new S3RouteError(404, "NoSuchBucket", "The specified bucket does not exist");
        }

        let expectedMd5Hex: string | undefined;
        try {
          expectedMd5Hex = parseContentMd5Header(req);
        } catch (err) {
          await req.body?.cancel().catch(() => {});
          throw err;
        }

        const payloadStream = wrapS3PayloadStream(req.body, auth);
        const fileName = key.split("/").pop() ?? key;
        const mimeType = normalizeMimeHeader(req.headers.get("content-type"), fileName);

        const putRes = await fsService.putS3ObjectStream(
          auth.userId,
          bucketNode.id,
          key,
          mimeType,
          payloadStream,
          expectedMd5Hex,
          req.signal
        );

        return new Response(null, {
          status: 200,
          headers: {
            ETag: `"${putRes.etag}"`,
            "x-amz-request-id": requestId,
          },
        });
      }

      if (method === "POST") {
        assertS3BucketPermission(auth, bucket, "write");

        // CreateMultipartUpload: POST /:bucket/:key?uploads
        if (url.searchParams.has("uploads")) {
          const fileName = key.split("/").pop() ?? key;
          const mimeType = normalizeMimeHeader(req.headers.get("content-type"), fileName);
          const upload = s3Multipart.createUpload(auth.userId, bucket, key, mimeType);
          const xml = buildInitiateMultipartUploadXml({
            bucket,
            key,
            uploadId: upload.id,
          });
          return xmlResponse(200, xml, requestId);
        }

        // CompleteMultipartUpload: POST /:bucket/:key?uploadId=ID
        const uploadId = url.searchParams.get("uploadId");
        if (uploadId !== null) {
          const bodyBuf = await readS3BodyBuffer(req, auth);
          const requestedParts = parseCompleteMultipartUploadXml(bodyBuf.toString("utf8"));
          const completed = await s3Multipart.completeUpload(
            auth.userId,
            bucket,
            key,
            uploadId,
            requestedParts
          );
          const location = `${url.origin}${url.pathname}`;
          const quotedEtag = `"${completed.etag}"`;
          const xml = buildCompleteMultipartUploadXml({
            location,
            bucket,
            key,
            etag: quotedEtag,
          });
          return xmlResponse(200, xml, requestId, { ETag: quotedEtag });
        }

        throw new S3RouteError(405, "MethodNotAllowed", "Unsupported POST operation on object");
      }

      if (method === "DELETE") {
        assertS3BucketPermission(auth, bucket, "write");

        // AbortMultipartUpload: DELETE /:bucket/:key?uploadId=ID
        const uploadId = url.searchParams.get("uploadId");
        if (uploadId !== null) {
          await s3Multipart.abortUpload(auth.userId, bucket, key, uploadId);
          return new Response(null, {
            status: 204,
            headers: { "x-amz-request-id": requestId },
          });
        }

        // DeleteObject: DELETE /:bucket/:key (S3 idempotent: 204 even if key did not exist)
        const bucketNode = fsService.getS3Bucket(auth.userId, bucket);
        if (!bucketNode) {
          throw new S3RouteError(404, "NoSuchBucket", "The specified bucket does not exist");
        }
        await fsService.hardDeleteS3Object(auth.userId, bucketNode.id, key);
        return new Response(null, {
          status: 204,
          headers: { "x-amz-request-id": requestId },
        });
      }

      throw new S3RouteError(405, "MethodNotAllowed", `Method ${method} is not allowed`);
    } catch (err) {
      return mapErrorToS3Response(err, method, requestId, resource);
    }
  };
}
