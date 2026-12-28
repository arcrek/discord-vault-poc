import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { SignatureV4 } from "@smithy/signature-v4";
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
  escapeXml,
  parseCompleteMultipartUploadXml,
  parseDeleteObjectsXml,
} from "../src/server/utils/s3Xml.js";
import {
  EMPTY_SHA256,
  S3AuthError,
  assertS3BucketPermission,
  deriveSigV4SigningKey,
  encodeS3UriPath,
  encodeS3UriSegment,
  verifyS3RequestAuth,
  wrapS3PayloadStream,
  type S3AuthenticatedContext,
  type S3CredentialLookup,
  type S3CredentialLookupResult,
} from "../src/server/services/s3Auth.js";

// ---------------------------------------------------------------------------
// Test Helpers
// ---------------------------------------------------------------------------

const TEST_REGION = "us-east-1";
const TEST_ACCESS_KEY = "AKIAEXAMPLEKEY123456";
const TEST_SECRET_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

const BASE_CREDENTIAL: S3CredentialLookupResult = {
  keyId: "key-1",
  accessKeyId: TEST_ACCESS_KEY,
  secretAccessKey: TEST_SECRET_KEY,
  userId: "user-1",
  username: "alice",
  disabled: false,
  scope: "write",
  allowedBuckets: null,
};

function makeLookup(
  override?: Partial<S3CredentialLookupResult>
): S3CredentialLookup {
  const cred: S3CredentialLookupResult = { ...BASE_CREDENTIAL, ...override };
  return (accessKeyId: string) =>
    accessKeyId === cred.accessKeyId ? cred : null;
}

function sha256Hex(data: string | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256Hex(key: Buffer, data: string): string {
  return crypto.createHmac("sha256", key).update(data).digest("hex");
}

function makeFixedDate(iso = "2026-06-15T12:00:00Z"): {
  date: Date;
  nowMs: number;
  amzDate: string;
  dateStamp: string;
} {
  const date = new Date(iso);
  const nowMs = date.getTime();
  const amzDate = iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { date, nowMs, amzDate, dateStamp: amzDate.slice(0, 8) };
}

function createSignedRequest(input: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  payloadHash?: string;
  amzDate: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  omitContentSha256Header?: boolean;
}): { req: Request; signature: string; signingKey: Buffer; scope: string } {
  const region = input.region ?? TEST_REGION;
  const accessKeyId = input.accessKeyId ?? TEST_ACCESS_KEY;
  const secretAccessKey = input.secretAccessKey ?? TEST_SECRET_KEY;
  const dateStamp = input.amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const parsedUrl = new URL(input.url);
  const payloadHash = input.payloadHash ?? EMPTY_SHA256;

  const headerMap = new Map<string, string>();
  headerMap.set("host", parsedUrl.host);
  headerMap.set("x-amz-date", input.amzDate);
  if (!input.omitContentSha256Header) {
    headerMap.set("x-amz-content-sha256", payloadHash);
  }
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    headerMap.set(k.toLowerCase(), v);
  }

  const sortedHeaderNames = Array.from(headerMap.keys()).sort();
  const canonicalHeaders = sortedHeaderNames
    .map(
      (name) =>
        `${name}:${headerMap
          .get(name)!
          .replace(/[\r\n]/g, " ")
          .replace(/[ \t]+/g, " ")
          .trim()}\n`
    )
    .join("");
  const signedHeaders = sortedHeaderNames.join(";");

  const canonicalUri = parsedUrl.pathname
    .split("/")
    .map((seg) => encodeS3UriSegment(decodeURIComponent(seg)))
    .join("/");

  const queryPairs: Array<[string, string]> = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    queryPairs.push([encodeS3UriSegment(k), encodeS3UriSegment(v)]);
  }
  queryPairs.sort((a, b) =>
    a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
  );
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalRequest =
    `${input.method.toUpperCase()}\n` +
    `${canonicalUri}\n` +
    `${canonicalQuery}\n` +
    `${canonicalHeaders}\n` +
    `${signedHeaders}\n` +
    `${payloadHash}`;

  const stringToSign =
    `AWS4-HMAC-SHA256\n` +
    `${input.amzDate}\n` +
    `${scope}\n` +
    `${sha256Hex(canonicalRequest)}`;

  const signingKey = deriveSigV4SigningKey(secretAccessKey, dateStamp, region, "s3");
  const signature = hmacSha256Hex(signingKey, stringToSign);

  const reqHeaders = new Headers();
  for (const [k, v] of headerMap.entries()) {
    if (k !== "host") {
      reqHeaders.set(k, v);
    }
  }
  reqHeaders.set(
    "authorization",
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  );

  const req = new Request(input.url, {
    method: input.method,
    headers: reqHeaders,
  });

  return { req, signature, signingKey, scope };
}

function makeSlicedStream(
  payload: Uint8Array,
  sliceSizes: number[]
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let offset = 0;
      let idx = 0;
      while (offset < payload.length) {
        const size = sliceSizes[idx % sliceSizes.length]!;
        const end = Math.min(payload.length, offset + size);
        controller.enqueue(payload.subarray(offset, end));
        offset = end;
        idx++;
      }
      controller.close();
    },
  });
}

async function readStreamAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function buildAwsChunkedSignedPayload(input: {
  chunks: Uint8Array[];
  amzDate: string;
  scope: string;
  signingKey: Buffer;
  seedSignature: string;
  trailers?: Array<[string, string]>;
  signTrailers?: boolean;
  tamperChunkIndex?: number;
  tamperTrailerSignature?: boolean;
}): Uint8Array {
  const buffers: Buffer[] = [];
  let prevSig = input.seedSignature;

  for (let i = 0; i < input.chunks.length; i++) {
    const chunk = input.chunks[i]!;
    const chunkHash = sha256Hex(chunk);
    const sts =
      `AWS4-HMAC-SHA256-PAYLOAD\n` +
      `${input.amzDate}\n` +
      `${input.scope}\n` +
      `${prevSig}\n` +
      `${EMPTY_SHA256}\n` +
      `${chunkHash}`;
    const sig = hmacSha256Hex(input.signingKey, sts);
    prevSig = sig;

    const emittedChunk =
      input.tamperChunkIndex === i
        ? Buffer.from(chunk.map((b, idx) => (idx === 0 ? b ^ 0xff : b)))
        : Buffer.from(chunk);

    buffers.push(Buffer.from(`${chunk.length.toString(16)};chunk-signature=${sig}\r\n`));
    buffers.push(emittedChunk);
    buffers.push(Buffer.from("\r\n"));
  }

  // Final 0-byte chunk
  const finalSts =
    `AWS4-HMAC-SHA256-PAYLOAD\n` +
    `${input.amzDate}\n` +
    `${input.scope}\n` +
    `${prevSig}\n` +
    `${EMPTY_SHA256}\n` +
    `${EMPTY_SHA256}`;
  const finalSig = hmacSha256Hex(input.signingKey, finalSts);
  prevSig = finalSig;
  buffers.push(Buffer.from(`0;chunk-signature=${finalSig}\r\n`));

  if (input.trailers && input.trailers.length > 0) {
    for (const [k, v] of input.trailers) {
      buffers.push(Buffer.from(`${k}:${v}\r\n`));
    }
    if (input.signTrailers) {
      const sorted = input.trailers
        .map(([k, v]) => [k.toLowerCase(), v.trim()] as [string, string])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      const canonicalTrailers = sorted.map(([k, v]) => `${k}:${v}\n`).join("");
      const trailerSts =
        `AWS4-HMAC-SHA256-TRAILER\n` +
        `${input.amzDate}\n` +
        `${input.scope}\n` +
        `${prevSig}\n` +
        `${sha256Hex(canonicalTrailers)}`;
      let trailerSig = hmacSha256Hex(input.signingKey, trailerSts);
      if (input.tamperTrailerSignature) {
        trailerSig = (trailerSig[0] === "0" ? "1" : "0") + trailerSig.slice(1);
      }
      buffers.push(Buffer.from(`x-amz-trailer-signature:${trailerSig}\r\n`));
    }
  }

  buffers.push(Buffer.from("\r\n"));
  return Buffer.concat(buffers);
}

// ---------------------------------------------------------------------------
// 1. S3 XML Builders & Strict Non-DTD Parsers
// ---------------------------------------------------------------------------

describe("s3Xml builders", () => {
  it("escapes XML special characters and strips illegal XML 1.0 control chars", () => {
    const raw = `a&b<c>"d"'e'\u0000\u0001\u0008\u000B\u000C\u001F\t\n\r😀\uD800`;
    expect(escapeXml(raw)).toBe("a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;\t\n\r😀");
  });

  it("builds Error XML with and without Resource", () => {
    const withRes = buildS3ErrorXml({
      code: "NoSuchKey",
      message: "The specified key <foo&bar> does not exist.",
      resource: "/my-bucket/foo&bar",
      requestId: "req-123",
    });
    expect(withRes).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(withRes).toContain("<Code>NoSuchKey</Code>");
    expect(withRes).toContain(
      "<Message>The specified key &lt;foo&amp;bar&gt; does not exist.</Message>"
    );
    expect(withRes).toContain("<Resource>/my-bucket/foo&amp;bar</Resource>");
    expect(withRes).toContain("<RequestId>req-123</RequestId>");

    const withoutRes = buildS3ErrorXml({
      code: "AccessDenied",
      message: "Denied",
      requestId: "req-456",
    });
    expect(withoutRes).not.toContain("<Resource>");
  });

  it("builds ListAllMyBucketsResult XML", () => {
    const xml = buildListAllMyBucketsXml({
      ownerId: "user-1",
      ownerDisplayName: "Alice & Bob",
      buckets: [
        { name: "photos", creationDate: "2026-01-01T00:00:00.000Z" },
        { name: "backups", creationDate: "2026-02-01T00:00:00.000Z" },
      ],
    });
    expect(xml).toContain('xmlns="http://s3.amazonaws.com/doc/2006-03-01/"');
    expect(xml).toContain("<ID>user-1</ID><DisplayName>Alice &amp; Bob</DisplayName>");
    expect(xml).toContain("<Name>photos</Name>");
    expect(xml).toContain("<Name>backups</Name>");
  });

  it("builds ListBucketV2 XML with and without encodingType=url", () => {
    const plain = buildListBucketV2Xml({
      name: "docs",
      prefix: "folder/a & b/",
      delimiter: "/",
      maxKeys: 100,
      isTruncated: true,
      keyCount: 2,
      continuationToken: "tok+1",
      nextContinuationToken: "tok/2+next",
      startAfter: "folder/a & b/0",
      contents: [
        {
          key: "folder/a & b/xin chào (1).txt",
          lastModified: "2026-06-15T12:00:00.000Z",
          etag: '"abc123"',
          size: 42,
        },
      ],
      commonPrefixes: ["folder/a & b/sub dir/"],
    });
    expect(plain).not.toContain("<EncodingType>");
    expect(plain).toContain("<Key>folder/a &amp; b/xin chào (1).txt</Key>");
    expect(plain).toContain("<ETag>&quot;abc123&quot;</ETag>");
    expect(plain).toContain("<StorageClass>STANDARD</StorageClass>");

    const urlEncoded = buildListBucketV2Xml({
      name: "docs",
      prefix: "folder/a & b/",
      delimiter: "/",
      maxKeys: 100,
      isTruncated: true,
      keyCount: 2,
      continuationToken: "tok+1",
      nextContinuationToken: "tok/2+next",
      startAfter: "folder/a & b/0",
      encodingType: "url",
      contents: [
        {
          key: "folder/a & b/xin chào (1).txt",
          lastModified: "2026-06-15T12:00:00.000Z",
          etag: '"abc123"',
          size: 42,
          storageClass: "GLACIER",
        },
      ],
      commonPrefixes: ["folder/a & b/sub dir/"],
    });
    expect(urlEncoded).toContain("<EncodingType>url</EncodingType>");
    // Preserves `/` while percent-encoding spaces, `&`, `(`, `)`, `+`, UTF-8
    expect(urlEncoded).toContain("<Prefix>folder/a%20%26%20b/</Prefix>");
    expect(urlEncoded).toContain("<Delimiter>/</Delimiter>");
    expect(urlEncoded).toContain("<ContinuationToken>tok%2B1</ContinuationToken>");
    expect(urlEncoded).toContain(
      "<NextContinuationToken>tok/2%2Bnext</NextContinuationToken>"
    );
    expect(urlEncoded).toContain(
      "<Key>folder/a%20%26%20b/xin%20ch%C3%A0o%20%281%29.txt</Key>"
    );
    expect(urlEncoded).toContain(
      "<CommonPrefixes><Prefix>folder/a%20%26%20b/sub%20dir/</Prefix></CommonPrefixes>"
    );
    expect(urlEncoded).toContain("<StorageClass>GLACIER</StorageClass>");
  });

  it("builds ListBucketV1 XML with marker, nextMarker, and encodingType=url", () => {
    const xml = buildListBucketV1Xml({
      name: "media",
      prefix: "v1/a+b/",
      delimiter: "/",
      marker: "v1/a+b/01.jpg",
      nextMarker: "v1/a+b/02.jpg",
      maxKeys: 50,
      isTruncated: true,
      encodingType: "url",
      contents: [
        {
          key: "v1/a+b/02.jpg",
          lastModified: "2026-06-15T12:00:00.000Z",
          etag: '"etag2"',
          size: 1024,
        },
      ],
      commonPrefixes: ["v1/a+b/sub/"],
    });
    expect(xml).toContain("<Marker>v1/a%2Bb/01.jpg</Marker>");
    expect(xml).toContain("<NextMarker>v1/a%2Bb/02.jpg</NextMarker>");
    expect(xml).toContain("<EncodingType>url</EncodingType>");
    expect(xml).toContain("<IsTruncated>true</IsTruncated>");
  });

  it("builds multipart, copy, and delete XML responses", () => {
    const initXml = buildInitiateMultipartUploadXml({
      bucket: "bkt",
      key: "a/b&c.bin",
      uploadId: "up-1",
    });
    expect(initXml).toContain("<UploadId>up-1</UploadId>");
    expect(initXml).toContain("<Key>a/b&amp;c.bin</Key>");

    const listPartsXml = buildListPartsXml({
      bucket: "bkt",
      key: "file.bin",
      uploadId: "up-1",
      maxParts: 1000,
      isTruncated: false,
      partNumberMarker: 0,
      nextPartNumberMarker: 2,
      parts: [
        {
          partNumber: 1,
          lastModified: "2026-06-15T12:00:00.000Z",
          etag: '"p1"',
          size: 5242880,
        },
      ],
    });
    expect(listPartsXml).toContain("<PartNumber>1</PartNumber>");
    expect(listPartsXml).toContain("<NextPartNumberMarker>2</NextPartNumberMarker>");

    const completeXml = buildCompleteMultipartUploadXml({
      location: "http://localhost/bkt/file.bin",
      bucket: "bkt",
      key: "file.bin",
      etag: '"final-2"',
    });
    expect(completeXml).toContain("<Location>http://localhost/bkt/file.bin</Location>");
    expect(completeXml).toContain("<ETag>&quot;final-2&quot;</ETag>");

    const listUploadsXml = buildListMultipartUploadsXml({
      bucket: "bkt",
      prefix: "uploads/",
      maxUploads: 100,
      isTruncated: false,
      uploads: [
        { key: "uploads/video.mp4", uploadId: "u-9", initiated: "2026-06-15T10:00:00.000Z" },
      ],
    });
    expect(listUploadsXml).toContain("<Prefix>uploads/</Prefix>");
    expect(listUploadsXml).toContain("<UploadId>u-9</UploadId>");

    const copyXml = buildCopyObjectResultXml({
      etag: '"copied"',
      lastModified: "2026-06-15T12:00:00.000Z",
    });
    expect(copyXml).toContain("<CopyObjectResult");
    expect(copyXml).toContain("<ETag>&quot;copied&quot;</ETag>");

    const delXml = buildDeleteResultXml({
      deleted: [{ key: "a/1.txt" }],
      errors: [{ key: "a/2.txt", code: "AccessDenied", message: "Forbidden" }],
    });
    expect(delXml).toContain("<Deleted><Key>a/1.txt</Key></Deleted>");
    expect(delXml).toContain(
      "<Error><Key>a/2.txt</Key><Code>AccessDenied</Code><Message>Forbidden</Message></Error>"
    );
  });
});

describe("s3Xml strict non-DTD parsers", () => {
  it("parses CompleteMultipartUpload XML with namespaces, entities, and reversed tag order", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <ns0:CompleteMultipartUpload xmlns:ns0="http://s3.amazonaws.com/doc/2006-03-01/">
        <ns0:Part>
          <ns0:PartNumber>1</ns0:PartNumber>
          <ns0:ETag>&quot;etag-one&quot;</ns0:ETag>
        </ns0:Part>
        <ns0:Part>
          <ns0:ETag>&#34;etag-two&#x22;</ns0:ETag>
          <ns0:PartNumber>2</ns0:PartNumber>
        </ns0:Part>
      </ns0:CompleteMultipartUpload>`;
    expect(parseCompleteMultipartUploadXml(xml)).toEqual([
      { partNumber: 1, etag: '"etag-one"' },
      { partNumber: 2, etag: '"etag-two"' },
    ]);
  });

  it("rejects invalid PartNumber, empty ETag, and missing parts in CompleteMultipartUpload", () => {
    expect(() =>
      parseCompleteMultipartUploadXml(
        `<CompleteMultipartUpload><Part><PartNumber>0</PartNumber><ETag>"a"</ETag></Part></CompleteMultipartUpload>`
      )
    ).toThrow(S3XmlParseError);

    expect(() =>
      parseCompleteMultipartUploadXml(
        `<CompleteMultipartUpload><Part><PartNumber>10001</PartNumber><ETag>"a"</ETag></Part></CompleteMultipartUpload>`
      )
    ).toThrow(S3XmlParseError);

    expect(() =>
      parseCompleteMultipartUploadXml(
        `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>   </ETag></Part></CompleteMultipartUpload>`
      )
    ).toThrow(S3XmlParseError);

    expect(() =>
      parseCompleteMultipartUploadXml(`<CompleteMultipartUpload></CompleteMultipartUpload>`)
    ).toThrow(S3XmlParseError);
  });

  it("parses DeleteObjects XML with Quiet, XML entities, numeric refs, and preserved spaces", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
        <Quiet>true</Quiet>
        <Object><Key>folder/a &amp; b &lt;c&gt;.txt</Key></Object>
        <Object><Key> leading &amp;lt; &#x2603; trailing </Key></Object>
      </Delete>`;
    expect(parseDeleteObjectsXml(xml)).toEqual({
      quiet: true,
      objects: [
        { key: "folder/a & b <c>.txt" },
        { key: " leading &lt; ☃ trailing " },
      ],
    });
  });

  it("enforces max 1000 objects limit in DeleteObjects XML", () => {
    const items = Array.from(
      { length: 1001 },
      (_, i) => `<Object><Key>k-${i}</Key></Object>`
    ).join("");
    expect(() => parseDeleteObjectsXml(`<Delete>${items}</Delete>`)).toThrow(
      S3XmlParseError
    );
  });

  it("rejects XXE / DTD / ENTITY / ELEMENT / ATTLIST payloads before parsing", () => {
    const payloads = [
      `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Delete><Object><Key>&xxe;</Key></Object></Delete>`,
      `<!ENTITY lol "lol"><CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>a</ETag></Part></CompleteMultipartUpload>`,
      `<!ELEMENT Delete ANY><Delete><Object><Key>a</Key></Object></Delete>`,
      `<!ATTLIST Delete id ID #IMPLIED><Delete><Object><Key>a</Key></Object></Delete>`,
      `<!doctype html><Delete><Object><Key>a</Key></Object></Delete>`,
    ];
    for (const payload of payloads) {
      expect(() => parseDeleteObjectsXml(payload)).toThrow(S3XmlParseError);
      expect(() => parseCompleteMultipartUploadXml(payload)).toThrow(
        S3XmlParseError
      );
    }
  });

  it("rejects unknown custom entity references", () => {
    expect(() =>
      parseDeleteObjectsXml(`<Delete><Object><Key>&custom;</Key></Object></Delete>`)
    ).toThrow(S3XmlParseError);
  });
});

// ---------------------------------------------------------------------------
// 2. AWS SigV4 Header Auth, Real AWS SDK Presigned URLs, & Scope Enforcement
// ---------------------------------------------------------------------------

describe("s3Auth URI encoding and SigV4 header verification", () => {
  it("encodes RFC 3986 segments and preserves slashes in paths", () => {
    expect(encodeS3UriSegment("a b+c!(d)'e'*~_-.")).toBe(
      "a%20b%2Bc%21%28d%29%27e%27%2A~_-."
    );
    expect(encodeS3UriPath("/my-bucket/folder/xin chào (1)+2.txt")).toBe(
      "/my-bucket/folder/xin%20ch%C3%A0o%20%281%29%2B2.txt"
    );
  });

  it("verifies SigV4 header requests with spaces, +, parentheses, UTF-8, and multi-param query", () => {
    const { nowMs, amzDate } = makeFixedDate();
    const encodedPath = encodeS3UriPath(
      "/my-bucket/thư mục/file (1) + copy.txt"
    );
    const url = `http://localhost:3000${encodedPath}?delimiter=%2F&list-type=2&prefix=a%20b%2Bc&uploads`;
    const { req } = createSignedRequest({
      method: "GET",
      url,
      amzDate,
      headers: { "x-amz-meta-note": "  hello    world  " },
    });

    const ctx = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });

    expect(ctx.authMode).toBe("header");
    expect(ctx.accessKeyId).toBe(TEST_ACCESS_KEY);
    expect(ctx.userId).toBe("user-1");
    expect(ctx.payloadMode).toBe("sha256");
    expect(ctx.expectedPayloadSha256).toBe(EMPTY_SHA256);
  });

  it("verifies real SignatureV4 signatures produced by @smithy/signature-v4", async () => {
    const { date, nowMs } = makeFixedDate();
    const signer = new SignatureV4({
      credentials: {
        accessKeyId: TEST_ACCESS_KEY,
        secretAccessKey: TEST_SECRET_KEY,
      },
      region: TEST_REGION,
      service: "s3",
      sha256: class NodeSha256 {
        private hash: crypto.Hash | crypto.Hmac;
        private readonly secretKey?: Buffer;
        constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
          if (secret !== undefined) {
            this.secretKey =
              typeof secret === "string"
                ? Buffer.from(secret)
                : ArrayBuffer.isView(secret)
                  ? Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength)
                  : Buffer.from(secret);
            this.hash = crypto.createHmac("sha256", this.secretKey);
          } else {
            this.hash = crypto.createHash("sha256");
          }
        }
        update(data: string | ArrayBuffer | ArrayBufferView) {
          if (typeof data === "string") {
            this.hash.update(data);
          } else if (ArrayBuffer.isView(data)) {
            this.hash.update(
              Buffer.from(data.buffer, data.byteOffset, data.byteLength)
            );
          } else {
            this.hash.update(Buffer.from(data));
          }
        }
        async digest() {
          return new Uint8Array(this.hash.digest());
        }
        reset() {
          this.hash = this.secretKey
            ? crypto.createHmac("sha256", this.secretKey)
            : crypto.createHash("sha256");
        }
      },
      uriEscapePath: false,
    });

    const body = "hello discord vault s3";
    const path = encodeS3UriPath("/test-bucket/ảnh/tài liệu (2026) + final.txt");
    const signed = await signer.sign(
      {
        method: "PUT",
        protocol: "http:",
        hostname: "127.0.0.1",
        port: 8787,
        path,
        query: { partNumber: "3", uploadId: "up+id/123" },
        headers: {
          host: "127.0.0.1:8787",
          "content-type": "text/plain",
          "x-amz-content-sha256": sha256Hex(body),
        },
        body,
      },
      { signingDate: date }
    );

    const reqUrl = new URL(`http://127.0.0.1:8787${signed.path}`);
    reqUrl.searchParams.set("partNumber", "3");
    reqUrl.searchParams.set("uploadId", "up+id/123");

    const headers = new Headers();
    for (const [k, v] of Object.entries(signed.headers)) {
      if (k.toLowerCase() !== "host") {
        headers.set(k, v);
      }
    }
    const req = new Request(reqUrl.toString(), {
      method: "PUT",
      headers,
    });

    const ctx = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });

    expect(ctx.authMode).toBe("header");
    expect(ctx.payloadMode).toBe("sha256");
    expect(ctx.expectedPayloadSha256).toBe(sha256Hex(body));
  });

  it("rejects wrong secret, unknown key, disabled key, wrong region, and skewed timestamps", () => {
    const { nowMs, amzDate } = makeFixedDate();
    const url = "http://localhost:3000/bucket/key.txt";

    // Wrong secret
    const badSecret = createSignedRequest({
      method: "GET",
      url,
      amzDate,
      secretAccessKey: "WRONG_SECRET_KEY",
    });
    expect(() =>
      verifyS3RequestAuth(badSecret.req, {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs,
      })
    ).toThrowError(expect.objectContaining({ status: 403, code: "SignatureDoesNotMatch" }));

    // Unknown key
    const unknownKey = createSignedRequest({
      method: "GET",
      url,
      amzDate,
      accessKeyId: "AKIADOESNOTEXIST",
    });
    expect(() =>
      verifyS3RequestAuth(unknownKey.req, {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs,
      })
    ).toThrowError(expect.objectContaining({ status: 403, code: "InvalidAccessKeyId" }));

    // Disabled key
    const validReq = createSignedRequest({ method: "GET", url, amzDate }).req;
    expect(() =>
      verifyS3RequestAuth(validReq, {
        region: TEST_REGION,
        lookup: makeLookup({ disabled: true }),
        nowMs,
      })
    ).toThrowError(expect.objectContaining({ status: 403, code: "InvalidAccessKeyId" }));

    // Wrong region
    const wrongRegion = createSignedRequest({
      method: "GET",
      url,
      amzDate,
      region: "ap-southeast-1",
    });
    expect(() =>
      verifyS3RequestAuth(wrongRegion.req, {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs,
      })
    ).toThrowError(
      expect.objectContaining({ status: 400, code: "AuthorizationHeaderMalformed" })
    );

    // Clock skew (> 15 minutes past and future)
    expect(() =>
      verifyS3RequestAuth(validReq, {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs: nowMs + 16 * 60 * 1000,
      })
    ).toThrowError(expect.objectContaining({ status: 403, code: "RequestTimeTooSkewed" }));

    expect(() =>
      verifyS3RequestAuth(validReq, {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs: nowMs - 16 * 60 * 1000,
      })
    ).toThrowError(expect.objectContaining({ status: 403, code: "RequestTimeTooSkewed" }));
  });

  it("enforces read/write scope and allowedBuckets restrictions", () => {
    const { nowMs, amzDate } = makeFixedDate();
    const { req } = createSignedRequest({
      method: "GET",
      url: "http://localhost:3000/allowed-bkt/file.txt",
      amzDate,
    });

    const readOnlyCtx = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup({
        scope: "read",
        allowedBuckets: ["allowed-bkt"],
      }),
      nowMs,
    });

    expect(() =>
      assertS3BucketPermission(readOnlyCtx, "allowed-bkt", "read")
    ).not.toThrow();

    expect(() =>
      assertS3BucketPermission(readOnlyCtx, "allowed-bkt", "write")
    ).toThrowError(expect.objectContaining({ status: 403, code: "AccessDenied" }));

    expect(() =>
      assertS3BucketPermission(readOnlyCtx, "other-bkt", "read")
    ).toThrowError(expect.objectContaining({ status: 403, code: "AccessDenied" }));
  });
});

describe("s3Auth real @aws-sdk/s3-request-presigner verification", () => {
  const s3 = new S3Client({
    region: TEST_REGION,
    endpoint: "http://127.0.0.1:9000",
    forcePathStyle: true,
    credentials: {
      accessKeyId: TEST_ACCESS_KEY,
      secretAccessKey: TEST_SECRET_KEY,
    },
  });

  it("verifies real presigned GetObjectCommand URLs with spaces, +, parentheses, and Vietnamese UTF-8", async () => {
    const signingDate = new Date("2026-06-15T12:00:00Z");
    const presignedUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: "vault-bucket",
        Key: "tài liệu/hợp đồng (bản 1) + phụ lục.pdf",
      }),
      { expiresIn: 300, signingDate }
    );

    const req = new Request(presignedUrl, { method: "GET" });
    const ctx = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs: signingDate.getTime() + 60_000,
    });

    expect(ctx.authMode).toBe("presigned");
    expect(ctx.payloadMode).toBe("unsigned");
    expect(ctx.accessKeyId).toBe(TEST_ACCESS_KEY);

    // Reject once expired
    expect(() =>
      verifyS3RequestAuth(req, {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs: signingDate.getTime() + 301_000,
      })
    ).toThrowError(
      expect.objectContaining({
        status: 403,
        code: "AccessDenied",
        message: "Request has expired",
      })
    );

    // Reject far-future signingDate
    expect(() =>
      verifyS3RequestAuth(req, {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs: signingDate.getTime() - 20 * 60 * 1000,
      })
    ).toThrowError(
      expect.objectContaining({ status: 403, code: "RequestTimeTooSkewed" })
    );
  });

  it("verifies real presigned PutObjectCommand and ListObjectsV2Command URLs and rejects tampered params", async () => {
    const signingDate = new Date("2026-06-15T12:00:00Z");
    const putUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: "vault-bucket",
        Key: "uploads/test file+1 (final).bin",
        ContentType: "application/octet-stream",
      }),
      { expiresIn: 600, signingDate }
    );

    const putReq = new Request(putUrl, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
    });
    const putCtx = verifyS3RequestAuth(putReq, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs: signingDate.getTime() + 10_000,
    });
    expect(putCtx.authMode).toBe("presigned");
    expect(putCtx.payloadMode).toBe("unsigned");

    // Tampering with HTTP method must fail signature verification
    expect(() =>
      verifyS3RequestAuth(new Request(putUrl, { method: "DELETE" }), {
        region: TEST_REGION,
        lookup: makeLookup(),
        nowMs: signingDate.getTime() + 10_000,
      })
    ).toThrowError(
      expect.objectContaining({ status: 403, code: "SignatureDoesNotMatch" })
    );

    // Tampering with query parameter must fail signature verification
    const tamperedUrl = new URL(putUrl);
    tamperedUrl.searchParams.set("X-Amz-Expires", "999");
    expect(() =>
      verifyS3RequestAuth(
        new Request(tamperedUrl.toString(), {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
        }),
        {
          region: TEST_REGION,
          lookup: makeLookup(),
          nowMs: signingDate.getTime() + 10_000,
        }
      )
    ).toThrowError(
      expect.objectContaining({ status: 403, code: "SignatureDoesNotMatch" })
    );

    // Real presigned ListObjectsV2Command with prefix & delimiter
    const listUrl = await getSignedUrl(
      s3,
      new ListObjectsV2Command({
        Bucket: "vault-bucket",
        Prefix: "a b/c+d/",
        Delimiter: "/",
        MaxKeys: 25,
      }),
      { expiresIn: 120, signingDate }
    );
    const listCtx = verifyS3RequestAuth(new Request(listUrl, { method: "GET" }), {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs: signingDate.getTime() + 5_000,
    });
    expect(listCtx.authMode).toBe("presigned");
  });
});

// ---------------------------------------------------------------------------
// 3. Streaming Payload Verification & aws-chunked Decoder
// ---------------------------------------------------------------------------

describe("wrapS3PayloadStream", () => {
  it("passes unsigned streams through unchanged", async () => {
    const { nowMs, amzDate } = makeFixedDate();
    const { req } = createSignedRequest({
      method: "PUT",
      url: "http://localhost:3000/bkt/file.bin",
      amzDate,
      payloadHash: "UNSIGNED-PAYLOAD",
    });
    const auth = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });

    const data = Buffer.from("unsigned payload bytes");
    const rawStream = makeSlicedStream(data, [5, 7]);
    const wrapped = wrapS3PayloadStream(rawStream, auth);
    expect(wrapped).toBe(rawStream);
    expect((await readStreamAll(wrapped!)).equals(data)).toBe(true);
  });

  it("verifies sha256 payload streams and rejects mismatches and invalid null bodies", async () => {
    const { nowMs, amzDate } = makeFixedDate();
    const payload = Buffer.from("exact sha256 verified payload");
    const { req } = createSignedRequest({
      method: "PUT",
      url: "http://localhost:3000/bkt/file.bin",
      amzDate,
      payloadHash: sha256Hex(payload),
    });
    const auth = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });

    // Valid body
    const wrappedOk = wrapS3PayloadStream(makeSlicedStream(payload, [3, 4, 1]), auth)!;
    expect((await readStreamAll(wrappedOk)).equals(payload)).toBe(true);

    // Mismatched body
    const tampered = Buffer.from("exact sha256 verified payloae");
    const wrappedBad = wrapS3PayloadStream(makeSlicedStream(tampered, [7]), auth)!;
    await expect(readStreamAll(wrappedBad)).rejects.toMatchObject({
      status: 400,
      code: "XAmzContentSHA256Mismatch",
    });

    // Null body with non-empty expected hash throws synchronously
    expect(() => wrapS3PayloadStream(null, auth)).toThrowError(
      expect.objectContaining({ status: 400, code: "XAmzContentSHA256Mismatch" })
    );

    // Null body with empty expected hash returns null
    const emptyAuth: S3AuthenticatedContext = {
      ...auth,
      expectedPayloadSha256: EMPTY_SHA256,
    };
    expect(wrapS3PayloadStream(null, emptyAuth)).toBeNull();
  });

  it("decodes and verifies STREAMING-AWS4-HMAC-SHA256-PAYLOAD across 1-byte and tiny slice boundaries", async () => {
    const { nowMs, amzDate } = makeFixedDate();
    const chunk1 = crypto.randomBytes(127);
    const chunk2 = crypto.randomBytes(259);
    const chunk3 = Buffer.from("final-utf8-chunk-xin-chào");
    const fullExpected = Buffer.concat([chunk1, chunk2, chunk3]);

    const { req } = createSignedRequest({
      method: "PUT",
      url: "http://localhost:3000/bkt/chunked.bin",
      amzDate,
      payloadHash: "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
      headers: {
        "x-amz-decoded-content-length": String(fullExpected.length),
      },
    });
    const auth = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });
    expect(auth.payloadMode).toBe("aws-chunked-signed");
    expect(auth.decodedContentLength).toBe(fullExpected.length);

    const wireBytes = buildAwsChunkedSignedPayload({
      chunks: [chunk1, chunk2, chunk3],
      amzDate: auth.amzDate,
      scope: auth.credentialScope,
      signingKey: auth.signingKey,
      seedSignature: auth.signature,
    });

    // Feed 1 byte at a time to thoroughly stress CRLF & header line splitting!
    const wrapped1Byte = wrapS3PayloadStream(makeSlicedStream(wireBytes, [1]), auth)!;
    const out1Byte = await readStreamAll(wrapped1Byte);
    expect(out1Byte.equals(fullExpected)).toBe(true);

    // Feed irregular small slices
    const wrappedIrregular = wrapS3PayloadStream(
      makeSlicedStream(wireBytes, [2, 5, 1, 13, 3, 7]),
      auth
    )!;
    const outIrregular = await readStreamAll(wrappedIrregular);
    expect(outIrregular.equals(fullExpected)).toBe(true);

    // Tampered chunk bytes MUST fail immediately with SignatureDoesNotMatch
    const tamperedWire = buildAwsChunkedSignedPayload({
      chunks: [chunk1, chunk2, chunk3],
      amzDate: auth.amzDate,
      scope: auth.credentialScope,
      signingKey: auth.signingKey,
      seedSignature: auth.signature,
      tamperChunkIndex: 1,
    });
    const wrappedTampered = wrapS3PayloadStream(
      makeSlicedStream(tamperedWire, [3, 11, 2]),
      auth
    )!;
    await expect(readStreamAll(wrappedTampered)).rejects.toMatchObject({
      status: 403,
      code: "SignatureDoesNotMatch",
    });

    // Truncated stream MUST fail with IncompleteBody
    const truncatedWire = wireBytes.subarray(0, wireBytes.length - 5);
    const wrappedTruncated = wrapS3PayloadStream(
      makeSlicedStream(truncatedWire, [17]),
      auth
    )!;
    await expect(readStreamAll(wrappedTruncated)).rejects.toMatchObject({
      status: 400,
      code: "IncompleteBody",
    });
  });

  it("decodes STREAMING-UNSIGNED-PAYLOAD-TRAILER with x-amz-checksum-crc32 trailer (AWS SDK v3 style)", async () => {
    const { nowMs, amzDate } = makeFixedDate();
    const partA = Buffer.from("Hello from AWS SDK v3 ");
    const partB = Buffer.from("unsigned streaming trailer upload!");
    const fullExpected = Buffer.concat([partA, partB]);

    const { req } = createSignedRequest({
      method: "PUT",
      url: "http://localhost:3000/bkt/sdk-v3.txt",
      amzDate,
      payloadHash: "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
      headers: {
        "content-encoding": "aws-chunked",
        "x-amz-decoded-content-length": String(fullExpected.length),
        "x-amz-trailer": "x-amz-checksum-crc32",
      },
    });
    const auth = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });
    expect(auth.payloadMode).toBe("aws-chunked-unsigned-trailer");

    const wire = Buffer.concat([
      Buffer.from(`${partA.length.toString(16)}\r\n`),
      partA,
      Buffer.from("\r\n"),
      Buffer.from(`${partB.length.toString(16)}\r\n`),
      partB,
      Buffer.from("\r\n"),
      Buffer.from("0\r\n"),
      Buffer.from("x-amz-checksum-crc32:AAAAAA==\r\n"),
      Buffer.from("\r\n"),
    ]);

    const wrapped = wrapS3PayloadStream(makeSlicedStream(wire, [1, 2, 3]), auth)!;
    const decoded = await readStreamAll(wrapped);
    expect(decoded.equals(fullExpected)).toBe(true);
  });

  it("verifies STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER and rejects invalid trailer signature", async () => {
    const { nowMs, amzDate } = makeFixedDate();
    const partA = Buffer.from("signed-chunk-1-");
    const partB = Buffer.from("signed-chunk-2");
    const fullExpected = Buffer.concat([partA, partB]);

    const { req } = createSignedRequest({
      method: "PUT",
      url: "http://localhost:3000/bkt/signed-trailer.bin",
      amzDate,
      payloadHash: "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER",
      headers: {
        "content-encoding": "aws-chunked",
        "x-amz-decoded-content-length": String(fullExpected.length),
        "x-amz-trailer": "x-amz-checksum-crc32",
      },
    });
    const auth = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });
    expect(auth.payloadMode).toBe("aws-chunked-signed-trailer");

    const validWire = buildAwsChunkedSignedPayload({
      chunks: [partA, partB],
      amzDate: auth.amzDate,
      scope: auth.credentialScope,
      signingKey: auth.signingKey,
      seedSignature: auth.signature,
      trailers: [["x-amz-checksum-crc32", "d98a7c12"]],
      signTrailers: true,
    });

    const decoded = await readStreamAll(
      wrapS3PayloadStream(makeSlicedStream(validWire, [1, 4, 2]), auth)!
    );
    expect(decoded.equals(fullExpected)).toBe(true);

    // Invalid trailer signature MUST fail with 403 SignatureDoesNotMatch
    const badTrailerWire = buildAwsChunkedSignedPayload({
      chunks: [partA, partB],
      amzDate: auth.amzDate,
      scope: auth.credentialScope,
      signingKey: auth.signingKey,
      seedSignature: auth.signature,
      trailers: [["x-amz-checksum-crc32", "d98a7c12"]],
      signTrailers: true,
      tamperTrailerSignature: true,
    });
    await expect(
      readStreamAll(
        wrapS3PayloadStream(makeSlicedStream(badTrailerWire, [5]), auth)!
      )
    ).rejects.toMatchObject({
      status: 403,
      code: "SignatureDoesNotMatch",
    });

    // Missing x-amz-trailer-signature when trailers exist MUST also fail
    const missingSigTrailerWire = buildAwsChunkedSignedPayload({
      chunks: [partA, partB],
      amzDate: auth.amzDate,
      scope: auth.credentialScope,
      signingKey: auth.signingKey,
      seedSignature: auth.signature,
      trailers: [["x-amz-checksum-crc32", "d98a7c12"]],
      signTrailers: false,
    });
    await expect(
      readStreamAll(
        wrapS3PayloadStream(makeSlicedStream(missingSigTrailerWire, [8]), auth)!
      )
    ).rejects.toMatchObject({
      status: 403,
      code: "SignatureDoesNotMatch",
    });
  });

  it("rejects decodedContentLength mismatch in aws-chunked streams", async () => {
    const { nowMs, amzDate } = makeFixedDate();
    const { req } = createSignedRequest({
      method: "PUT",
      url: "http://localhost:3000/bkt/len-mismatch.txt",
      amzDate,
      payloadHash: "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
      headers: {
        "x-amz-decoded-content-length": "999",
      },
    });
    const auth = verifyS3RequestAuth(req, {
      region: TEST_REGION,
      lookup: makeLookup(),
      nowMs,
    });

    const wire = Buffer.from("5\r\nhello\r\n0\r\n\r\n");
    await expect(
      readStreamAll(wrapS3PayloadStream(makeSlicedStream(wire, [4]), auth)!)
    ).rejects.toMatchObject({
      status: 400,
      code: "IncompleteBody",
    });

    expect(() => wrapS3PayloadStream(null, auth)).toThrow(S3AuthError);
  });
});
