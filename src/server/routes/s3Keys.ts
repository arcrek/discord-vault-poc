import { Hono } from "hono";
import type {
  CreateS3AccessKeyResponse,
  S3AccessKeyScope,
  S3ConfigInfo,
} from "../../shared/types.js";
import { DEFAULT_S3_REGION, type ServerConfig } from "../config.js";
import type { VaultDb } from "../db.js";
import { type AuthVariables, getClientIp, requireAuth } from "../middleware/auth.js";
import { isValidS3BucketName } from "../services/fs.js";

const MAX_LABEL_LENGTH = 120;

function parseScope(raw: unknown): S3AccessKeyScope | null {
  if (raw === "read" || raw === "write") {
    return raw;
  }
  return null;
}

function parseLabel(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_LABEL_LENGTH) {
    return null;
  }
  return trimmed;
}

function parseAllowedBuckets(
  raw: unknown
): { ok: true; value: string[] | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "allowedBuckets must be null or a non-empty array of bucket names" };
  }
  if (raw.length === 0) {
    return { ok: false, error: "allowedBuckets array must not be empty (use null for all buckets)" };
  }
  const seen = new Set<string>();
  const buckets: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !isValidS3BucketName(item)) {
      return {
        ok: false,
        error: `Invalid S3 bucket name in allowedBuckets: '${String(item)}'`,
      };
    }
    if (seen.has(item)) {
      return {
        ok: false,
        error: `Duplicate bucket name in allowedBuckets: '${item}'`,
      };
    }
    seen.add(item);
    buckets.push(item);
  }
  return { ok: true, value: buckets };
}

export function createS3KeyRoutes(
  db: VaultDb,
  config: ServerConfig
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  const authGuard = requireAuth(db);

  router.get("/api/account/s3-config", authGuard, (c) => {
    const payload: S3ConfigInfo = {
      enabled: Boolean(config.s3Host || config.s3PathPrefix),
      host: config.s3Host ?? null,
      region: config.s3Region ?? DEFAULT_S3_REGION,
      pathPrefix: config.s3PathPrefix ?? null,
    };
    return c.json(payload);
  });

  router.get("/api/account/s3-keys", authGuard, (c) => {
    const user = c.get("user");
    return c.json({ accessKeys: db.listS3AccessKeysForUser(user.id) });
  });

  router.post("/api/account/s3-keys", authGuard, async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const label = parseLabel(body.label);
    if (!label) {
      return c.json({ error: `Label must be 1-${MAX_LABEL_LENGTH} characters` }, 400);
    }

    const scope = parseScope(body.scope);
    if (!scope) {
      return c.json({ error: "Scope must be 'read' or 'write'" }, 400);
    }

    const bucketsParsed = parseAllowedBuckets(body.allowedBuckets);
    if (!bucketsParsed.ok) {
      return c.json({ error: bucketsParsed.error }, 400);
    }

    const created: CreateS3AccessKeyResponse = db.createS3AccessKey({
      userId: user.id,
      label,
      scope,
      allowedBuckets: bucketsParsed.value,
    });

    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "s3_key.create",
      targetType: "s3_access_key",
      targetId: created.accessKey.id,
      detail: `label=${created.accessKey.label}, accessKeyId=${created.accessKey.accessKeyId}, scope=${created.accessKey.scope}, buckets=${created.accessKey.allowedBuckets ? created.accessKey.allowedBuckets.join(",") : "*"}`,
      ip: getClientIp(c),
    });

    return c.json(created, 201);
  });

  router.patch("/api/account/s3-keys/:id", authGuard, async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Invalid JSON request body" }, 400);
    }

    const patch: {
      label?: string;
      scope?: S3AccessKeyScope;
      allowedBuckets?: string[] | null;
    } = {};

    if (body.label !== undefined) {
      const label = parseLabel(body.label);
      if (!label) {
        return c.json({ error: `Label must be 1-${MAX_LABEL_LENGTH} characters` }, 400);
      }
      patch.label = label;
    }

    if (body.scope !== undefined) {
      const scope = parseScope(body.scope);
      if (!scope) {
        return c.json({ error: "Scope must be 'read' or 'write'" }, 400);
      }
      patch.scope = scope;
    }

    if (body.allowedBuckets !== undefined) {
      const bucketsParsed = parseAllowedBuckets(body.allowedBuckets);
      if (!bucketsParsed.ok) {
        return c.json({ error: bucketsParsed.error }, 400);
      }
      patch.allowedBuckets = bucketsParsed.value;
    }

    const updated = db.updateS3AccessKey(user.id, id, patch);
    if (!updated) {
      return c.json({ error: "S3 access key not found" }, 404);
    }

    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "s3_key.update",
      targetType: "s3_access_key",
      targetId: updated.id,
      detail: `label=${updated.label}, accessKeyId=${updated.accessKeyId}, scope=${updated.scope}, buckets=${updated.allowedBuckets ? updated.allowedBuckets.join(",") : "*"}`,
      ip: getClientIp(c),
    });

    return c.json({ accessKey: updated });
  });

  router.delete("/api/account/s3-keys/:id", authGuard, (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const revoked = db.revokeS3AccessKey(user.id, id);
    if (!revoked) {
      return c.json({ error: "S3 access key not found" }, 404);
    }

    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "s3_key.revoke",
      targetType: "s3_access_key",
      targetId: id,
      ip: getClientIp(c),
    });

    return c.json({ ok: true });
  });

  return router;
}
