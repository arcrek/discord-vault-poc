export class MultipartError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "MultipartError";
  }
}

export interface ParsedMultipartFile {
  filename: string;
  contentType: string;
  fields: Record<string, string>;
  stream: ReadableStream<Uint8Array>;
  /** Resolves with all fields (both leading and trailing after the file part) once the file stream finishes. */
  trailingFieldsReady: Promise<Record<string, string>>;
}

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 16 * 1024;
const MAX_TOTAL_FIELDS = 16;
const MAX_TOTAL_FIELDS_BYTES = 64 * 1024;

export function extractMultipartBoundary(contentType: string): string | null {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2] ?? "";
  return boundary.trim() || null;
}

function parsePartHeaders(headerText: string): {
  name: string | null;
  filename: string | null;
  contentType: string;
} {
  let name: string | null = null;
  let filename: string | null = null;
  let contentType = "application/octet-stream";

  for (const line of headerText.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === "content-disposition") {
      const nameMatch = /;\s*name="([^"]*)"/i.exec(val);
      if (nameMatch) name = nameMatch[1]!;
      const fnStarMatch = /;\s*filename\*=UTF-8''([^;\s]+)/i.exec(val);
      if (fnStarMatch) {
        try {
          filename = decodeURIComponent(fnStarMatch[1]!);
        } catch {
          filename = fnStarMatch[1]!;
        }
      } else {
        const fnMatch = /;\s*filename="([^"]*)"/i.exec(val);
        if (fnMatch) filename = fnMatch[1]!;
      }
    } else if (key === "content-type") {
      contentType = val.split(";")[0]?.trim() || "application/octet-stream";
    }
  }
  return { name, filename, contentType };
}

/**
 * Streaming multipart/form-data parser with strictly bounded O(1) memory:
 * - Enforces aggregate caps on field count (MAX_TOTAL_FIELDS) and total bytes (MAX_TOTAL_FIELDS_BYTES)
 * - Streams `file` payload directly as ReadableStream<Uint8Array> without buffering
 * - Reads bounded trailing text fields (e.g. `parentId` appended after `file`) once the file part ends
 */
export async function parseStreamingMultipartFile(
  body: ReadableStream<Uint8Array> | null,
  contentTypeHeader: string
): Promise<ParsedMultipartFile> {
  if (!body) {
    throw new Error("Missing multipart request body");
  }
  const boundary = extractMultipartBoundary(contentTypeHeader);
  if (!boundary) {
    throw new Error("Missing multipart boundary");
  }

  const firstBoundary = Buffer.from(`--${boundary}`, "utf8");
  const nextBoundary = Buffer.from(`\r\n--${boundary}`, "utf8");
  const headerSep = Buffer.from("\r\n\r\n", "utf8");

  const reader = body.getReader();
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let eof = false;

  const readMore = async (): Promise<boolean> => {
    if (eof) return false;
    const { done, value } = await reader.read();
    if (done) {
      eof = true;
      return false;
    }
    if (value && value.byteLength > 0) {
      buf = buf.byteLength === 0 ? Buffer.from(value) : Buffer.concat([buf, value]);
    }
    return true;
  };

  try {
    while (buf.indexOf(firstBoundary) === -1) {
      if (buf.byteLength > MAX_HEADER_BYTES) {
        throw new Error("Malformed multipart preamble");
      }
      if (!(await readMore())) {
        throw new Error("Multipart boundary not found");
      }
    }
    const idx = buf.indexOf(firstBoundary);
    buf = buf.subarray(idx + firstBoundary.byteLength);

    const fields: Record<string, string> = {};
    let totalFieldCount = 0;
    let totalFieldBytes = 0;

    const recordField = (name: string, value: string): void => {
      totalFieldCount += 1;
      totalFieldBytes += Buffer.byteLength(name, "utf8") + Buffer.byteLength(value, "utf8");
      if (totalFieldCount > MAX_TOTAL_FIELDS || totalFieldBytes > MAX_TOTAL_FIELDS_BYTES) {
        throw new MultipartError("Multipart form fields exceed maximum allowed count or size");
      }
      fields[name] = value;
    };

    const consumeTrailingFields = async (): Promise<Record<string, string>> => {
      try {
        while (true) {
          while (buf.byteLength < 2 && (await readMore())) {
            // wait for CRLF or "--"
          }
          if (buf.byteLength < 2) {
            throw new MultipartError("Unexpected EOF: missing multipart closing boundary terminator");
          }
          if (buf[0] === 0x2d && buf[1] === 0x2d) {
            break;
          }
          if (buf[0] === 0x0d && buf[1] === 0x0a) {
            buf = buf.subarray(2);
          } else {
            throw new MultipartError("Malformed multipart boundary terminator");
          }
          while (buf.indexOf(headerSep) === -1) {
            if (buf.byteLength > MAX_HEADER_BYTES) {
              throw new MultipartError("Multipart trailing part headers too large");
            }
            if (!(await readMore())) {
              throw new MultipartError("Unexpected EOF while reading trailing multipart headers");
            }
          }
          const sepIdx = buf.indexOf(headerSep);
          const headerText = buf.subarray(0, sepIdx).toString("utf8");
          buf = buf.subarray(sepIdx + headerSep.byteLength);
          const meta = parsePartHeaders(headerText);

          while (buf.indexOf(nextBoundary) === -1) {
            if (buf.byteLength > MAX_FIELD_BYTES) {
              throw new MultipartError("Multipart trailing form field too large");
            }
            if (!(await readMore())) {
              throw new MultipartError("Unexpected EOF in trailing multipart field");
            }
          }
          const endPos = buf.indexOf(nextBoundary);
          if (meta.name && meta.filename === null) {
            recordField(meta.name, buf.subarray(0, endPos).toString("utf8"));
          } else {
            totalFieldCount += 1;
            if (totalFieldCount > MAX_TOTAL_FIELDS) {
              throw new MultipartError("Multipart form fields exceed maximum allowed count or size");
            }
          }
          buf = buf.subarray(endPos + nextBoundary.byteLength);
        }
      } finally {
        await reader.cancel().catch(() => {});
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      }
      return fields;
    };

    while (true) {
      while (buf.byteLength < 2 && (await readMore())) {
        // wait for CRLF or "--"
      }
      if (buf.byteLength < 2) {
        throw new Error("Unexpected end of multipart stream");
      }
      if (buf[0] === 0x2d && buf[1] === 0x2d) {
        throw new Error("Missing 'file' field in multipart upload");
      }
      if (buf[0] === 0x0d && buf[1] === 0x0a) {
        buf = buf.subarray(2);
      }

      while (buf.indexOf(headerSep) === -1) {
        if (buf.byteLength > MAX_HEADER_BYTES) {
          throw new Error("Multipart part headers too large");
        }
        if (!(await readMore())) {
          throw new Error("Unexpected EOF while reading multipart headers");
        }
      }
      const sepIdx = buf.indexOf(headerSep);
      const headerText = buf.subarray(0, sepIdx).toString("utf8");
      buf = buf.subarray(sepIdx + headerSep.byteLength);

      const meta = parsePartHeaders(headerText);

      if (meta.name === "file" || meta.filename !== null) {
        const filename = meta.filename ?? "upload.bin";
        const contentType = meta.contentType;
        const guardLen = nextBoundary.byteLength + 4;

        let resolveTrailing!: (f: Record<string, string>) => void;
        let rejectTrailing!: (err: unknown) => void;
        const trailingFieldsReady = new Promise<Record<string, string>>((resolve, reject) => {
          resolveTrailing = resolve;
          rejectTrailing = reject;
        });
        // Prevent unhandled rejection if caller fails before awaiting trailingFieldsReady
        trailingFieldsReady.catch(() => {});

        let finished = false;
        const fileStream = new ReadableStream<Uint8Array>({
          pull: async (controller) => {
            if (finished) {
              controller.close();
              return;
            }
            try {
              while (true) {
                const boundaryPos = buf.indexOf(nextBoundary);
                if (boundaryPos !== -1) {
                  if (boundaryPos > 0) {
                    const piece = buf.subarray(0, boundaryPos);
                    controller.enqueue(new Uint8Array(piece.buffer, piece.byteOffset, piece.byteLength));
                  }
                  buf = buf.subarray(boundaryPos + nextBoundary.byteLength);
                  finished = true;
                  try {
                    const allFields = await consumeTrailingFields();
                    resolveTrailing(allFields);
                    controller.close();
                  } catch (trailErr) {
                    rejectTrailing(trailErr);
                    controller.error(trailErr);
                  }
                  return;
                }

                if (buf.byteLength > guardLen) {
                  const safeLen = buf.byteLength - guardLen;
                  const piece = buf.subarray(0, safeLen);
                  buf = buf.subarray(safeLen);
                  controller.enqueue(new Uint8Array(piece.buffer, piece.byteOffset, piece.byteLength));
                  return;
                }

                const gotMore = await readMore();
                if (!gotMore) {
                  finished = true;
                  resolveTrailing(fields);
                  try {
                    reader.releaseLock();
                  } catch {
                    // ignore
                  }
                  controller.error(new Error("Unexpected EOF before closing multipart boundary"));
                  return;
                }
              }
            } catch (err) {
              finished = true;
              resolveTrailing(fields);
              await reader.cancel().catch(() => {});
              try {
                reader.releaseLock();
              } catch {
                // ignore
              }
              controller.error(err);
            }
          },
          cancel: async () => {
            if (!finished) {
              finished = true;
              resolveTrailing(fields);
              await reader.cancel().catch(() => {});
              try {
                reader.releaseLock();
              } catch {
                // ignore
              }
            }
          },
        });

        return {
          filename,
          contentType,
          fields,
          stream: fileStream,
          trailingFieldsReady,
        };
      }

      while (buf.indexOf(nextBoundary) === -1) {
        if (buf.byteLength > MAX_FIELD_BYTES) {
          throw new Error("Multipart form field too large");
        }
        if (!(await readMore())) {
          throw new Error("Unexpected EOF in multipart field");
        }
      }
      const endPos = buf.indexOf(nextBoundary);
      if (meta.name) {
        recordField(meta.name, buf.subarray(0, endPos).toString("utf8"));
      }
      buf = buf.subarray(endPos + nextBoundary.byteLength);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
    throw err;
  }
}
