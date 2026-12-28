import crypto from "node:crypto";

export const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const DEFAULT_MAX_CLOCK_SKEW_SECONDS = 15 * 60;
const MAX_PRESIGN_EXPIRES_SECONDS = 7 * 24 * 60 * 60; // 604800
const MAX_CHUNK_LINE_BYTES = 4096;
const MAX_TRAILER_TOTAL_BYTES = 16 * 1024;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_64_CI_RE = /^[0-9a-f]{64}$/i;
const AMZ_DATE_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

export type S3AccessKeyScope = "read" | "write";

export interface S3CredentialLookupResult {
  keyId: string;
  accessKeyId: string;
  secretAccessKey: string;
  userId: string;
  username: string;
  disabled: boolean;
  scope: S3AccessKeyScope;
  allowedBuckets: string[] | null;
}

export type S3CredentialLookup = (
  accessKeyId: string
) => S3CredentialLookupResult | null;

export interface S3AuthenticatedContext {
  keyId: string;
  accessKeyId: string;
  userId: string;
  username: string;
  scope: S3AccessKeyScope;
  allowedBuckets: string[] | null;
  authMode: "header" | "presigned";
  amzDate: string;
  credentialScope: string;
  signingKey: Buffer;
  signature: string;
  payloadMode:
    | "unsigned"
    | "sha256"
    | "aws-chunked-signed"
    | "aws-chunked-unsigned-trailer"
    | "aws-chunked-signed-trailer";
  expectedPayloadSha256: string | null;
  decodedContentLength: number | null;
  signedHeaders: ReadonlySet<string>;
  declaredTrailers: readonly string[];
}

export class S3AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "S3AuthError";
    this.status = status;
    this.code = code;
  }
}

function hmacSha256(key: string | Buffer, data: string | Buffer): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function hmacSha256Hex(key: string | Buffer, data: string | Buffer): string {
  return crypto.createHmac("sha256", key).update(data).digest("hex");
}

function sha256Hex(data: string | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function timingSafeHexEquals(aHex: string, bHex: string): boolean {
  if (!HEX_64_CI_RE.test(aHex) || !HEX_64_CI_RE.test(bHex)) {
    return false;
  }
  const a = Buffer.from(aHex.toLowerCase(), "hex");
  const b = Buffer.from(bHex.toLowerCase(), "hex");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * RFC 3986 strict URI segment encoding for AWS SigV4:
 * unreserved characters `A-Za-z0-9-_.~` remain unencoded; all other bytes
 * are uppercase percent-encoded (`%XX`).
 */
export function encodeS3UriSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Encodes each segment between `/` using RFC 3986 strict encoding while preserving `/`.
 */
export function encodeS3UriPath(pathname: string): string {
  if (!pathname) {
    return "/";
  }
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return normalized
    .split("/")
    .map((segment) => encodeS3UriSegment(segment))
    .join("/");
}

/**
 * Canonicalizes an incoming URL pathname for S3 SigV4 without double-encoding
 * already percent-encoded segments (and normalizing unencoded special chars such
 * as `+`, `(`, `)`, spaces, or UTF-8).
 */
function canonicalizeRequestPathname(rawPathname: string): string {
  if (!rawPathname) {
    return "/";
  }
  const normalized = rawPathname.startsWith("/") ? rawPathname : `/${rawPathname}`;
  return normalized
    .split("/")
    .map((segment) => {
      try {
        return encodeS3UriSegment(decodeURIComponent(segment));
      } catch {
        return encodeS3UriSegment(segment);
      }
    })
    .join("/");
}

export function deriveSigV4SigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = "s3"
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function parseAmzDate(amzDate: string): number | null {
  const match = AMZ_DATE_RE.exec(amzDate);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const verify = new Date(ms);
  if (
    verify.getUTCFullYear() !== year ||
    verify.getUTCMonth() !== month - 1 ||
    verify.getUTCDate() !== day ||
    verify.getUTCHours() !== hour ||
    verify.getUTCMinutes() !== minute ||
    verify.getUTCSeconds() !== second
  ) {
    return null;
  }
  return ms;
}

function formatUtcToAmzDate(ms: number): string {
  const d = new Date(ms);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}` +
    `${pad2(d.getUTCMonth() + 1)}` +
    `${pad2(d.getUTCDate())}T` +
    `${pad2(d.getUTCHours())}` +
    `${pad2(d.getUTCMinutes())}` +
    `${pad2(d.getUTCSeconds())}Z`
  );
}

function normalizeHeaderValue(value: string): string {
  return value
    .replace(/[\r\n]/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function buildCanonicalQueryString(
  url: URL,
  excludeLowercaseKey?: string
): string {
  const pairs: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (excludeLowercaseKey && key.toLowerCase() === excludeLowercaseKey) {
      continue;
    }
    pairs.push([encodeS3UriSegment(key), encodeS3UriSegment(value)]);
  }
  pairs.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function buildCanonicalHeaders(
  req: Request,
  url: URL,
  signedHeadersRaw: string
): { canonicalHeaders: string; signedHeadersStr: string; signedHeaderSet: Set<string> } {
  const signedHeaders = signedHeadersRaw
    .split(";")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);

  if (signedHeaders.length === 0) {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      "SignedHeaders cannot be empty"
    );
  }
  if (!signedHeaders.includes("host")) {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      "SignedHeaders must include host"
    );
  }

  let canonicalHeaders = "";
  for (const name of signedHeaders) {
    let rawVal = req.headers.get(name);
    if (rawVal === null && name === "host") {
      rawVal = url.host;
    }
    const normalized = rawVal !== null ? normalizeHeaderValue(rawVal) : "";
    canonicalHeaders += `${name}:${normalized}\n`;
  }

  return {
    canonicalHeaders,
    signedHeadersStr: signedHeaders.join(";"),
    signedHeaderSet: new Set(signedHeaders),
  };
}

interface ParsedCredential {
  accessKeyId: string;
  dateStamp: string;
  region: string;
  service: string;
  credentialScope: string;
}

function parseCredentialString(
  rawCredential: string,
  expectedRegion: string,
  amzDate: string
): ParsedCredential {
  const parts = rawCredential.split("/");
  if (parts.length !== 5) {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      "Malformed Credential scope"
    );
  }

  const [accessKeyId, dateStamp, reqRegion, service, terminator] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (!accessKeyId || !/^\d{8}$/.test(dateStamp) || terminator !== "aws4_request") {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      "Invalid Credential components"
    );
  }
  if (service !== "s3") {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      `Invalid service '${service}'; expecting 's3'`
    );
  }
  if (dateStamp !== amzDate.slice(0, 8)) {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      "Credential date stamp does not match request date"
    );
  }
  if (reqRegion !== expectedRegion) {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      `The authorization header is malformed; the region '${reqRegion}' is wrong; expecting '${expectedRegion}'`
    );
  }

  return {
    accessKeyId,
    dateStamp,
    region: reqRegion,
    service,
    credentialScope: `${dateStamp}/${reqRegion}/${service}/aws4_request`,
  };
}

function parseAuthorizationHeader(authHeader: string): {
  credential: string;
  signedHeaders: string;
  signature: string;
} {
  const prefix = "AWS4-HMAC-SHA256 ";
  if (!authHeader.startsWith(prefix)) {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      "Unsupported authorization scheme; expected AWS4-HMAC-SHA256"
    );
  }

  const rest = authHeader.slice(prefix.length);
  const fields = new Map<string, string>();
  for (const part of rest.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new S3AuthError(
        400,
        "AuthorizationHeaderMalformed",
        "Malformed Authorization parameter"
      );
    }
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (fields.has(key)) {
      throw new S3AuthError(
        400,
        "AuthorizationHeaderMalformed",
        `Duplicate Authorization parameter '${key}'`
      );
    }
    fields.set(key, val);
  }

  const credential = fields.get("Credential");
  const signedHeaders = fields.get("SignedHeaders");
  const signature = fields.get("Signature");
  if (!credential || !signedHeaders || !signature) {
    throw new S3AuthError(
      400,
      "AuthorizationHeaderMalformed",
      "Authorization header missing Credential, SignedHeaders, or Signature"
    );
  }

  return { credential, signedHeaders, signature };
}

function parseDecodedContentLength(req: Request): number | null {
  const raw = req.headers.get("x-amz-decoded-content-length");
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new S3AuthError(
      400,
      "InvalidRequest",
      "Invalid x-amz-decoded-content-length header"
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new S3AuthError(
      400,
      "InvalidRequest",
      "Invalid x-amz-decoded-content-length header"
    );
  }
  return parsed;
}

function resolvePayloadHashMode(req: Request): {
  payloadMode: S3AuthenticatedContext["payloadMode"];
  expectedPayloadSha256: string | null;
  canonicalPayloadHash: string;
} {
  const raw = req.headers.get("x-amz-content-sha256");

  if (raw === null) {
    const contentLength = req.headers.get("content-length");
    const transferEncoding = req.headers.get("transfer-encoding");
    if (
      !transferEncoding &&
      (contentLength === null || contentLength.trim() === "0")
    ) {
      return {
        payloadMode: "sha256",
        expectedPayloadSha256: EMPTY_SHA256,
        canonicalPayloadHash: EMPTY_SHA256,
      };
    }
    throw new S3AuthError(
      400,
      "InvalidRequest",
      "Missing required x-amz-content-sha256 header"
    );
  }

  const value = raw.trim();
  if (value === "UNSIGNED-PAYLOAD") {
    return {
      payloadMode: "unsigned",
      expectedPayloadSha256: null,
      canonicalPayloadHash: "UNSIGNED-PAYLOAD",
    };
  }
  if (value === "STREAMING-AWS4-HMAC-SHA256-PAYLOAD") {
    return {
      payloadMode: "aws-chunked-signed",
      expectedPayloadSha256: null,
      canonicalPayloadHash: value,
    };
  }
  if (value === "STREAMING-UNSIGNED-PAYLOAD-TRAILER") {
    return {
      payloadMode: "aws-chunked-unsigned-trailer",
      expectedPayloadSha256: null,
      canonicalPayloadHash: value,
    };
  }
  if (value === "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER") {
    return {
      payloadMode: "aws-chunked-signed-trailer",
      expectedPayloadSha256: null,
      canonicalPayloadHash: value,
    };
  }
  if (HEX_64_RE.test(value)) {
    return {
      payloadMode: "sha256",
      expectedPayloadSha256: value,
      canonicalPayloadHash: value,
    };
  }

  throw new S3AuthError(
    400,
    "InvalidRequest",
    "Invalid x-amz-content-sha256 header value"
  );
}

function lookupActiveCredential(
  lookup: S3CredentialLookup,
  accessKeyId: string
): S3CredentialLookupResult {
  const cred = lookup(accessKeyId);
  if (!cred) {
    throw new S3AuthError(
      403,
      "InvalidAccessKeyId",
      "The AWS Access Key Id you provided does not exist in our records."
    );
  }
  if (cred.disabled) {
    throw new S3AuthError(
      403,
      "InvalidAccessKeyId",
      "The AWS Access Key Id you provided is disabled."
    );
  }
  return cred;
}

export function verifyS3RequestAuth(
  req: Request,
  options: {
    region: string;
    lookup: S3CredentialLookup;
    nowMs?: number;
    maxClockSkewSeconds?: number;
  }
): S3AuthenticatedContext {
  const url = new URL(req.url);
  const nowMs = options.nowMs ?? Date.now();
  const maxClockSkewMs =
    (options.maxClockSkewSeconds ?? DEFAULT_MAX_CLOCK_SKEW_SECONDS) * 1000;

  const queryAlgorithm = url.searchParams.get("X-Amz-Algorithm");
  if (queryAlgorithm !== null) {
    return verifyPresignedRequest(req, url, queryAlgorithm, {
      region: options.region,
      lookup: options.lookup,
      nowMs,
      maxClockSkewMs,
    });
  }

  return verifyHeaderSignedRequest(req, url, {
    region: options.region,
    lookup: options.lookup,
    nowMs,
    maxClockSkewMs,
  });
}

function verifyPresignedRequest(
  req: Request,
  url: URL,
  algorithm: string,
  options: {
    region: string;
    lookup: S3CredentialLookup;
    nowMs: number;
    maxClockSkewMs: number;
  }
): S3AuthenticatedContext {
  if (algorithm !== "AWS4-HMAC-SHA256") {
    throw new S3AuthError(
      400,
      "AuthorizationQueryParametersError",
      `Unsupported X-Amz-Algorithm '${algorithm}'`
    );
  }

  const rawCredential = url.searchParams.get("X-Amz-Credential");
  const amzDate = url.searchParams.get("X-Amz-Date");
  const rawExpires = url.searchParams.get("X-Amz-Expires");
  const rawSignedHeaders = url.searchParams.get("X-Amz-SignedHeaders");
  const providedSignature = url.searchParams.get("X-Amz-Signature");

  if (
    !rawCredential ||
    !amzDate ||
    !rawExpires ||
    !rawSignedHeaders ||
    !providedSignature
  ) {
    throw new S3AuthError(
      400,
      "AuthorizationQueryParametersError",
      "Missing required presigned query parameters"
    );
  }

  const dateMs = parseAmzDate(amzDate);
  if (dateMs === null) {
    throw new S3AuthError(
      400,
      "AuthorizationQueryParametersError",
      "Invalid X-Amz-Date format"
    );
  }

  if (!/^\d+$/.test(rawExpires)) {
    throw new S3AuthError(
      400,
      "AuthorizationQueryParametersError",
      "X-Amz-Expires must be a positive integer"
    );
  }
  const expiresSeconds = Number.parseInt(rawExpires, 10);
  if (
    !Number.isSafeInteger(expiresSeconds) ||
    expiresSeconds < 1 ||
    expiresSeconds > MAX_PRESIGN_EXPIRES_SECONDS
  ) {
    throw new S3AuthError(
      400,
      "AuthorizationQueryParametersError",
      `X-Amz-Expires must be between 1 and ${MAX_PRESIGN_EXPIRES_SECONDS}`
    );
  }

  if (dateMs - options.nowMs > options.maxClockSkewMs) {
    throw new S3AuthError(
      403,
      "RequestTimeTooSkewed",
      "The difference between the request time and the current time is too large."
    );
  }

  if (options.nowMs > dateMs + expiresSeconds * 1000) {
    throw new S3AuthError(403, "AccessDenied", "Request has expired");
  }

  const parsedCred = parseCredentialString(
    rawCredential,
    options.region,
    amzDate
  );
  const cred = lookupActiveCredential(options.lookup, parsedCred.accessKeyId);

  const canonicalUri = canonicalizeRequestPathname(url.pathname);
  const canonicalQuery = buildCanonicalQueryString(url, "x-amz-signature");
  const { canonicalHeaders, signedHeadersStr, signedHeaderSet } = buildCanonicalHeaders(
    req,
    url,
    rawSignedHeaders
  );

  const canonicalRequest =
    `${req.method.toUpperCase()}\n` +
    `${canonicalUri}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeadersStr}\n` +
    `UNSIGNED-PAYLOAD`;

  const stringToSign =
    `AWS4-HMAC-SHA256\n` +
    `${amzDate}\n` +
    `${parsedCred.credentialScope}\n` +
    `${sha256Hex(canonicalRequest)}`;

  const signingKey = deriveSigV4SigningKey(
    cred.secretAccessKey,
    parsedCred.dateStamp,
    parsedCred.region,
    parsedCred.service
  );
  const expectedSignature = hmacSha256Hex(signingKey, stringToSign);

  if (!timingSafeHexEquals(providedSignature, expectedSignature)) {
    throw new S3AuthError(
      403,
      "SignatureDoesNotMatch",
      "The request signature we calculated does not match the signature you provided."
    );
  }

  return {
    keyId: cred.keyId,
    accessKeyId: cred.accessKeyId,
    userId: cred.userId,
    username: cred.username,
    scope: cred.scope,
    allowedBuckets: cred.allowedBuckets,
    authMode: "presigned",
    amzDate,
    credentialScope: parsedCred.credentialScope,
    signingKey,
    signature: expectedSignature,
    payloadMode: "unsigned",
    expectedPayloadSha256: null,
    decodedContentLength: null,
    signedHeaders: signedHeaderSet,
    declaredTrailers: [],
  };
}

function verifyHeaderSignedRequest(
  req: Request,
  url: URL,
  options: {
    region: string;
    lookup: S3CredentialLookup;
    nowMs: number;
    maxClockSkewMs: number;
  }
): S3AuthenticatedContext {
  const authHeader = req.headers.get("authorization");
  if (!authHeader) {
    throw new S3AuthError(403, "AccessDenied", "Missing Authorization header");
  }

  const { credential, signedHeaders, signature } =
    parseAuthorizationHeader(authHeader);

  let amzDate = req.headers.get("x-amz-date")?.trim() ?? null;
  let dateMs: number | null = null;
  if (amzDate !== null) {
    dateMs = parseAmzDate(amzDate);
    if (dateMs === null) {
      throw new S3AuthError(
        403,
        "AccessDenied",
        "Invalid x-amz-date header format"
      );
    }
  } else {
    const httpDate = req.headers.get("date");
    if (!httpDate) {
      throw new S3AuthError(
        403,
        "AccessDenied",
        "Missing required x-amz-date or Date header"
      );
    }
    const parsedHttpDate = Date.parse(httpDate);
    if (!Number.isFinite(parsedHttpDate)) {
      throw new S3AuthError(403, "AccessDenied", "Invalid Date header");
    }
    dateMs = parsedHttpDate;
    amzDate = formatUtcToAmzDate(dateMs);
  }

  if (Math.abs(options.nowMs - dateMs) > options.maxClockSkewMs) {
    throw new S3AuthError(
      403,
      "RequestTimeTooSkewed",
      "The difference between the request time and the current time is too large."
    );
  }

  const parsedCred = parseCredentialString(credential, options.region, amzDate);
  const { payloadMode, expectedPayloadSha256, canonicalPayloadHash } =
    resolvePayloadHashMode(req);
  const decodedContentLength = parseDecodedContentLength(req);

  const cred = lookupActiveCredential(options.lookup, parsedCred.accessKeyId);

  const canonicalUri = canonicalizeRequestPathname(url.pathname);
  const canonicalQuery = buildCanonicalQueryString(url);
  const { canonicalHeaders, signedHeadersStr, signedHeaderSet } = buildCanonicalHeaders(
    req,
    url,
    signedHeaders
  );

  const canonicalRequest =
    `${req.method.toUpperCase()}\n` +
    `${canonicalUri}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeadersStr}\n` +
    `${canonicalPayloadHash}`;

  const stringToSign =
    `AWS4-HMAC-SHA256\n` +
    `${amzDate}\n` +
    `${parsedCred.credentialScope}\n` +
    `${sha256Hex(canonicalRequest)}`;

  const signingKey = deriveSigV4SigningKey(
    cred.secretAccessKey,
    parsedCred.dateStamp,
    parsedCred.region,
    parsedCred.service
  );
  const expectedSignature = hmacSha256Hex(signingKey, stringToSign);

  if (!timingSafeHexEquals(signature, expectedSignature)) {
    throw new S3AuthError(
      403,
      "SignatureDoesNotMatch",
      "The request signature we calculated does not match the signature you provided."
    );
  }

  const rawDeclaredTrailer = req.headers.get("x-amz-trailer");
  const declaredTrailers = rawDeclaredTrailer
    ? rawDeclaredTrailer
        .split(",")
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length > 0)
    : [];

  return {
    keyId: cred.keyId,
    accessKeyId: cred.accessKeyId,
    userId: cred.userId,
    username: cred.username,
    scope: cred.scope,
    allowedBuckets: cred.allowedBuckets,
    authMode: "header",
    amzDate,
    credentialScope: parsedCred.credentialScope,
    signingKey,
    signature: expectedSignature,
    payloadMode,
    expectedPayloadSha256,
    decodedContentLength,
    signedHeaders: signedHeaderSet,
    declaredTrailers,
  };
}

// ---------------------------------------------------------------------------
// Streaming Payload Verification & aws-chunked Decoder
// ---------------------------------------------------------------------------

function createSha256VerifyTransform(
  expectedSha256: string
): TransformStream<Uint8Array, Uint8Array> {
  const hash = crypto.createHash("sha256");
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      hash.update(chunk);
      controller.enqueue(chunk);
    },
    flush() {
      const actual = hash.digest("hex");
      if (actual !== expectedSha256) {
        throw new S3AuthError(
          400,
          "XAmzContentSHA256Mismatch",
          "The provided 'x-amz-content-sha256' header does not match what was computed."
        );
      }
    },
  });
}

type AwsChunkedState =
  | "READ_CHUNK_HEADER"
  | "READ_CHUNK_DATA"
  | "READ_CHUNK_CRLF"
  | "READ_TRAILERS"
  | "DONE";

function parseChunkHeaderLine(
  line: string,
  requireSignature: boolean
): { size: number; signature: string | null } {
  const segments = line.split(";");
  const sizeHex = segments[0]?.trim() ?? "";
  if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
    throw new S3AuthError(
      400,
      "InvalidRequest",
      "Invalid aws-chunked chunk size"
    );
  }
  const size = Number.parseInt(sizeHex, 16);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new S3AuthError(
      400,
      "InvalidRequest",
      "aws-chunked chunk size out of range"
    );
  }

  let chunkSignature: string | null = null;
  for (let i = 1; i < segments.length; i++) {
    const ext = segments[i]!.trim();
    if (!ext) continue;
    const eq = ext.indexOf("=");
    if (eq <= 0) continue;
    const key = ext.slice(0, eq).trim().toLowerCase();
    const val = ext.slice(eq + 1).trim();
    if (key === "chunk-signature") {
      chunkSignature = val;
    }
  }

  if (requireSignature) {
    if (!chunkSignature || !HEX_64_CI_RE.test(chunkSignature)) {
      throw new S3AuthError(
        403,
        "SignatureDoesNotMatch",
        "Missing or malformed chunk-signature"
      );
    }
  }

  return { size, signature: chunkSignature };
}

function verifyChunkSignature(
  auth: S3AuthenticatedContext,
  prevSignature: string,
  chunkHashHex: string,
  providedChunkSignature: string
): string {
  const stringToSign =
    `AWS4-HMAC-SHA256-PAYLOAD\n` +
    `${auth.amzDate}\n` +
    `${auth.credentialScope}\n` +
    `${prevSignature}\n` +
    `${EMPTY_SHA256}\n` +
    `${chunkHashHex}`;

  const expectedSignature = hmacSha256Hex(auth.signingKey, stringToSign);
  if (!timingSafeHexEquals(providedChunkSignature, expectedSignature)) {
    throw new S3AuthError(
      403,
      "SignatureDoesNotMatch",
      "Chunk signature does not match calculated signature"
    );
  }
  return expectedSignature;
}

function verifyTrailerSignature(
  auth: S3AuthenticatedContext,
  prevSignature: string,
  trailers: Array<[string, string]>,
  providedTrailerSignature: string
): void {
  const sorted = trailers.slice().sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });

  const canonicalTrailers = sorted.map(([k, v]) => `${k}:${v}\n`).join("");
  const trailerHash = sha256Hex(canonicalTrailers);

  const stringToSign =
    `AWS4-HMAC-SHA256-TRAILER\n` +
    `${auth.amzDate}\n` +
    `${auth.credentialScope}\n` +
    `${prevSignature}\n` +
    `${trailerHash}`;

  const expectedSignature = hmacSha256Hex(auth.signingKey, stringToSign);
  if (!timingSafeHexEquals(providedTrailerSignature, expectedSignature)) {
    throw new S3AuthError(
      403,
      "SignatureDoesNotMatch",
      "Trailer signature does not match calculated signature"
    );
  }
}

function createAwsChunkedTransform(
  auth: S3AuthenticatedContext
): TransformStream<Uint8Array, Uint8Array> {
  const requireChunkSignature =
    auth.payloadMode === "aws-chunked-signed" ||
    auth.payloadMode === "aws-chunked-signed-trailer";
  const verifySignedTrailers =
    auth.payloadMode === "aws-chunked-signed-trailer";

  let state: AwsChunkedState = "READ_CHUNK_HEADER";
  const lineBytes: number[] = [];
  let remainingChunkBytes = 0;
  let totalDecodedBytes = 0;
  let totalTrailerBytes = 0;
  let crlfSeenCr = false;

  let prevSignature = auth.signature;
  let currentChunkHash: crypto.Hash | null = null;
  let currentChunkExpectedSig: string | null = null;

  const trailers: Array<[string, string]> = [];
  let trailerSignature: string | null = null;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let offset = 0;
      const len = chunk.length;

      while (offset < len) {
        if (state === "READ_CHUNK_HEADER") {
          const byte = chunk[offset++]!;
          lineBytes.push(byte);
          if (lineBytes.length > MAX_CHUNK_LINE_BYTES) {
            throw new S3AuthError(
              400,
              "InvalidRequest",
              "aws-chunked header line exceeds maximum allowed length"
            );
          }

          const n = lineBytes.length;
          if (n >= 2 && lineBytes[n - 2] === 0x0d && lineBytes[n - 1] === 0x0a) {
            const line = Buffer.from(lineBytes.slice(0, n - 2)).toString("utf8");
            lineBytes.length = 0;

            const { size, signature } = parseChunkHeaderLine(
              line,
              requireChunkSignature
            );

            if (size === 0) {
              if (requireChunkSignature) {
                prevSignature = verifyChunkSignature(
                  auth,
                  prevSignature,
                  EMPTY_SHA256,
                  signature!
                );
              }
              state = "READ_TRAILERS";
            } else {
              remainingChunkBytes = size;
              if (requireChunkSignature) {
                currentChunkHash = crypto.createHash("sha256");
                currentChunkExpectedSig = signature!;
              }
              state = "READ_CHUNK_DATA";
            }
          }
          continue;
        }

        if (state === "READ_CHUNK_DATA") {
          const take = Math.min(remainingChunkBytes, len - offset);
          const slice = chunk.subarray(offset, offset + take);
          offset += take;
          remainingChunkBytes -= take;
          totalDecodedBytes += take;

          if (currentChunkHash) {
            currentChunkHash.update(slice);
          }
          controller.enqueue(slice);

          if (remainingChunkBytes === 0) {
            if (requireChunkSignature && currentChunkHash && currentChunkExpectedSig) {
              const chunkHashHex = currentChunkHash.digest("hex");
              prevSignature = verifyChunkSignature(
                auth,
                prevSignature,
                chunkHashHex,
                currentChunkExpectedSig
              );
              currentChunkHash = null;
              currentChunkExpectedSig = null;
            }
            crlfSeenCr = false;
            state = "READ_CHUNK_CRLF";
          }
          continue;
        }

        if (state === "READ_CHUNK_CRLF") {
          const byte = chunk[offset++]!;
          if (!crlfSeenCr) {
            if (byte !== 0x0d) {
              throw new S3AuthError(
                400,
                "InvalidRequest",
                "Expected CR after aws-chunked data block"
              );
            }
            crlfSeenCr = true;
          } else {
            if (byte !== 0x0a) {
              throw new S3AuthError(
                400,
                "InvalidRequest",
                "Expected LF after CR in aws-chunked data block"
              );
            }
            crlfSeenCr = false;
            state = "READ_CHUNK_HEADER";
          }
          continue;
        }

        if (state === "READ_TRAILERS") {
          const byte = chunk[offset++]!;
          lineBytes.push(byte);
          totalTrailerBytes++;
          if (
            lineBytes.length > MAX_CHUNK_LINE_BYTES ||
            totalTrailerBytes > MAX_TRAILER_TOTAL_BYTES
          ) {
            throw new S3AuthError(
              400,
              "InvalidRequest",
              "aws-chunked trailer section exceeds maximum allowed length"
            );
          }

          const n = lineBytes.length;
          if (n >= 2 && lineBytes[n - 2] === 0x0d && lineBytes[n - 1] === 0x0a) {
            const line = Buffer.from(lineBytes.slice(0, n - 2)).toString("utf8");
            lineBytes.length = 0;

            if (line.length === 0) {
              // End of trailers
              if (verifySignedTrailers) {
                if (trailerSignature !== null) {
                  verifyTrailerSignature(
                    auth,
                    prevSignature,
                    trailers,
                    trailerSignature
                  );
                } else if (trailers.length > 0 || auth.declaredTrailers.length > 0) {
                  throw new S3AuthError(
                    403,
                    "SignatureDoesNotMatch",
                    "Missing x-amz-trailer-signature for signed trailer"
                  );
                }
              }
              state = "DONE";
            } else {
              const colon = line.indexOf(":");
              if (colon <= 0) {
                throw new S3AuthError(
                  400,
                  "InvalidRequest",
                  "Malformed aws-chunked trailer header"
                );
              }
              const name = line.slice(0, colon).trim().toLowerCase();
              const value = normalizeHeaderValue(line.slice(colon + 1));
              if (name === "x-amz-trailer-signature") {
                trailerSignature = value;
              } else {
                trailers.push([name, value]);
              }
            }
          }
          continue;
        }

        if (state === "DONE") {
          throw new S3AuthError(
            400,
            "InvalidRequest",
            "Unexpected trailing bytes after end of aws-chunked stream"
          );
        }
      }
    },

    flush() {
      if (state !== "DONE") {
        throw new S3AuthError(
          400,
          "IncompleteBody",
          "Truncated aws-chunked request body"
        );
      }
      if (
        auth.decodedContentLength !== null &&
        totalDecodedBytes !== auth.decodedContentLength
      ) {
        throw new S3AuthError(
          400,
          "IncompleteBody",
          `Decoded payload length ${totalDecodedBytes} does not match x-amz-decoded-content-length ${auth.decodedContentLength}`
        );
      }
    },
  });
}

export function wrapS3PayloadStream(
  body: ReadableStream<Uint8Array> | null,
  auth: S3AuthenticatedContext
): ReadableStream<Uint8Array> | null {
  if (auth.payloadMode === "unsigned") {
    return body;
  }

  if (auth.payloadMode === "sha256") {
    const expected = auth.expectedPayloadSha256 ?? EMPTY_SHA256;
    if (body === null) {
      if (expected === EMPTY_SHA256) {
        return null;
      }
      throw new S3AuthError(
        400,
        "XAmzContentSHA256Mismatch",
        "Empty request body does not match expected x-amz-content-sha256"
      );
    }
    return body.pipeThrough(createSha256VerifyTransform(expected));
  }

  // aws-chunked modes
  if (body === null) {
    throw new S3AuthError(
      400,
      "IncompleteBody",
      "Missing request body for aws-chunked upload"
    );
  }
  return body.pipeThrough(createAwsChunkedTransform(auth));
}

export function assertS3BucketPermission(
  auth: S3AuthenticatedContext,
  bucketName: string,
  requiredScope: S3AccessKeyScope
): void {
  if (requiredScope === "write" && auth.scope !== "write") {
    throw new S3AuthError(403, "AccessDenied", "Write permission required");
  }
  if (auth.allowedBuckets !== null && !auth.allowedBuckets.includes(bucketName)) {
    throw new S3AuthError(
      403,
      "AccessDenied",
      "Access to bucket denied by key scope"
    );
  }
}
