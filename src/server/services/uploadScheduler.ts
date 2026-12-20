import type { VaultDb } from "../db.js";

export class NoWebhookConfiguredError extends Error {
  readonly status = 503;
  constructor(message = "No enabled Discord webhook configured") {
    super(message);
    this.name = "NoWebhookConfiguredError";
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
  nowImpl?: () => number;
}

/**
 * Rate-limit-aware, least-in-flight webhook scheduler with cached decrypted admin pool.
 * - Caches decrypted enabled admin webhooks in memory and auto-invalidates on explicit
 *   invalidateCache() calls OR whenever VaultDb.getWebhookPoolVersion() advances.
 * - Tracks per-webhook in-flight count and HTTP 429 cooldown windows.
 * - Routes users with an allowed BYO webhook exclusively to their BYO webhook with
 *   recommendedConcurrency = 1 to avoid self-rate-limiting.
 */
export class WebhookScheduler {
  private readonly db: VaultDb;
  private readonly maxConcurrentChunks: number;
  private readonly nowImpl: () => number;

  private cachedAdminWebhooks: CachedWebhook[] | null = null;
  private cachedPoolVersion = -1;
  private rrCursor = 0;

  private readonly inFlightByUrl = new Map<string, number>();
  private readonly cooldownUntilByUrl = new Map<string, number>();

  constructor(db: VaultDb, options: WebhookSchedulerOptions) {
    this.db = db;
    this.maxConcurrentChunks = Math.max(1, options.maxConcurrentChunks);
    this.nowImpl = options.nowImpl ?? Date.now;
  }

  invalidateCache(): void {
    this.cachedAdminWebhooks = null;
    this.cachedPoolVersion = -1;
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
    const activeUrls = new Set(activeWebhooks.map((w) => w.url));
    const now = this.nowImpl();
    for (const [url, until] of this.cooldownUntilByUrl.entries()) {
      if (!activeUrls.has(url) && until <= now && (this.inFlightByUrl.get(url) ?? 0) === 0) {
        this.cooldownUntilByUrl.delete(url);
      }
    }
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
    return Math.max(1, Math.min(this.maxConcurrentChunks, enabledCount));
  }

  getInFlightCount(url: string): number {
    return this.inFlightByUrl.get(url) ?? 0;
  }

  getCooldownRemainingMs(url: string): number {
    const until = this.cooldownUntilByUrl.get(url) ?? 0;
    return Math.max(0, until - this.nowImpl());
  }

  reportRateLimit(url: string, retryAfterMs: number): void {
    const now = this.nowImpl();
    const safeDelay = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs) : 0;
    const nextUntil = now + safeDelay;
    const prevUntil = this.cooldownUntilByUrl.get(url) ?? 0;
    if (nextUntil > prevUntil) {
      this.cooldownUntilByUrl.set(url, nextUntil);
    }
  }

  acquireWebhook(ownerId: string, excludeUrls?: ReadonlySet<string>): WebhookLease {
    const now = this.nowImpl();

    const byoUrl = this.resolveByoWebhook(ownerId);
    if (byoUrl) {
      const cooldownUntil = this.cooldownUntilByUrl.get(byoUrl) ?? 0;
      if (cooldownUntil > 0 && cooldownUntil <= now) {
        this.cooldownUntilByUrl.delete(byoUrl);
      }
      const waitMs = Math.max(0, cooldownUntil - now);
      this.inFlightByUrl.set(byoUrl, (this.inFlightByUrl.get(byoUrl) ?? 0) + 1);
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

    const count = enabled.length;
    const startCursor = this.rrCursor % count;

    // Tier 1: Healthy (not in cooldown) and not in excludeUrls
    // Tier 2: Healthy (ignoring excludeUrls)
    // Tier 3: All in cooldown -> earliest cooldownUntilMs (breaking ties by lowest inFlight, then RR)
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
      const cooldownUntil = this.cooldownUntilByUrl.get(wh.url) ?? 0;
      const inFlight = this.inFlightByUrl.get(wh.url) ?? 0;

      if (cooldownUntil <= now) {
        if (inFlight < bestHealthyAnyInFlight) {
          bestHealthyAnyInFlight = inFlight;
          bestHealthyAnyIdx = idx;
        }
        if (!excludeUrls?.has(wh.url) && inFlight < bestHealthyNonExcludedInFlight) {
          bestHealthyNonExcludedInFlight = inFlight;
          bestHealthyNonExcludedIdx = idx;
        }
      } else {
        if (
          cooldownUntil < bestCooldownUntil ||
          (cooldownUntil === bestCooldownUntil && inFlight < bestCooldownInFlight)
        ) {
          bestCooldownUntil = cooldownUntil;
          bestCooldownInFlight = inFlight;
          bestCooldownIdx = idx;
        }
      }
    }

    let chosenIdx: number;
    let waitMs = 0;

    if (bestHealthyNonExcludedIdx !== -1) {
      chosenIdx = bestHealthyNonExcludedIdx;
    } else if (bestHealthyAnyIdx !== -1) {
      chosenIdx = bestHealthyAnyIdx;
    } else {
      chosenIdx = bestCooldownIdx;
      waitMs = Math.max(0, bestCooldownUntil - now);
    }

    const chosen = enabled[chosenIdx]!;
    this.rrCursor = (chosenIdx + 1) % count;
    this.inFlightByUrl.set(chosen.url, (this.inFlightByUrl.get(chosen.url) ?? 0) + 1);

    return {
      id: chosen.id,
      url: chosen.url,
      isByo: false,
      waitMs,
      released: false,
    };
  }

  releaseWebhook(lease: WebhookLease): void {
    if (lease.released) {
      return;
    }
    lease.released = true;
    const current = this.inFlightByUrl.get(lease.url) ?? 0;
    if (current <= 1) {
      this.inFlightByUrl.delete(lease.url);
    } else {
      this.inFlightByUrl.set(lease.url, current - 1);
    }
  }
}
