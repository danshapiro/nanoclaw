import { createDiscordAdapter } from '@chat-adapter/discord';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { normalizeDiscordOutboundMarkdown, wrapYenteDiscordChannelIds } from './discord.js';

const CHANNEL = '1580000000000000001';
const PARENT = '1580000000000000002';
const GUILD = '1450000000000000003';
const CHANNEL_PATH = '/channels/' + CHANNEL + '/messages';
const THREAD = 'discord:' + GUILD + ':' + PARENT + ':' + CHANNEL;
const PAYLOAD = { content: 'one chunk' };

function discordLimit(seconds: number): Response {
  return new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: seconds, global: false }), {
    status: 429,
  });
}

function successful(id: string, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ id }), { status: 200, headers });
}

function adapter() {
  return wrapYenteDiscordChannelIds(
    createDiscordAdapter({ botToken: 'fixture-not-a-real-token', publicKey: 'f'.repeat(64), applicationId: GUILD }),
    'fixture',
    new Set(),
    {
      wasMessageHandled: () => false,
    },
  );
}

function underlying(a: ReturnType<typeof adapter>) {
  return (
    a as unknown as { discordFetch: (path: string, method: string, body: object) => Promise<Response> }
  ).discordFetch.bind(a);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Discord text-POST rate limit at the pinned SDK transport boundary', () => {
  it('posts the first part once and retries only the explicitly rejected second part after retry_after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => successful('accepted-first'))
      .mockImplementationOnce(async () => discordLimit(0.3))
      .mockImplementationOnce(async () => successful('accepted-tail'));
    vi.stubGlobal('fetch', fetcher);

    const bridge = createChatSdkBridge({
      adapter: adapter(),
      supportsThreads: true,
      maxTextLength: 2000,
      transformOutboundText: normalizeDiscordOutboundMarkdown,
      onInboundForwarded: () => {},
    });
    const first = 'a'.repeat(1692);
    const second = 'b'.repeat(308);
    const delivered = bridge.deliver(PARENT, THREAD, { kind: 'chat', content: { text: first + '\n\n' + second } });
    const checked = expect(delivered).resolves.toBe('accepted-first');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1099);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await checked;
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(
      fetcher.mock.calls.map(([url, args]) => [
        new URL(String(url)).pathname,
        args?.method,
        JSON.parse(String(args?.body)),
      ]),
    ).toEqual([
      ['/api/v10' + CHANNEL_PATH, 'POST', { content: first }],
      ['/api/v10' + CHANNEL_PATH, 'POST', { content: second }],
      ['/api/v10' + CHANNEL_PATH, 'POST', { content: second }],
    ]);
  });

  it('bounds repeated definitive rejections to two retries', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => discordLimit(0.01));
    vi.stubGlobal('fetch', fetcher);
    const result = expect(underlying(adapter())(CHANNEL_PATH, 'POST', PAYLOAD)).rejects.toThrow(
      'Discord API error: 429',
    );
    await vi.advanceTimersByTimeAsync(2200);
    await result;
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('does not send again if a second valid delay would cross the original deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetcher = vi.fn(async () => discordLimit(3));
    vi.stubGlobal('fetch', fetcher);
    const result = expect(underlying(adapter())(CHANNEL_PATH, 'POST', PAYLOAD)).rejects.toThrow(
      'Discord API error: 429',
    );
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not retry a malformed receipt after an actual 2xx acceptance', async () => {
    const fetcher = vi.fn(async () => new Response('not a known receipt', { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(adapter().postMessage(THREAD, { markdown: 'test' })).rejects.toThrow(SyntaxError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stops at an ambiguous response after an explicit rejection', async () => {
    vi.useFakeTimers();
    const ambiguous = new TypeError('transport disconnected');
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => discordLimit(0.01))
      .mockRejectedValueOnce(ambiguous);
    vi.stubGlobal('fetch', fetcher);
    const result = expect(underlying(adapter())(CHANNEL_PATH, 'POST', PAYLOAD)).rejects.toBe(ambiguous);
    await vi.advanceTimersByTimeAsync(1100);
    await result;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['over-budget retry-after', () => discordLimit(60)],
    ['malformed envelope', () => new Response('not JSON', { status: 429 })],
    ['missing delay', () => new Response('{}', { status: 429 })],
    ['non-numeric delay', () => new Response('{"retry_after":"0.3"}', { status: 429 })],
    ['negative delay', () => discordLimit(-0.3)],
    ['server error advertising a delay', () => new Response('{"retry_after":0.01}', { status: 500 })],
  ])('does not retry %s', async (_scenario, response) => {
    const fetcher = vi.fn(async () => response());
    vi.stubGlobal('fetch', fetcher);
    await expect(underlying(adapter())(CHANNEL_PATH, 'POST', PAYLOAD)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [CHANNEL_PATH + '/1', 'PATCH', PAYLOAD],
    ['/webhooks/1/token', 'POST', PAYLOAD],
    ['/channels/' + CHANNEL + '/typing', 'POST', PAYLOAD],
    [CHANNEL_PATH, 'POST', { ...PAYLOAD, embeds: [{}] }],
    [CHANNEL_PATH, 'POST', { ...PAYLOAD, attachments: [{}] }],
  ])('does not retry excluded transport call %s %s', async (path, method, body) => {
    const fetcher = vi.fn(async () => discordLimit(0.01));
    vi.stubGlobal('fetch', fetcher);
    await expect(underlying(adapter())(path, method, body)).rejects.toThrow('Discord API error: 429');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('paces concurrent text and file sends to the actual channel while another channel proceeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const starts: Array<{ time: number; channel: string; files: boolean }> = [];
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      starts.push({
        time: performance.now(),
        channel: new URL(String(url)).pathname,
        files: init?.body instanceof FormData,
      });
      return successful('accepted-' + starts.length);
    });
    vi.stubGlobal('fetch', fetcher);
    const a = adapter();
    const sends = [
      a.postMessage(THREAD, { markdown: 'first' }),
      a.postMessage(THREAD, {
        markdown: 'with file',
        files: [{ filename: 'fixture.txt', data: Buffer.from('fixture') }],
      }),
      a.postMessage(THREAD, { markdown: 'third' }),
      a.postMessage('discord:' + GUILD + ':' + PARENT + ':1580000000000000099', { markdown: 'independent' }),
    ];
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30);
    expect(starts).toHaveLength(2);
    expect(starts[1].channel).toContain('1580000000000000099');
    await vi.advanceTimersByTimeAsync(1069);
    expect(starts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts[2]).toEqual({ time: starts[0].time + 1100, channel: '/api/v10' + CHANNEL_PATH, files: true });
    await vi.advanceTimersByTimeAsync(1100);
    await Promise.all(sends);
    expect(starts[3]).toEqual({ time: starts[0].time + 2200, channel: '/api/v10' + CHANNEL_PATH, files: false });
  });

  it('spaces a burst of reactions per actual thread, including different messages and emoji', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const starts: { at: number; path: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(init.method).toBe('PUT');
      starts.push({ at: performance.now(), path: new URL(url).pathname });
      return new Response(null, { status: 204 });
    });
    const a = adapter();
    const reactions = [
      a.addReaction(THREAD, '100', '🎉'),
      a.addReaction(THREAD, '100', '🔥'),
      a.addReaction(THREAD, '101', '🚀'),
      a.addReaction('discord:' + GUILD + ':' + PARENT + ':1580000000000000099', '102', '🔥'),
    ];
    await vi.advanceTimersByTimeAsync(1099);
    expect(starts).toHaveLength(2);
    expect(starts[1].path).toContain('1580000000000000099');
    await vi.advanceTimersByTimeAsync(1101);
    await Promise.all(reactions);
    const sameThread = starts.filter(({ path }) => path.includes(CHANNEL));
    expect(sameThread.map(({ at }) => at - sameThread[0].at)).toEqual([0, 1100, 2200]);
    expect(sameThread.map(({ path }) => decodeURIComponent(path).split('/messages/')[1])).toEqual([
      '100/reactions/🎉/@me',
      '100/reactions/🔥/@me',
      '101/reactions/🚀/@me',
    ]);
  });

  it('respects a reaction cooldown without replaying the rejected reaction inside the adapter', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(discordLimit(2))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    const a = adapter();
    await expect(a.addReaction(THREAD, '100', '🔥')).rejects.toThrow('429');
    const next = a.addReaction(THREAD, '100', '🚀');
    await vi.advanceTimersByTimeAsync(2049);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(decodeURIComponent(fetcher.mock.calls[1][0])).toContain('/reactions/🚀/@me');
  });

  it('honors exhausted success headers before the next create and does not consume the receipt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetcher = vi
      .fn()
      .mockImplementationOnce(async () =>
        successful('first', { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '3' }),
      )
      .mockImplementationOnce(async () => successful('second'));
    vi.stubGlobal('fetch', fetcher);
    const a = adapter();
    expect((await a.postMessage(THREAD, { markdown: 'first' })).id).toBe('first');
    const second = a.postMessage(THREAD, { markdown: 'second' });
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(51);
    expect((await second).id).toBe('second');
  });

  it('applies an explicit global 429 cooldown to another channel without retrying a file', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetcher = vi
      .fn()
      .mockImplementationOnce(
        async () => new Response(JSON.stringify({ retry_after: 2, global: true }), { status: 429 }),
      )
      .mockImplementationOnce(async () => successful('independent'));
    vi.stubGlobal('fetch', fetcher);
    const a = adapter();
    await expect(
      a.postMessage(THREAD, {
        markdown: 'with file',
        files: [{ filename: 'fixture.txt', data: Buffer.from('fixture') }],
      }),
    ).rejects.toThrow('429');
    const next = a.postMessage('discord:' + GUILD + ':' + PARENT + ':1580000000000000099', { markdown: 'other' });
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(51);
    await next;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
