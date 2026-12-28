export const S3_XML_NS = "http://s3.amazonaws.com/doc/2006-03-01/";

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const MAX_DELETE_OBJECTS = 1000;
const MAX_PART_NUMBER = 10000;

export class S3XmlParseError extends Error {
  readonly status = 400;
  readonly code = "MalformedXML";

  constructor(message: string) {
    super(message);
    this.name = "S3XmlParseError";
  }
}

/**
 * Removes illegal XML 1.0 characters (control chars other than HT/LF/CR,
 * U+FFFE, U+FFFF, and unpaired UTF-16 surrogates).
 */
function stripIllegalXmlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);

    // Valid UTF-16 surrogate pair
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value[i]! + value[i + 1]!;
          i++;
          continue;
        }
      }
      // Unpaired high surrogate -> skip
      continue;
    }

    // Unpaired low surrogate -> skip
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }

    // XML 1.0 Char production: #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD]
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      out += value[i]!;
    }
  }
  return out;
}

export function escapeXml(value: string): string {
  return stripIllegalXmlChars(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&apos;";
      default:
        return ch;
    }
  });
}

function encodeS3UrlSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * Encodes an S3 key/prefix/token for XML responses when `encoding-type=url` is requested.
 * Preserves `/` separators per S3 specification while RFC-3986 percent-encoding everything else.
 */
function encodeS3XmlUrlValue(value: string): string {
  return value
    .split("/")
    .map((segment) => encodeS3UrlSegment(segment))
    .join("/");
}

function formatEncodedText(value: string, encodingType?: "url"): string {
  return escapeXml(encodingType === "url" ? encodeS3XmlUrlValue(value) : value);
}

export function buildS3ErrorXml(input: {
  code: string;
  message: string;
  resource?: string;
  requestId: string;
}): string {
  const resourcePart =
    input.resource !== undefined
      ? `<Resource>${escapeXml(input.resource)}</Resource>`
      : "";
  return (
    `${XML_DECLARATION}` +
    `<Error>` +
    `<Code>${escapeXml(input.code)}</Code>` +
    `<Message>${escapeXml(input.message)}</Message>` +
    resourcePart +
    `<RequestId>${escapeXml(input.requestId)}</RequestId>` +
    `</Error>`
  );
}

export function buildListAllMyBucketsXml(input: {
  ownerId: string;
  ownerDisplayName: string;
  buckets: Array<{ name: string; creationDate: string }>;
}): string {
  const bucketsXml = input.buckets
    .map(
      (b) =>
        `<Bucket>` +
        `<Name>${escapeXml(b.name)}</Name>` +
        `<CreationDate>${escapeXml(b.creationDate)}</CreationDate>` +
        `</Bucket>`
    )
    .join("");

  return (
    `${XML_DECLARATION}` +
    `<ListAllMyBucketsResult xmlns="${S3_XML_NS}">` +
    `<Owner>` +
    `<ID>${escapeXml(input.ownerId)}</ID>` +
    `<DisplayName>${escapeXml(input.ownerDisplayName)}</DisplayName>` +
    `</Owner>` +
    `<Buckets>${bucketsXml}</Buckets>` +
    `</ListAllMyBucketsResult>`
  );
}

export function buildListBucketV2Xml(input: {
  name: string;
  prefix: string;
  delimiter?: string;
  maxKeys: number;
  isTruncated: boolean;
  keyCount: number;
  continuationToken?: string;
  nextContinuationToken?: string;
  startAfter?: string;
  encodingType?: "url";
  contents: Array<{
    key: string;
    lastModified: string;
    etag: string;
    size: number;
    storageClass?: string;
  }>;
  commonPrefixes: string[];
}): string {
  const enc = input.encodingType;
  const parts: string[] = [
    XML_DECLARATION,
    `<ListBucketResult xmlns="${S3_XML_NS}">`,
    `<Name>${escapeXml(input.name)}</Name>`,
    `<Prefix>${formatEncodedText(input.prefix, enc)}</Prefix>`,
  ];

  if (input.delimiter !== undefined) {
    parts.push(`<Delimiter>${formatEncodedText(input.delimiter, enc)}</Delimiter>`);
  }
  if (input.startAfter !== undefined) {
    parts.push(`<StartAfter>${formatEncodedText(input.startAfter, enc)}</StartAfter>`);
  }
  if (input.continuationToken !== undefined) {
    parts.push(
      `<ContinuationToken>${formatEncodedText(input.continuationToken, enc)}</ContinuationToken>`
    );
  }
  if (input.nextContinuationToken !== undefined) {
    parts.push(
      `<NextContinuationToken>${formatEncodedText(input.nextContinuationToken, enc)}</NextContinuationToken>`
    );
  }

  parts.push(`<KeyCount>${input.keyCount}</KeyCount>`);
  parts.push(`<MaxKeys>${input.maxKeys}</MaxKeys>`);
  if (enc === "url") {
    parts.push(`<EncodingType>url</EncodingType>`);
  }
  parts.push(`<IsTruncated>${input.isTruncated ? "true" : "false"}</IsTruncated>`);

  for (const item of input.contents) {
    parts.push(
      `<Contents>` +
        `<Key>${formatEncodedText(item.key, enc)}</Key>` +
        `<LastModified>${escapeXml(item.lastModified)}</LastModified>` +
        `<ETag>${escapeXml(item.etag)}</ETag>` +
        `<Size>${item.size}</Size>` +
        `<StorageClass>${escapeXml(item.storageClass ?? "STANDARD")}</StorageClass>` +
        `</Contents>`
    );
  }

  for (const cp of input.commonPrefixes) {
    parts.push(
      `<CommonPrefixes><Prefix>${formatEncodedText(cp, enc)}</Prefix></CommonPrefixes>`
    );
  }

  parts.push(`</ListBucketResult>`);
  return parts.join("");
}

export function buildListBucketV1Xml(input: {
  name: string;
  prefix: string;
  delimiter?: string;
  marker?: string;
  nextMarker?: string;
  maxKeys: number;
  isTruncated: boolean;
  encodingType?: "url";
  contents: Array<{
    key: string;
    lastModified: string;
    etag: string;
    size: number;
    storageClass?: string;
  }>;
  commonPrefixes: string[];
}): string {
  const enc = input.encodingType;
  const parts: string[] = [
    XML_DECLARATION,
    `<ListBucketResult xmlns="${S3_XML_NS}">`,
    `<Name>${escapeXml(input.name)}</Name>`,
    `<Prefix>${formatEncodedText(input.prefix, enc)}</Prefix>`,
    `<Marker>${formatEncodedText(input.marker ?? "", enc)}</Marker>`,
  ];

  if (input.nextMarker !== undefined) {
    parts.push(`<NextMarker>${formatEncodedText(input.nextMarker, enc)}</NextMarker>`);
  }
  if (input.delimiter !== undefined) {
    parts.push(`<Delimiter>${formatEncodedText(input.delimiter, enc)}</Delimiter>`);
  }

  parts.push(`<MaxKeys>${input.maxKeys}</MaxKeys>`);
  if (enc === "url") {
    parts.push(`<EncodingType>url</EncodingType>`);
  }
  parts.push(`<IsTruncated>${input.isTruncated ? "true" : "false"}</IsTruncated>`);

  for (const item of input.contents) {
    parts.push(
      `<Contents>` +
        `<Key>${formatEncodedText(item.key, enc)}</Key>` +
        `<LastModified>${escapeXml(item.lastModified)}</LastModified>` +
        `<ETag>${escapeXml(item.etag)}</ETag>` +
        `<Size>${item.size}</Size>` +
        `<StorageClass>${escapeXml(item.storageClass ?? "STANDARD")}</StorageClass>` +
        `</Contents>`
    );
  }

  for (const cp of input.commonPrefixes) {
    parts.push(
      `<CommonPrefixes><Prefix>${formatEncodedText(cp, enc)}</Prefix></CommonPrefixes>`
    );
  }

  parts.push(`</ListBucketResult>`);
  return parts.join("");
}

export function buildInitiateMultipartUploadXml(input: {
  bucket: string;
  key: string;
  uploadId: string;
}): string {
  return (
    `${XML_DECLARATION}` +
    `<InitiateMultipartUploadResult xmlns="${S3_XML_NS}">` +
    `<Bucket>${escapeXml(input.bucket)}</Bucket>` +
    `<Key>${escapeXml(input.key)}</Key>` +
    `<UploadId>${escapeXml(input.uploadId)}</UploadId>` +
    `</InitiateMultipartUploadResult>`
  );
}

export function buildListPartsXml(input: {
  bucket: string;
  key: string;
  uploadId: string;
  maxParts: number;
  isTruncated: boolean;
  partNumberMarker: number;
  nextPartNumberMarker?: number;
  parts: Array<{
    partNumber: number;
    lastModified: string;
    etag: string;
    size: number;
  }>;
}): string {
  const parts: string[] = [
    XML_DECLARATION,
    `<ListPartsResult xmlns="${S3_XML_NS}">`,
    `<Bucket>${escapeXml(input.bucket)}</Bucket>`,
    `<Key>${escapeXml(input.key)}</Key>`,
    `<UploadId>${escapeXml(input.uploadId)}</UploadId>`,
    `<StorageClass>STANDARD</StorageClass>`,
    `<PartNumberMarker>${input.partNumberMarker}</PartNumberMarker>`,
  ];

  if (input.nextPartNumberMarker !== undefined) {
    parts.push(`<NextPartNumberMarker>${input.nextPartNumberMarker}</NextPartNumberMarker>`);
  }

  parts.push(`<MaxParts>${input.maxParts}</MaxParts>`);
  parts.push(`<IsTruncated>${input.isTruncated ? "true" : "false"}</IsTruncated>`);

  for (const part of input.parts) {
    parts.push(
      `<Part>` +
        `<PartNumber>${part.partNumber}</PartNumber>` +
        `<LastModified>${escapeXml(part.lastModified)}</LastModified>` +
        `<ETag>${escapeXml(part.etag)}</ETag>` +
        `<Size>${part.size}</Size>` +
        `</Part>`
    );
  }

  parts.push(`</ListPartsResult>`);
  return parts.join("");
}

export function buildCompleteMultipartUploadXml(input: {
  location: string;
  bucket: string;
  key: string;
  etag: string;
}): string {
  return (
    `${XML_DECLARATION}` +
    `<CompleteMultipartUploadResult xmlns="${S3_XML_NS}">` +
    `<Location>${escapeXml(input.location)}</Location>` +
    `<Bucket>${escapeXml(input.bucket)}</Bucket>` +
    `<Key>${escapeXml(input.key)}</Key>` +
    `<ETag>${escapeXml(input.etag)}</ETag>` +
    `</CompleteMultipartUploadResult>`
  );
}

export function buildListMultipartUploadsXml(input: {
  bucket: string;
  prefix?: string;
  maxUploads: number;
  isTruncated: boolean;
  uploads: Array<{ key: string; uploadId: string; initiated: string }>;
}): string {
  const parts: string[] = [
    XML_DECLARATION,
    `<ListMultipartUploadsResult xmlns="${S3_XML_NS}">`,
    `<Bucket>${escapeXml(input.bucket)}</Bucket>`,
  ];

  if (input.prefix !== undefined) {
    parts.push(`<Prefix>${escapeXml(input.prefix)}</Prefix>`);
  }

  parts.push(`<MaxUploads>${input.maxUploads}</MaxUploads>`);
  parts.push(`<IsTruncated>${input.isTruncated ? "true" : "false"}</IsTruncated>`);

  for (const upload of input.uploads) {
    parts.push(
      `<Upload>` +
        `<Key>${escapeXml(upload.key)}</Key>` +
        `<UploadId>${escapeXml(upload.uploadId)}</UploadId>` +
        `<StorageClass>STANDARD</StorageClass>` +
        `<Initiated>${escapeXml(upload.initiated)}</Initiated>` +
        `</Upload>`
    );
  }

  parts.push(`</ListMultipartUploadsResult>`);
  return parts.join("");
}

export function buildCopyObjectResultXml(input: {
  etag: string;
  lastModified: string;
}): string {
  return (
    `${XML_DECLARATION}` +
    `<CopyObjectResult xmlns="${S3_XML_NS}">` +
    `<ETag>${escapeXml(input.etag)}</ETag>` +
    `<LastModified>${escapeXml(input.lastModified)}</LastModified>` +
    `</CopyObjectResult>`
  );
}

export function buildDeleteResultXml(input: {
  deleted: Array<{ key: string }>;
  errors: Array<{ key: string; code: string; message: string }>;
}): string {
  const parts: string[] = [
    XML_DECLARATION,
    `<DeleteResult xmlns="${S3_XML_NS}">`,
  ];

  for (const item of input.deleted) {
    parts.push(`<Deleted><Key>${escapeXml(item.key)}</Key></Deleted>`);
  }

  for (const err of input.errors) {
    parts.push(
      `<Error>` +
        `<Key>${escapeXml(err.key)}</Key>` +
        `<Code>${escapeXml(err.code)}</Code>` +
        `<Message>${escapeXml(err.message)}</Message>` +
        `</Error>`
    );
  }

  parts.push(`</DeleteResult>`);
  return parts.join("");
}

// ---------------------------------------------------------------------------
// Strict Non-DTD XML Parser Helpers
// ---------------------------------------------------------------------------

const FORBIDDEN_DTD_PATTERN = /<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i;

function assertSafeXmlInput(xml: string): string {
  if (typeof xml !== "string" || xml.trim().length === 0) {
    throw new S3XmlParseError("Empty XML body");
  }
  if (FORBIDDEN_DTD_PATTERN.test(xml)) {
    throw new S3XmlParseError("XML DTD and entity declarations are not allowed");
  }
  // Strip UTF-8 BOM, XML declaration, and comments safely
  let cleaned = xml.replace(/^\uFEFF/, "");
  cleaned = cleaned.replace(/<\?xml[\s\S]*?\?>/gi, "");
  cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");
  // Re-check in case comment stripping concatenated a forbidden sequence
  if (FORBIDDEN_DTD_PATTERN.test(cleaned)) {
    throw new S3XmlParseError("XML DTD and entity declarations are not allowed");
  }
  return cleaned;
}

function isValidXmlCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decodeXmlEntities(raw: string): string {
  // Handle CDATA sections if present while decoding normal text segments
  let result = "";
  let cursor = 0;

  while (cursor < raw.length) {
    const cdataStart = raw.indexOf("<![CDATA[", cursor);
    if (cdataStart === -1) {
      result += decodeXmlTextSegment(raw.slice(cursor));
      break;
    }
    if (cdataStart > cursor) {
      result += decodeXmlTextSegment(raw.slice(cursor, cdataStart));
    }
    const cdataEnd = raw.indexOf("]]>", cdataStart + 9);
    if (cdataEnd === -1) {
      throw new S3XmlParseError("Unterminated CDATA section");
    }
    result += raw.slice(cdataStart + 9, cdataEnd);
    cursor = cdataEnd + 3;
  }

  return result;
}

function decodeXmlTextSegment(segment: string): string {
  if (segment.includes("<") || segment.includes(">")) {
    throw new S3XmlParseError("Unexpected markup inside XML element value");
  }

  return segment.replace(/&([^;\s&]*);|&/g, (match, body: string | undefined) => {
    if (body === undefined) {
      throw new S3XmlParseError("Unescaped '&' in XML text");
    }
    switch (body) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (body.startsWith("#x") || body.startsWith("#X")) {
          const hex = body.slice(2);
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            throw new S3XmlParseError(`Invalid hex character reference: ${match}`);
          }
          const cp = parseInt(hex, 16);
          if (!isValidXmlCodePoint(cp)) {
            throw new S3XmlParseError(`Illegal XML code point: ${match}`);
          }
          return String.fromCodePoint(cp);
        }
        if (body.startsWith("#")) {
          const dec = body.slice(1);
          if (!/^\d{1,7}$/.test(dec)) {
            throw new S3XmlParseError(`Invalid decimal character reference: ${match}`);
          }
          const cp = parseInt(dec, 10);
          if (!isValidXmlCodePoint(cp)) {
            throw new S3XmlParseError(`Illegal XML code point: ${match}`);
          }
          return String.fromCodePoint(cp);
        }
        throw new S3XmlParseError(`Unsupported XML entity reference: ${match}`);
      }
    }
  });
}

function extractRootElementInner(cleanedXml: string, localName: string): string {
  const pattern = new RegExp(
    `^\\s*<((?:[A-Za-z_][\\w.-]*:)?${localName})(?:\\s[^>]*)?>([\\s\\S]*)<\\/\\1>\\s*$`
  );
  const match = pattern.exec(cleanedXml);
  if (!match) {
    throw new S3XmlParseError(`Expected root <${localName}> element`);
  }
  return match[2]!;
}

function extractAllBlocks(parentInner: string, localName: string): string[] {
  const pattern = new RegExp(
    `<((?:[A-Za-z_][\\w.-]*:)?${localName})(?:\\s[^>]*)?>([\\s\\S]*?)<\\/\\1>`,
    "g"
  );
  const blocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(parentInner)) !== null) {
    blocks.push(match[2]!);
  }
  return blocks;
}

function extractSingleTagValue(parentInner: string, localName: string): string | null {
  const pattern = new RegExp(
    `<((?:[A-Za-z_][\\w.-]*:)?${localName})(?:\\s[^>]*)?>([\\s\\S]*?)<\\/\\1>`,
    "g"
  );
  const first = pattern.exec(parentInner);
  if (!first) {
    return null;
  }
  if (pattern.exec(parentInner) !== null) {
    throw new S3XmlParseError(`Duplicate <${localName}> element`);
  }
  return decodeXmlEntities(first[2]!);
}

export function parseCompleteMultipartUploadXml(
  xml: string
): Array<{ partNumber: number; etag: string }> {
  const cleaned = assertSafeXmlInput(xml);
  const inner = extractRootElementInner(cleaned, "CompleteMultipartUpload");
  const partBlocks = extractAllBlocks(inner, "Part");

  if (partBlocks.length === 0) {
    throw new S3XmlParseError("CompleteMultipartUpload must contain at least one Part");
  }

  const parts: Array<{ partNumber: number; etag: string }> = [];
  for (const block of partBlocks) {
    const rawPartNumber = extractSingleTagValue(block, "PartNumber");
    const rawEtag = extractSingleTagValue(block, "ETag");

    if (rawPartNumber === null) {
      throw new S3XmlParseError("Missing <PartNumber> in <Part>");
    }
    if (rawEtag === null) {
      throw new S3XmlParseError("Missing <ETag> in <Part>");
    }

    const trimmedNum = rawPartNumber.trim();
    if (!/^\d+$/.test(trimmedNum)) {
      throw new S3XmlParseError(`Invalid <PartNumber>: ${trimmedNum}`);
    }
    const partNumber = Number.parseInt(trimmedNum, 10);
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) {
      throw new S3XmlParseError(
        `PartNumber must be between 1 and ${MAX_PART_NUMBER}, got ${trimmedNum}`
      );
    }

    const etag = rawEtag.trim();
    if (etag.length === 0) {
      throw new S3XmlParseError("Empty <ETag> in <Part>");
    }

    parts.push({ partNumber, etag });
  }

  return parts;
}

export function parseDeleteObjectsXml(xml: string): {
  quiet: boolean;
  objects: Array<{ key: string }>;
} {
  const cleaned = assertSafeXmlInput(xml);
  const inner = extractRootElementInner(cleaned, "Delete");

  let quiet = false;
  const rawQuiet = extractSingleTagValue(inner, "Quiet");
  if (rawQuiet !== null) {
    const normalized = rawQuiet.trim().toLowerCase();
    if (normalized === "true") {
      quiet = true;
    } else if (normalized === "false") {
      quiet = false;
    } else {
      throw new S3XmlParseError(`Invalid <Quiet> value: ${rawQuiet}`);
    }
  }

  const objectBlocks = extractAllBlocks(inner, "Object");
  if (objectBlocks.length > MAX_DELETE_OBJECTS) {
    throw new S3XmlParseError(
      `Delete request exceeds maximum of ${MAX_DELETE_OBJECTS} objects`
    );
  }

  const objects: Array<{ key: string }> = [];
  for (const block of objectBlocks) {
    const key = extractSingleTagValue(block, "Key");
    if (key === null || key.length === 0) {
      throw new S3XmlParseError("Missing or empty <Key> in <Object>");
    }
    objects.push({ key });
  }

  return { quiet, objects };
}
