import { DEBUG, USER_ID } from "./config.js";
import { fetchWithTimeout } from "./http.js";

export type DiscordDynamicField =
  | { type: 1; name: string; value: string }
  | { type: 3; name: string; value: { url: string } };

export interface DiscordPatchResponse {
  status: number;
  retryAfterSec?: number;
  remaining?: string;
  limit?: string;
  resetAfter?: string;
}

export type PatchTransport = (
  appId: string,
  botToken: string,
  userId: string,
  dynamic: DiscordDynamicField[],
  label: string
) => Promise<DiscordPatchResponse>;

interface PendingUpdate {
  seq: number;
  fingerprint: string;
  dynamic: DiscordDynamicField[];
  forceSend: boolean;
}

/**
 * Default raw HTTP PATCH transport to Discord's profile widget identity endpoint.
 * Zero Discord libraries — single raw REST PATCH per widget (§2.2).
 */
export const defaultDiscordTransport: PatchTransport = async (
  appId,
  botToken,
  userId,
  dynamic,
  label
): Promise<DiscordPatchResponse> => {
  const url = `https://discord.com/api/v9/applications/${encodeURIComponent(appId)}/users/${encodeURIComponent(userId)}/identities/0/profile`;
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bot ${botToken}`,
          "User-Agent":
            "DiscordBot (https://github.com/discord/discord-api-docs, 1.0.0)",
        },
        body: JSON.stringify({ data: { dynamic } }),
      },
      15_000
    );

    const remaining = res.headers.get("x-ratelimit-remaining") ?? "?";
    const limit = res.headers.get("x-ratelimit-limit") ?? "?";
    const resetAfter = res.headers.get("x-ratelimit-reset-after") ?? "?";

    let retryAfterSec: number | undefined;
    if (res.status === 429) {
      const raHeader =
        res.headers.get("retry-after") ?? res.headers.get("x-ratelimit-reset-after");
      const parsed = raHeader ? Number(raHeader) : NaN;
      retryAfterSec = Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
    }

    return {
      status: res.status,
      retryAfterSec,
      remaining,
      limit,
      resetAfter,
    };
  } catch (err) {
    console.warn(
      `[${label}] Discord PATCH network error: ${(err as Error)?.message ?? err}`
    );
    return { status: 0 };
  }
};

/**
 * Per-widget serialized Discord PATCH controller implementing §6 E2, E3, E4, E7:
 *  - Serialized: at most 1 in-flight PATCH per widget (separate bucket per app).
 *  - Trailing-edge coalescing (E2): only stores the latest pending payload (no queue).
 *  - Monotonic sequence numbers (E3): discards payloads older than lastAckedSeq.
 *  - Diff against last successfully acked payload (E3/E7): failed PATCHes auto-retry.
 *  - 429 cooldown (E4): honors Retry-After + 0.5s without blocking poll loops.
 */
export class DiscordWidgetPatcher {
  private readonly appId: string;
  private readonly botToken: string;
  private readonly userId: string;
  private readonly label: string;
  private readonly transport: PatchTransport;

  private seqCounter = 0;
  private lastAckedSeq = 0;
  private lastAckedFingerprint: string | null = null;

  private inFlight = false;
  private cooldownUntil = 0;
  private pending: PendingUpdate | null = null;
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: {
    appId: string;
    botToken: string;
    userId?: string;
    label: string;
    transport?: PatchTransport;
  }) {
    this.appId = opts.appId;
    this.botToken = opts.botToken;
    this.userId = opts.userId ?? USER_ID;
    this.label = opts.label;
    this.transport = opts.transport ?? defaultDiscordTransport;
  }

  public nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  public getLastAckedSeq(): number {
    return this.lastAckedSeq;
  }

  public getLastAckedFingerprint(): string | null {
    return this.lastAckedFingerprint;
  }

  public isInCooldown(): boolean {
    return Date.now() < this.cooldownUntil;
  }

  /**
   * Submit a new desired widget state.
   * Returns immediately (never blocks callers on 429 cooldowns), or callers may
   * await the current flush pass.
   */
  public submit(
    seq: number,
    fingerprint: string,
    dynamic: DiscordDynamicField[],
    forceSend = false
  ): Promise<void> {
    // E3: discard stale payload older than already-acknowledged or newer pending seq
    if (seq < this.lastAckedSeq) {
      if (DEBUG) {
        console.log(`[${this.label}] Dropped stale payload seq=${seq} < acked=${this.lastAckedSeq}`);
      }
      return Promise.resolve();
    }
    if (this.pending && seq < this.pending.seq) {
      if (DEBUG) {
        console.log(`[${this.label}] Dropped stale payload seq=${seq} < pending=${this.pending.seq}`);
      }
      return Promise.resolve();
    }

    // E3/E7: skip only if identical to last SUCCESSFULLY ACKED payload
    if (!forceSend && fingerprint === this.lastAckedFingerprint) {
      if (DEBUG) console.log(`[${this.label}] No changes, skip`);
      return Promise.resolve();
    }

    // E2: trailing-edge coalescing — overwrite any earlier unsent pending state
    this.pending = { seq, fingerprint, dynamic, forceSend };
    return this.drain();
  }

  private scheduleCooldownDrain(): void {
    if (this.cooldownTimer) return;
    const delayMs = Math.max(100, this.cooldownUntil - Date.now());
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      this.drain().catch(() => {});
    }, delayMs);
    this.cooldownTimer.unref?.();
  }

  private async drain(): Promise<void> {
    if (this.inFlight) return;
    if (!this.pending) return;

    // E4: during 429 cooldown, keep coalescing latest pending state & flush when cooldown expires
    if (Date.now() < this.cooldownUntil) {
      this.scheduleCooldownDrain();
      return;
    }

    this.inFlight = true;
    try {
      while (this.pending) {
        if (Date.now() < this.cooldownUntil) {
          this.scheduleCooldownDrain();
          break;
        }

        const job = this.pending;
        this.pending = null;

        // Re-check staleness & diff right before sending
        if (job.seq < this.lastAckedSeq) continue;
        if (!job.forceSend && job.fingerprint === this.lastAckedFingerprint) {
          continue;
        }

        const res = await this.transport(
          this.appId,
          this.botToken,
          this.userId,
          job.dynamic,
          this.label
        );

        if (res.status >= 200 && res.status < 300) {
          this.lastAckedSeq = Math.max(this.lastAckedSeq, job.seq);
          this.lastAckedFingerprint = job.fingerprint;

          const remInt = res.remaining !== undefined ? Number(res.remaining) : NaN;
          const resetNum = res.resetAfter !== undefined ? Number(res.resetAfter) : NaN;
          const resetStr = Number.isFinite(resetNum) ? `${resetNum.toFixed(1)}s` : "?s";
          if (DEBUG || !Number.isFinite(remInt) || remInt <= 1) {
            console.log(
              `[${this.label}] Discord → ${res.status} | Rate: ${res.remaining ?? "?"}/${res.limit ?? "?"} remaining, resets in ${resetStr}`
            );
          }
        } else if (res.status === 429) {
          const retrySec = res.retryAfterSec ?? 60;
          const waitMs = Math.ceil((retrySec + 0.5) * 1_000);
          this.cooldownUntil = Date.now() + waitMs;
          console.warn(
            `[${this.label}] ⚠️ Rate limited (429) — cooling down ${(waitMs / 1000).toFixed(1)}s`
          );
          // Re-queue failed job only if no newer payload arrived while in flight
          if (!this.pending) {
            this.pending = job;
          }
          this.scheduleCooldownDrain();
          break;
        } else {
          // Network timeout (0) or 5xx/4xx: do NOT advance lastAckedFingerprint
          // so the next poll automatically retries (E3).
          console.warn(
            `[${this.label}] PATCH failed (status=${res.status}) — will retry on next poll`
          );
          break;
        }
      }
    } finally {
      this.inFlight = false;
    }
  }

  public dispose(): void {
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    this.pending = null;
  }
}
