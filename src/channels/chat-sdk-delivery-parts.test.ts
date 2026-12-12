import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createDiscordAdapter } from '@chat-adapter/discord';
import type { Adapter } from 'chat';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import type { DeliveryPartObserver, DeliveryPartPlan } from './adapter.js';
import { wrapYenteDiscordChannelIds } from './discord.js';
import { createDeliveryPartObserver } from '../delivery-parts.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('per-part delivery observations', () => {
  it('retains actual SDK receipts when a later text chunk exhausts its rate-limit retries', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_url, args) => {
        const body = JSON.parse(String(args?.body));
        return new Response(JSON.stringify({ id: 'accepted-prefix', content: body.content }), { status: 200 });
      })
      .mockImplementation(
        async () => new Response(JSON.stringify({ retry_after: 0.01, global: false }), { status: 429 }),
      );
    vi.stubGlobal('fetch', fetcher);
    const adapter = wrapYenteDiscordChannelIds(
      createDiscordAdapter({
        botToken: 'fixture-not-a-real-token',
        publicKey: 'f'.repeat(64),
        applicationId: '1450000000000000003',
      }),
      'fixture',
      new Set(),
      { wasMessageHandled: () => false },
    );
    const bridge = createChatSdkBridge({
      adapter,
      supportsThreads: true,
      maxTextLength: 6,
      onInboundForwarded: () => {},
    });
    const db = new Database(':memory:');
    try {
      const content = { text: 'first\n\nsecond\n\nthird' };
      const result = bridge.deliver(
        '1580000000000000002',
        'discord:1450000000000000003:1580000000000000002:1580000000000000001',
        {
          kind: 'chat',
          content,
          deliveryParts: createDeliveryPartObserver(db, 'outbound', JSON.stringify(content)),
        },
      );
      const checked = expect(result).rejects.toThrow('Discord API error: 429');
      await vi.advanceTimersByTimeAsync(5000);
      await checked;
      expect(fetcher.mock.calls.map(([, args]) => JSON.parse(String(args?.body)).content)).toEqual([
        'first',
        'second',
        'second',
        'second',
      ]);
      expect(
        db.prepare('SELECT part_index,state,platform_message_id FROM delivery_parts ORDER BY part_index').all(),
      ).toEqual([
        { part_index: 0, state: 'accepted', platform_message_id: 'accepted-prefix' },
        { part_index: 1, state: 'rejected', platform_message_id: null },
        { part_index: 2, state: 'pending', platform_message_id: null },
      ]);
      expect(db.prepare('SELECT platform_content_sha256 FROM delivery_parts WHERE part_index=0').get()).toEqual({
        platform_content_sha256: createHash('sha256').update('first').digest('hex'),
      });
    } finally {
      db.close();
    }
  });
  it('records acceptance before posting another part and retains the failed and unattempted parts', async () => {
    const events: string[] = [];
    const plans: DeliveryPartPlan[][] = [];
    const observer: DeliveryPartObserver = {
      planned: (parts) => {
        plans.push(parts);
        events.push('planned');
      },
      sending: (index) => {
        events.push('sending:' + index);
      },
      accepted: (index, id, hash) => {
        expect(id).toBe('accepted-first');
        expect(hash).toMatch(/^[a-f0-9]{64}$/);
        events.push('accepted:' + index);
      },
      failed: (index, _error, rejected) => {
        events.push('failed:' + index + ':' + rejected);
      },
    };
    const failure = new TypeError('connection lost');
    const post = vi
      .fn()
      .mockImplementationOnce(async () => ({ id: 'accepted-first', raw: { content: 'first' } }))
      .mockImplementationOnce(async () => {
        expect(events).toContain('accepted:0');
        throw failure;
      });
    const bridge = createChatSdkBridge({
      adapter: { name: 'discord', postMessage: post } as unknown as Adapter,
      supportsThreads: true,
      maxTextLength: 6,
      onInboundForwarded: () => {},
    });
    await expect(
      bridge.deliver('parent', 'thread', {
        kind: 'chat',
        content: { text: 'first\n\nsecond\n\nthird' },
        deliveryParts: observer,
      }),
    ).rejects.toBe(failure);
    expect(post).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['planned', 'sending:0', 'accepted:0', 'sending:1', 'failed:1:false']);
    expect(plans[0]).toHaveLength(3);
    expect(plans[0][0]).toMatchObject({
      index: 0,
      count: 3,
      channelType: 'discord',
      platformId: 'parent',
      threadId: 'thread',
      fileCount: 0,
    });
  });

  it('aborts remaining parts when saving an accepted receipt fails', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'accepted-first' });
    const persistence = new Error('receipt store unavailable');
    const observer = {
      planned: vi.fn(),
      sending: vi.fn(),
      accepted: () => {
        throw persistence;
      },
      failed: vi.fn(),
    };
    const bridge = createChatSdkBridge({
      adapter: { name: 'discord', postMessage: post } as unknown as Adapter,
      supportsThreads: true,
      maxTextLength: 6,
      onInboundForwarded: () => {},
    });
    await expect(
      bridge.deliver('parent', 'thread', {
        kind: 'chat',
        content: { text: 'first\n\nsecond' },
        deliveryParts: observer,
      }),
    ).rejects.toBe(persistence);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
