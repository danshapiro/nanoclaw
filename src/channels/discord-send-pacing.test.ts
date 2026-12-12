import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscordSendPacer } from './discord-send-pacing.js';

afterEach(() => vi.useRealTimers());

function timers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
}

describe('Discord create admission', () => {
  it('holds FIFO through a pending response without blocking another channel', async () => {
    timers();
    const pacer = new DiscordSendPacer();
    let release!: () => void;
    const started: string[] = [];
    const first = pacer.run(
      'one',
      () =>
        new Promise<void>((resolve) => {
          started.push('first');
          release = resolve;
        }),
    );
    const second = pacer.run('one', async () => {
      started.push('second');
    });
    const other = pacer.run('other', async () => {
      started.push('other');
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toEqual(['first', 'other']);
    release();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([first, second, other]);
    expect(started).toEqual(['first', 'other', 'second']);
  });

  it('does not retry a failed operation and still paces the next queued create', async () => {
    timers();
    const pacer = new DiscordSendPacer();
    const action = vi.fn(async () => {
      throw new TypeError('disconnected');
    });
    const failed = expect(pacer.run('one', action)).rejects.toThrow('disconnected');
    const next = vi.fn(async () => {});
    const succeeded = pacer.run('one', next);
    await vi.advanceTimersByTimeAsync(1099);
    expect(action).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    await succeeded;
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    { 'X-RateLimit-Remaining': '', 'X-RateLimit-Reset-After': '100' },
    { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '' },
    { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '-10' },
    { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': 'Infinity' },
    { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': 'NaN' },
    { 'X-RateLimit-Remaining': '1', 'X-RateLimit-Reset-After': '100' },
  ])('ignores unusable or unexhausted headers %j', async (headers) => {
    timers();
    const pacer = new DiscordSendPacer();
    await pacer.run('one', async () => {
      pacer.observeHeaders('one', new Headers(headers));
    });
    const action = vi.fn(async () => {});
    const result = pacer.run('one', action);
    await vi.advanceTimersByTimeAsync(1100);
    await result;
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('rechecks a newly extended global cooldown before releasing a waiting channel', async () => {
    timers();
    const pacer = new DiscordSendPacer();
    await pacer.run('one', async () => {
      pacer.block('one', 2000, true);
    });
    const action = vi.fn(async () => {});
    const result = pacer.run('other', action);
    await vi.advanceTimersByTimeAsync(1000);
    pacer.block('one', 3000, true);
    await vi.advanceTimersByTimeAsync(3050);
    await result;
    expect(action).toHaveBeenCalledTimes(1);
    expect(performance.now()).toBe(4050);
  });

  it('bounds idle channel state while preserving queued and future cooldowns', async () => {
    timers();
    const pacer = new DiscordSendPacer();
    const held = pacer.run('cooling', async () => {
      pacer.block('cooling', 120_000, false);
    });
    await held;
    const actions = Array.from({ length: 1100 }, (_, index) => pacer.run('channel-' + index, async () => {}));
    await vi.runAllTimersAsync();
    await Promise.all(actions);
    // This assertion protects bounded retained storage, rather than an API output.
    const channels = (pacer as unknown as { channels: Map<string, unknown> }).channels;
    expect(channels.size).toBeLessThanOrEqual(1024);
    expect(channels.has('cooling')).toBe(true);
    const action = vi.fn(async () => {});
    const next = pacer.run('cooling', action);
    await vi.advanceTimersByTimeAsync(120_050 - performance.now() - 1);
    expect(action).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(action).toHaveBeenCalledTimes(1);
  });
});
