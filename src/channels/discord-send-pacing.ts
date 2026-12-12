/** Discord message creates and reaction adds share channel and bot-wide admission gates. */
const CHANNEL_INTERVAL_MS = 1_100;
const GLOBAL_INTERVAL_MS = 30;
const CLOCK_MARGIN_MS = 50;
const IDLE_TTL_MS = 5 * 60_000;
const MAX_IDLE_CHANNELS = 1_024;

interface ChannelGate {
  tail: Promise<unknown>;
  pending: number;
  nextStart: number;
  lastUsed: number;
}

function seconds(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed * 1000 : null;
}

// Node treats an overflowing timeout as 1ms; keep long provider cooldowns safe.
const wait = (delay: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.min(2_147_483_647, Math.max(1, Math.ceil(delay)))));

export class DiscordSendPacer {
  private readonly channels = new Map<string, ChannelGate>();
  private globalTail: Promise<unknown> = Promise.resolve();
  private globalNextStart = 0;
  private globalBlockedUntil = 0;
  private lastPruned = 0;

  /** Excludes queued/in-flight channels and unexpired cooldowns from retirement. */
  private prune(): void {
    const now = performance.now();
    const overLimit = this.channels.size > MAX_IDLE_CHANNELS;
    if (!overLimit && now - this.lastPruned < 60_000) return;
    this.lastPruned = now;
    for (const [id, gate] of this.channels) {
      if (gate.pending || gate.nextStart > now) continue;
      if (now - gate.lastUsed >= IDLE_TTL_MS || this.channels.size > MAX_IDLE_CHANNELS) this.channels.delete(id);
    }
  }

  private admitGlobal(): Promise<void> {
    const admitted = this.globalTail.then(async () => {
      for (;;) {
        const delay = Math.max(this.globalNextStart, this.globalBlockedUntil) - performance.now();
        if (delay <= 0) break;
        await wait(delay);
      }
      this.globalNextStart = performance.now() + GLOBAL_INTERVAL_MS;
    });
    this.globalTail = admitted.catch(() => {});
    return admitted;
  }

  run<T>(channelId: string, operation: () => Promise<T>): Promise<T> {
    this.prune();
    let gate = this.channels.get(channelId);
    if (!gate) {
      gate = { tail: Promise.resolve(), pending: 0, nextStart: 0, lastUsed: performance.now() };
      this.channels.set(channelId, gate);
    }
    const channel = gate;
    channel.pending++;
    const result = channel.tail.then(async () => {
      // Wait for this channel outside the global queue: another channel can
      // proceed while this one is cooling down or awaiting its response.
      for (;;) {
        const delay = channel.nextStart - performance.now();
        if (delay <= 0) break;
        await wait(delay);
      }
      await this.admitGlobal();
      channel.nextStart = performance.now() + CHANNEL_INTERVAL_MS;
      try {
        return await operation();
      } finally {
        channel.lastUsed = performance.now();
      }
    });
    channel.tail = result
      .catch(() => {})
      .finally(() => {
        channel.pending--;
        this.prune();
      });
    return result;
  }

  observeHeaders(channelId: string, headers: Headers): void {
    const remaining = headers.get('X-RateLimit-Remaining');
    const reset = seconds(headers.get('X-RateLimit-Reset-After'));
    if (remaining !== null && remaining.trim() !== '' && Number(remaining) === 0 && reset !== null) {
      this.block(channelId, reset, false);
    }
  }

  /** Caller validates that this is an actual Discord rejection envelope. */
  block(channelId: string, delayMs: number, global: boolean): void {
    if (!Number.isFinite(delayMs) || delayMs < 0) return;
    const until = performance.now() + delayMs + CLOCK_MARGIN_MS;
    const channel = this.channels.get(channelId);
    if (channel) channel.nextStart = Math.max(channel.nextStart, until);
    if (global) this.globalBlockedUntil = Math.max(this.globalBlockedUntil, until);
  }
}
