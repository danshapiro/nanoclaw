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

function successful(id: string): Response {
  return new Response(JSON.stringify({ id }), { status: 200 });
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
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(299);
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
    await vi.advanceTimersByTimeAsync(100);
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
    await vi.advanceTimersByTimeAsync(100);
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
});
