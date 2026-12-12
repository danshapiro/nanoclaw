import { describe, expect, it, vi } from 'vitest';
import type { Adapter } from 'chat';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import type { DeliveryPartObserver, DeliveryPartPlan } from './adapter.js';

describe('per-part delivery observations', () => {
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
