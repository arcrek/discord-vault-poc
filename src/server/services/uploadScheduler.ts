import type { VaultDb } from "../db.js";
import { type DiscordRateLimitInfo, extractWebhookId } from "../discord.js";

export class NoWebhookConfiguredError extends Error {
  readonly status = 503;
  constructor(message = "No enabled Discord webhook configured") {
    super(message);
    this.name = "NoWebhookConfiguredError";
  }
}

export class UpstreamRateLimitedError extends Error {
  readonly status = 503;
  readonly retryAfterSeconds: number;

  constructor(retryAfterMs: number, message?: string) {
    const safeSeconds = Math.max(
      1,
      Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 60
    );
    super(
      message ??
        `Upstream Discord API is temporarily rate-limiting this server; retry after ${safeSeconds}s`
    );
    this.name = "UpstreamRateLimitedError";
    this.retryAfterSeconds = safeSeconds;
  }
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Bounded async semaphore capping server-wide concurrent in-flight chunk uploads.
 * Guarantees FIFO wakeup and safe AbortSignal cancellation without slot leaks.
 */
export class AsyncSemaphore {
  private readonly capacity: number;
  private inUse = 0;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`AsyncSemaphore capacity must be an integer >= 1, got ${capacity}`);
    }
    this.capacity = capacity;
  }

  get maxConcurrency(): number {
    return this.capacity;
  }

  get activeCount(): number {
    return this.inUse;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    if (this.inUse < this.capacity) {
      this.inUse += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const entry: SemaphoreWaiter = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(entry);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
            reject(signal.reason ?? new Error("Aborted"));
          }
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(entry);
    });
  }

  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        continue;
      }
      // Transfer slot directly to next waiter (inUse remains unchanged)
      next.resolve();
      return;
    }
    this.inUse = Math.max(0, this.inUse - 1);
  }
}

export interface CachedWebhook {
  id: string;
  label: string;
  url: string;
}

export interface WebhookLease {
  id: string | null;
  url: string;
  isByo: boolean;
  waitMs: number;
  released: boolean;
}

export interface WebhookSchedulerOptions {
  maxConcurrentChunks: number;
  maxConcurrentPerWebhook?: number;
  nowImpl?: () => number;
}

export interface AcquireWebhookAsyncOptions {
  excludeUrls?: ReadonlySet<string>;
  signal?: AbortSignal;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxWaitChunkMs?: number;
}

interface ProactiveRateLimitState {
  remaining: number;
  resetAtMs: number;
}

interface WebhookWaiter {
  wake: () => void;
  wakeOnRelease: boolean;
  hasTimer: boolean;
  isByo: boolean;
  byoKey: string | null;
  settled: boolean;
  onAbort?: () => void;
}

const DEFAULT_MAX_WAIT_CHUNK_MS = 30_000;

function canonicalWebhookKey(url: string): string {
  return extractWebhookId(url) ?? url.trim();
}

function createSchedulerAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason.trim() !== ""
        ? reason
        : "The operation was aborted";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function defaultSchedulerSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createSchedulerAbortError(signal));
  }
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createSchedulerAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, safeMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Rate-limit-aware, least-in-flight webhook scheduler with cached decrypted admin pool.
 * - Caches decrypted enabled admin webhooks in memory and auto-invalidates on explicit
 *   invalidateCache() calls OR whenever VaultDb.getWebhookPoolVersion() advances.
 * - Tracks per-webhook in-flight count, proactive X-RateLimit headers, global rate-limit
 *   cooldowns, HTTP 429 cooldown windows, and transient failure cooldowns.
 * - Supports bounded per-webhook pipelining while filling idle webhooks first and avoiding
 *   over-pipelining past remaining rate-limit quota.
 * - Routes users with an allowed BYO webhook exclusively to their BYO webhook with
 *   recommendedConcurrency = 1 to avoid self-rate-limiting.
 */
export class WebhookScheduler {
  private readonly db: VaultDb;
  private readonly maxConcurrentChunks: number;
  private readonly maxConcurrentPerWebhook: number;
  private readonly nowImpl: () => number;

  private cachedAdminWebhooks: CachedWebhook[] | null = null;
  private cachedPoolVersion = -1;
  private rrCursor = 0;

  private readonly inFlightByKey = new Map<string, number>();
  private readonly byoInFlightByKey = new Map<string, number>();
  private readonly cooldownUntilByKey = new Map<string, number>();
  private readonly proactiveByKey = new Map<string, ProactiveRateLimitState>();
  private readonly waiters: WebhookWaiter[] = [];
  private globalCooldownUntilMs = 0;
  private ipBanUntilMs = 0;

  constructor(db: VaultDb, options: WebhookSchedulerOptions) {
    this.db = db;
    this.maxConcurrentChunks = Math.max(1, options.maxConcurrentChunks);
    this.maxConcurrentPerWebhook = Math.max(
      1,
      Math.floor(options.maxConcurrentPerWebhook ?? 2)
    );
    this.nowImpl = options.nowImpl ?? Date.now;
  }

  get maxPerWebhook(): number {
    return this.maxConcurrentPerWebhook;
  }

  invalidateCache(): void {
    this.cachedAdminWebhooks = null;
    this.cachedPoolVersion = -1;
    if (this.waiters.length === 0) {
      return;
    }
    const now = this.nowImpl();
    if (this.globalCooldownUntilMs > 0 && this.globalCooldownUntilMs <= now) {
      this.globalCooldownUntilMs = 0;
    }
    if (this.ipBanUntilMs > 0 && this.ipBanUntilMs <= now) {
      this.ipBanUntilMs = 0;
    }
    const globalActive = this.globalCooldownUntilMs > now;
    this.wakeMatchingWaiters((w) => !w.isByo && (!w.hasTimer || !globalActive));
  }

  private removeWaiter(waiter: WebhookWaiter): void {
    const idx = this.waiters.indexOf(waiter);
    if (idx !== -1) {
      this.waiters.splice(idx, 1);
    }
  }

  private wakeMatchingWaiters(predicate: (w: WebhookWaiter) => boolean): void {
    if (this.waiters.length === 0) {
      return;
    }
    const toWake: WebhookWaiter[] = [];
    const remaining: WebhookWaiter[] = [];
    for (const w of this.waiters) {
      if (w.settled) {
        continue;
      }
      if (predicate(w)) {
        toWake.push(w);
      } else {
        remaining.push(w);
      }
    }
    this.waiters.length = 0;
    this.waiters.push(...remaining);
    for (const w of toWake) {
      w.wake();
    }
  }

  private getEnabledAdminWebhooks(): readonly CachedWebhook[] {
    const currentVersion = this.db.getWebhookPoolVersion();
    if (this.cachedAdminWebhooks === null || this.cachedPoolVersion !== currentVersion) {
      const loaded = this.db.listEnabledWebhooksDecrypted();
      this.cachedAdminWebhooks = loaded;
      this.cachedPoolVersion = currentVersion;
      if (loaded.length > 0) {
        this.rrCursor = this.rrCursor % loaded.length;
      } else {
        this.rrCursor = 0;
      }
      this.pruneIdleState(loaded);
    }
    return this.cachedAdminWebhooks;
  }

  private pruneIdleState(activeWebhooks: readonly CachedWebhook[]): void {
    const activeKeys = new Set(activeWebhooks.map((w) => canonicalWebhookKey(w.url)));
    const now = this.nowImpl();
    for (const [key, until] of this.cooldownUntilByKey.entries()) {
      if (until <= now || (!activeKeys.has(key) && until <= now && (this.inFlightByKey.get(key) ?? 0) === 0)) {
        this.cooldownUntilByKey.delete(key);
      }
    }
    for (const [key, state] of this.proactiveByKey.entries()) {
      if (state.resetAtMs <= now || (!activeKeys.has(key) && (this.inFlightByKey.get(key) ?? 0) === 0)) {
        this.proactiveByKey.delete(key);
      }
    }
    if (this.globalCooldownUntilMs > 0 && this.globalCooldownUntilMs <= now) {
      this.globalCooldownUntilMs = 0;
    }
    if (this.ipBanUntilMs > 0 && this.ipBanUntilMs <= now) {
      this.ipBanUntilMs = 0;
    }
  }

  private getEffectiveCooldownUntil(key: string, inFlight: number, now: number): number {
    let effectiveUntil = this.cooldownUntilByKey.get(key) ?? 0;
    if (effectiveUntil > 0 && effectiveUntil <= now) {
      this.cooldownUntilByKey.delete(key);
      effectiveUntil = 0;
    }

    const proactive = this.proactiveByKey.get(key);
    if (proactive) {
      if (proactive.resetAtMs <= now) {
        this.proactiveByKey.delete(key);
      } else if (proactive.remaining <= inFlight) {
        if (proactive.resetAtMs > effectiveUntil) {
          effectiveUntil = proactive.resetAtMs;
        }
      }
    }

    return effectiveUntil;
  }

  private resolveByoWebhook(ownerId: string): string | null {
    const settings = this.db.getSettings();
    if (!settings.allowUserByoWebhook) {
      return null;
    }
    return this.db.getUserByoWebhookDecrypted(ownerId);
  }

  assertWebhookAvailable(ownerId: string): void {
    if (this.resolveByoWebhook(ownerId)) {
      return;
    }
    if (this.getEnabledAdminWebhooks().length === 0) {
      throw new NoWebhookConfiguredError();
    }
  }

  getRecommendedConcurrency(ownerId: string): number {
    if (this.resolveByoWebhook(ownerId)) {
      return 1;
    }
    const enabledCount = this.getEnabledAdminWebhooks().length;
    if (enabledCount <= 0) {
      return 1;
    }
    return Math.max(
      1,
      Math.min(this.maxConcurrentChunks, enabledCount * this.maxConcurrentPerWebhook)
    );
  }

  getInFlightCount(url: string): number {
    return this.inFlightByKey.get(canonicalWebhookKey(url)) ?? 0;
  }

  getCooldownRemainingMs(url: string): number {
    const key = canonicalWebhookKey(url);
    const now = this.nowImpl();
    const inFlight = this.inFlightByKey.get(key) ?? 0;
    const perKeyUntil = this.getEffectiveCooldownUntil(key, inFlight, now);
    const effectiveUntil = Math.max(perKeyUntil, this.globalCooldownUntilMs);
    return Math.max(0, effectiveUntil - now);
  }

  getGlobalCooldownRemainingMs(): number {
    return Math.max(0, this.globalCooldownUntilMs - this.nowImpl());
  }

  getIpBanRemainingMs(): number {
    const now = this.nowImpl();
    if (this.ipBanUntilMs > 0 && this.ipBanUntilMs <= now) {
      this.ipBanUntilMs = 0;
      return 0;
    }
    return Math.max(0, this.ipBanUntilMs - now);
  }

  reportIpBan(retryAfterMs: number): void {
    const now = this.nowImpl();
    const safeDelay =
      Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs) : 60_000;
    const nextUntil = now + safeDelay;
    if (nextUntil > this.ipBanUntilMs) {
      this.ipBanUntilMs = nextUntil;
    }
    if (nextUntil > this.globalCooldownUntilMs) {
      this.globalCooldownUntilMs = nextUntil;
    }
    // Wake all queued waiters immediately so they fail fast instead of blocking semaphore slots
    this.wakeMatchingWaiters(() => true);
  }

  reportResponseRateLimit(url: string, info: DiscordRateLimitInfo): void {
    const key = canonicalWebhookKey(url);
    const now = this.nowImpl();
    const resetAfterMs =
      info.resetAfterMs !== null && Number.isFinite(info.resetAfterMs) && info.resetAfterMs > 0
        ? Math.ceil(info.resetAfterMs)
        : 0;

    if (info.isGlobal && resetAfterMs > 0) {
      const nextGlobal = now + resetAfterMs;
      if (nextGlobal > this.globalCooldownUntilMs) {
        this.globalCooldownUntilMs = nextGlobal;
      }
    }

    if (info.remaining !== null && Number.isFinite(info.remaining) && resetAfterMs > 0) {
      const remaining = Math.max(0, Math.floor(info.remaining));
      const resetAtMs = now + resetAfterMs;
      const prev = this.proactiveByKey.get(key);
      if (!prev || prev.resetAtMs <= now || resetAtMs > prev.resetAtMs + 250) {
        this.proactiveByKey.set(key, { remaining, resetAtMs });
      } else {
        this.proactiveByKey.set(key, {
          remaining: Math.min(prev.remaining, remaining),
          resetAtMs: Math.max(prev.resetAtMs, resetAtMs),
        });
      }

      if (remaining <= 0) {
        const prevUntil = this.cooldownUntilByKey.get(key) ?? 0;
        if (resetAtMs > prevUntil) {
          this.cooldownUntilByKey.set(key, resetAtMs);
        }
      }
    } else if (info.remaining !== null && info.remaining > 0 && resetAfterMs === 0) {
      this.proactiveByKey.delete(key);
    }
  }

  reportRateLimit(url: string, retryAfterMs: number, isGlobal = false): void {
    const key = canonicalWebhookKey(url);
    const now = this.nowImpl();
    const safeDelay =
      Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs) : 0;
    const nextUntil = now + safeDelay;
    const prevUntil = this.cooldownUntilByKey.get(key) ?? 0;
    if (nextUntil > prevUntil) {
      this.cooldownUntilByKey.set(key, nextUntil);
    }
    if (isGlobal && nextUntil > this.globalCooldownUntilMs) {
      this.globalCooldownUntilMs = nextUntil;
    }
  }

  reportTransientFailure(url: string, cooldownMs = 3_000): void {
    const key = canonicalWebhookKey(url);
    const now = this.nowImpl();
    const safeDelay =
      Number.isFinite(cooldownMs) && cooldownMs > 0 ? Math.ceil(cooldownMs) : 0;
    if (safeDelay <= 0) {
      return;
    }
    const nextUntil = now + safeDelay;
    const prevUntil = this.cooldownUntilByKey.get(key) ?? 0;
    if (nextUntil > prevUntil) {
      this.cooldownUntilByKey.set(key, nextUntil);
    }
  }

  acquireWebhook(ownerId: string, excludeUrls?: ReadonlySet<string>): WebhookLease {
    const now = this.nowImpl();
    if (this.globalCooldownUntilMs > 0 && this.globalCooldownUntilMs <= now) {
      this.globalCooldownUntilMs = 0;
    }
    if (this.ipBanUntilMs > 0 && this.ipBanUntilMs <= now) {
      this.ipBanUntilMs = 0;
    }
    const globalWaitMs = Math.max(0, this.globalCooldownUntilMs - now);

    const byoUrl = this.resolveByoWebhook(ownerId);
    if (byoUrl) {
      const key = canonicalWebhookKey(byoUrl);
      const inFlight = this.inFlightByKey.get(key) ?? 0;
      const effectiveUntil = this.getEffectiveCooldownUntil(key, inFlight, now);
      const webhookWaitMs = Math.max(0, effectiveUntil - now);
      const waitMs = Math.max(webhookWaitMs, globalWaitMs);
      this.inFlightByKey.set(key, inFlight + 1);
      this.byoInFlightByKey.set(key, (this.byoInFlightByKey.get(key) ?? 0) + 1);
      return {
        id: null,
        url: byoUrl,
        isByo: true,
        waitMs,
        released: false,
      };
    }

    const enabled = this.getEnabledAdminWebhooks();
    if (enabled.length === 0) {
      throw new NoWebhookConfiguredError();
    }

    const excludeKeys =
      excludeUrls && excludeUrls.size > 0
        ? new Set(Array.from(excludeUrls, canonicalWebhookKey))
        : null;

    const count = enabled.length;
    const startCursor = this.rrCursor % count;

    // Tier 1: Healthy, non-excluded, inFlight < maxConcurrentPerWebhook, no active BYO (lowest inFlight, then RR)
    // Tier 2: Healthy, non-excluded (any inFlight, lowest inFlight, then RR)
    // Tier 3: Healthy, any (ignoring excludeKeys, lowest inFlight, then RR)
    // Tier 4: All in cooldown -> earliest cooldown expiry (lowest inFlight, then RR)
    let bestUnderCapIdx = -1;
    let bestUnderCapInFlight = Number.POSITIVE_INFINITY;

    let bestHealthyNonExcludedIdx = -1;
    let bestHealthyNonExcludedInFlight = Number.POSITIVE_INFINITY;

    let bestHealthyAnyIdx = -1;
    let bestHealthyAnyInFlight = Number.POSITIVE_INFINITY;

    let bestCooldownIdx = -1;
    let bestCooldownUntil = Number.POSITIVE_INFINITY;
    let bestCooldownInFlight = Number.POSITIVE_INFINITY;

    for (let offset = 0; offset < count; offset++) {
      const idx = (startCursor + offset) % count;
      const wh = enabled[idx]!;
      const key = canonicalWebhookKey(wh.url);
      const inFlight = this.inFlightByKey.get(key) ?? 0;
      const hasByo = (this.byoInFlightByKey.get(key) ?? 0) > 0;
      const effectiveCooldownUntil = this.getEffectiveCooldownUntil(key, inFlight, now);

      if (effectiveCooldownUntil <= now) {
        if (inFlight < bestHealthyAnyInFlight) {
          bestHealthyAnyInFlight = inFlight;
          bestHealthyAnyIdx = idx;
        }
        if (!excludeKeys?.has(key)) {
          if (inFlight < bestHealthyNonExcludedInFlight) {
            bestHealthyNonExcludedInFlight = inFlight;
            bestHealthyNonExcludedIdx = idx;
          }
          if (!hasByo && inFlight < this.maxConcurrentPerWebhook && inFlight < bestUnderCapInFlight) {
            bestUnderCapInFlight = inFlight;
            bestUnderCapIdx = idx;
          }
        }
      } else {
        if (
          effectiveCooldownUntil < bestCooldownUntil ||
          (effectiveCooldownUntil === bestCooldownUntil && inFlight < bestCooldownInFlight)
        ) {
          bestCooldownUntil = effectiveCooldownUntil;
          bestCooldownInFlight = inFlight;
          bestCooldownIdx = idx;
        }
      }
    }

    let chosenIdx: number;
    let webhookWaitMs = 0;

    if (bestUnderCapIdx !== -1) {
      chosenIdx = bestUnderCapIdx;
    } else if (bestHealthyNonExcludedIdx !== -1) {
      chosenIdx = bestHealthyNonExcludedIdx;
    } else if (bestHealthyAnyIdx !== -1) {
      chosenIdx = bestHealthyAnyIdx;
    } else {
      chosenIdx = bestCooldownIdx;
      webhookWaitMs = Math.max(0, bestCooldownUntil - now);
    }

    const waitMs = Math.max(webhookWaitMs, globalWaitMs);
    const chosen = enabled[chosenIdx]!;
    const chosenKey = canonicalWebhookKey(chosen.url);
    this.rrCursor = (chosenIdx + 1) % count;
    this.inFlightByKey.set(chosenKey, (this.inFlightByKey.get(chosenKey) ?? 0) + 1);

    return {
      id: chosen.id,
      url: chosen.url,
      isByo: false,
      waitMs,
      released: false,
    };
  }

  private tryAdmitWebhook(
    ownerId: string,
    excludeUrls?: ReadonlySet<string>
  ):
    | { kind: "admitted"; lease: WebhookLease }
    | {
        kind: "wait";
        waitMs: number | null;
        wakeOnRelease: boolean;
        isByo: boolean;
        byoKey: string | null;
      } {
    const now = this.nowImpl();
    if (this.globalCooldownUntilMs > 0 && this.globalCooldownUntilMs <= now) {
      this.globalCooldownUntilMs = 0;
    }
    if (this.ipBanUntilMs > 0 && this.ipBanUntilMs <= now) {
      this.ipBanUntilMs = 0;
    }
    const globalWaitMs = Math.max(0, this.globalCooldownUntilMs - now);

    const byoUrl = this.resolveByoWebhook(ownerId);
    if (byoUrl) {
      const byoKey = canonicalWebhookKey(byoUrl);
      const inFlight = this.inFlightByKey.get(byoKey) ?? 0;
      const effectiveCooldownUntil = this.getEffectiveCooldownUntil(byoKey, inFlight, now);
      const webhookWaitMs = Math.max(0, effectiveCooldownUntil - now);

      if (globalWaitMs > 0) {
        return {
          kind: "wait",
          waitMs: Math.max(globalWaitMs, webhookWaitMs),
          wakeOnRelease: false,
          isByo: true,
          byoKey,
        };
      }

      if (inFlight < 1 && webhookWaitMs === 0) {
        this.inFlightByKey.set(byoKey, inFlight + 1);
        this.byoInFlightByKey.set(byoKey, (this.byoInFlightByKey.get(byoKey) ?? 0) + 1);
        return {
          kind: "admitted",
          lease: {
            id: null,
            url: byoUrl,
            isByo: true,
            waitMs: 0,
            released: false,
          },
        };
      }

      return {
        kind: "wait",
        waitMs: webhookWaitMs > 0 ? webhookWaitMs : null,
        wakeOnRelease: inFlight > 0,
        isByo: true,
        byoKey,
      };
    }

    const enabled = this.getEnabledAdminWebhooks();
    if (enabled.length === 0) {
      throw new NoWebhookConfiguredError();
    }

    if (globalWaitMs > 0) {
      return {
        kind: "wait",
        waitMs: globalWaitMs,
        wakeOnRelease: false,
        isByo: false,
        byoKey: null,
      };
    }

    const excludeKeys =
      excludeUrls && excludeUrls.size > 0
        ? new Set(Array.from(excludeUrls, canonicalWebhookKey))
        : null;

    const count = enabled.length;
    const startCursor = this.rrCursor % count;

    // Prefer eligible unattempted (non-excluded) webhooks first; if none are eligible,
    // fall back to recovered previously attempted (excluded) webhooks that are now healthy
    // and under capacity rather than stalling on a long cooldown on an unrelated webhook.
    let bestNonExcludedIdx = -1;
    let bestNonExcludedInFlight = Number.POSITIVE_INFINITY;

    let bestExcludedIdx = -1;
    let bestExcludedInFlight = Number.POSITIVE_INFINITY;

    let hasHealthyBusy = false;
    let earliestCooldownUntil = Number.POSITIVE_INFINITY;

    for (let offset = 0; offset < count; offset++) {
      const idx = (startCursor + offset) % count;
      const wh = enabled[idx]!;
      const key = canonicalWebhookKey(wh.url);
      const inFlight = this.inFlightByKey.get(key) ?? 0;
      const hasByo = (this.byoInFlightByKey.get(key) ?? 0) > 0;
      const effectiveCooldownUntil = this.getEffectiveCooldownUntil(key, inFlight, now);

      if (effectiveCooldownUntil <= now) {
        if (!hasByo && inFlight < this.maxConcurrentPerWebhook) {
          if (!excludeKeys?.has(key)) {
            if (inFlight < bestNonExcludedInFlight) {
              bestNonExcludedInFlight = inFlight;
              bestNonExcludedIdx = idx;
            }
          } else if (inFlight < bestExcludedInFlight) {
            bestExcludedInFlight = inFlight;
            bestExcludedIdx = idx;
          }
        } else {
          hasHealthyBusy = true;
        }
      } else if (effectiveCooldownUntil < earliestCooldownUntil) {
        earliestCooldownUntil = effectiveCooldownUntil;
      }
    }

    const chosenIdx = bestNonExcludedIdx !== -1 ? bestNonExcludedIdx : bestExcludedIdx;

    if (chosenIdx !== -1) {
      const chosen = enabled[chosenIdx]!;
      const chosenKey = canonicalWebhookKey(chosen.url);
      this.rrCursor = (chosenIdx + 1) % count;
      this.inFlightByKey.set(chosenKey, (this.inFlightByKey.get(chosenKey) ?? 0) + 1);
      return {
        kind: "admitted",
        lease: {
          id: chosen.id,
          url: chosen.url,
          isByo: false,
          waitMs: 0,
          released: false,
        },
      };
    }

    // If any healthy webhook is actively in-flight at capacity, wait purely for its release
    // rather than sleeping on an unrelated webhook's cooldown window.
    const earliestWaitMs =
      !hasHealthyBusy && Number.isFinite(earliestCooldownUntil)
        ? Math.max(1, earliestCooldownUntil - now)
        : null;

    return {
      kind: "wait",
      waitMs: earliestWaitMs,
      wakeOnRelease: true,
      isByo: false,
      byoKey: null,
    };
  }

  private waitForEvent(meta: {
    wakeOnRelease: boolean;
    hasTimer: boolean;
    isByo: boolean;
    byoKey: string | null;
    signal?: AbortSignal;
  }): Promise<void> {
    if (meta.signal?.aborted) {
      return Promise.reject(createSchedulerAbortError(meta.signal));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: WebhookWaiter = {
        wakeOnRelease: meta.wakeOnRelease,
        hasTimer: meta.hasTimer,
        isByo: meta.isByo,
        byoKey: meta.byoKey,
        settled: false,
        wake: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          if (meta.signal && waiter.onAbort) {
            meta.signal.removeEventListener("abort", waiter.onAbort);
          }
          resolve();
        },
      };
      if (meta.signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.removeWaiter(waiter);
          reject(createSchedulerAbortError(meta.signal));
        };
        waiter.onAbort = onAbort;
        meta.signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private waitForTimerOrEvent(
    chunkMs: number,
    sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>,
    meta: {
      wakeOnRelease: boolean;
      hasTimer: boolean;
      isByo: boolean;
      byoKey: string | null;
      signal?: AbortSignal;
    }
  ): Promise<void> {
    if (meta.signal?.aborted) {
      return Promise.reject(createSchedulerAbortError(meta.signal));
    }
    return new Promise<void>((resolve, reject) => {
      const sleepAbort = new AbortController();
      let wokenByEvent = false;

      const cleanup = () => {
        this.removeWaiter(waiter);
        if (meta.signal && waiter.onAbort) {
          meta.signal.removeEventListener("abort", waiter.onAbort);
        }
      };

      const waiter: WebhookWaiter = {
        wakeOnRelease: meta.wakeOnRelease,
        hasTimer: meta.hasTimer,
        isByo: meta.isByo,
        byoKey: meta.byoKey,
        settled: false,
        wake: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          wokenByEvent = true;
          cleanup();
          sleepAbort.abort();
          resolve();
        },
      };

      if (meta.signal) {
        const onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const abortErr = createSchedulerAbortError(meta.signal);
          cleanup();
          sleepAbort.abort(abortErr);
          reject(abortErr);
        };
        waiter.onAbort = onAbort;
        meta.signal.addEventListener("abort", onAbort, { once: true });
      }

      this.waiters.push(waiter);

      let sleepPromise: Promise<void>;
      try {
        sleepPromise = sleepImpl(chunkMs, sleepAbort.signal);
      } catch (syncErr) {
        if (!waiter.settled) {
          waiter.settled = true;
          cleanup();
          reject(meta.signal?.aborted ? createSchedulerAbortError(meta.signal) : syncErr);
        }
        return;
      }

      sleepPromise.then(
        () => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanup();
          resolve();
        },
        (err) => {
          if (waiter.settled || wokenByEvent) return;
          waiter.settled = true;
          cleanup();
          if (meta.signal?.aborted) {
            reject(createSchedulerAbortError(meta.signal));
          } else {
            reject(err);
          }
        }
      );
    });
  }

  async acquireWebhookAsync(
    ownerId: string,
    options: AcquireWebhookAsyncOptions = {}
  ): Promise<WebhookLease> {
    const { excludeUrls, signal } = options;
    const sleepImpl = options.sleepImpl ?? defaultSchedulerSleep;
    const maxWaitChunkMs =
      typeof options.maxWaitChunkMs === "number" &&
      Number.isFinite(options.maxWaitChunkMs) &&
      options.maxWaitChunkMs > 0
        ? Math.max(1, Math.floor(options.maxWaitChunkMs))
        : DEFAULT_MAX_WAIT_CHUNK_MS;

    while (true) {
      if (signal?.aborted) {
        throw createSchedulerAbortError(signal);
      }

      const ipBanRemainingMs = this.getIpBanRemainingMs();
      if (ipBanRemainingMs > 0) {
        throw new UpstreamRateLimitedError(ipBanRemainingMs);
      }

      const decision = this.tryAdmitWebhook(ownerId, excludeUrls);
      if (decision.kind === "admitted") {
        return decision.lease;
      }

      if (decision.waitMs === null) {
        await this.waitForEvent({
          wakeOnRelease: decision.wakeOnRelease,
          hasTimer: false,
          isByo: decision.isByo,
          byoKey: decision.byoKey,
          signal,
        });
      } else {
        const chunkMs = Math.min(decision.waitMs, maxWaitChunkMs);
        await this.waitForTimerOrEvent(chunkMs, sleepImpl, {
          wakeOnRelease: decision.wakeOnRelease,
          hasTimer: true,
          isByo: decision.isByo,
          byoKey: decision.byoKey,
          signal,
        });
      }
    }
  }

  releaseWebhook(lease: WebhookLease): void {
    if (lease.released) {
      return;
    }
    lease.released = true;
    const key = canonicalWebhookKey(lease.url);
    const current = this.inFlightByKey.get(key) ?? 0;
    const nextInFlight = current <= 1 ? 0 : current - 1;
    if (nextInFlight === 0) {
      this.inFlightByKey.delete(key);
    } else {
      this.inFlightByKey.set(key, nextInFlight);
    }

    if (lease.isByo) {
      const currentByo = this.byoInFlightByKey.get(key) ?? 0;
      if (currentByo <= 1) {
        this.byoInFlightByKey.delete(key);
      } else {
        this.byoInFlightByKey.set(key, currentByo - 1);
      }
    }

    if (this.waiters.length === 0) {
      return;
    }

    const now = this.nowImpl();
    if (this.globalCooldownUntilMs > 0 && this.globalCooldownUntilMs <= now) {
      this.globalCooldownUntilMs = 0;
    }
    if (this.ipBanUntilMs > 0 && this.ipBanUntilMs <= now) {
      this.ipBanUntilMs = 0;
    }
    const globalActive = this.globalCooldownUntilMs > now;
    const nextHasByo = (this.byoInFlightByKey.get(key) ?? 0) > 0;

    this.wakeMatchingWaiters((w) => {
      if (w.isByo && w.byoKey !== key) {
        return false;
      }
      if (!w.hasTimer) {
        return true;
      }
      if (!w.wakeOnRelease || globalActive) {
        return false;
      }
      if (!w.isByo && nextHasByo) {
        return false;
      }
      const waiterCap = w.isByo ? 1 : this.maxConcurrentPerWebhook;
      return (
        nextInFlight < waiterCap &&
        this.getEffectiveCooldownUntil(key, nextInFlight, now) <= now
      );
    });
  }
}
