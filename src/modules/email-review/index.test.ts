import type { ChannelSetup } from '../../channels/adapter.js';
import { handleForwardedEvent } from '../../channels/chat-sdk-bridge.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeliveryActionHandler } from '../../delivery.js';
import type { Session } from '../../types.js';
import {
  canDispatchPlatformAction,
  getResponseHandlers,
  RejectedPlatformAction,
  type ResponsePayload,
} from '../../response-registry.js';
import { getHostQuestionRender } from '../../channels/ask-question.js';

const mocks = vi.hoisted(() => ({
  root: '',
  actions: new Map<string, DeliveryActionHandler>(),
  notify: vi.fn(),
  control: vi.fn(),
  owner: vi.fn(),
}));
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  get NANOCLAW_ROOT() {
    return mocks.root;
  },
}));
vi.mock('../../delivery.js', () => ({
  registerDeliveryAction: (key: string, fn: DeliveryActionHandler) => mocks.actions.set(key, fn),
}));
vi.mock('../../session-manager.js', () => ({ hostCorrelationPath: () => '/missing-test-pointer/current.json' }));
vi.mock('../permissions/db/user-roles.js', () => ({ isOwner: mocks.owner }));
vi.mock('../approvals/primitive.js', () => ({ notifyAgent: mocks.notify }));
vi.mock('./gmail.js', () => ({ reviewGmailDraft: mocks.control, ReviewRefused: class extends Error {} }));
import './index.js';

const session = { id: 'sess', agent_group_id: 'group' } as Session;
const target = { account: 'personal', draftId: 'r-123' };
const draft = {
  from: 'Dan <me@example.com>',
  to: 'friend@example.com',
  cc: 'cc@example.com',
  bcc: 'copy@example.com',
  subject: 'Hello *world*',
  body: ' Hi,\n\n@everyone  **hello**!\n  Dan\n',
  revision: 'r1',
};
const input = { ...target, hostInputId: 'in-1', routeKey: 'route', body: 'invented', action: 'send', userId: 'fake' };
const discord = vi.fn();
let db: Database.Database;
const request = () => mocks.actions.get('request_email_review')!(input, session, db, 'out');
const card = (index = 0) => {
  const body = discord.mock.calls[index][1].body;
  return JSON.parse(body instanceof FormData ? String(body.get('payload_json')) : body);
};
const click = (value = 'send-yente'): ResponsePayload => ({
  questionId: card().components[0].components[0].custom_id.split(':')[1],
  value,
  userId: '42',
  platformId: '',
  channelType: 'discord',
  threadId: null,
  transportReceipt: { source: 'discord-component', channelId: '77', messageId: '99' },
});
const respond = (payload: ResponsePayload) => getResponseHandlers().at(-1)!(payload);
beforeEach(() => {
  mocks.root = fs.mkdtempSync(path.join(os.tmpdir(), 'email-review-'));
  fs.writeFileSync(path.join(mocks.root, 'email-personal.jpg'), 'personal image');
  fs.writeFileSync(path.join(mocks.root, 'email-glowforge.png'), 'company image');
  vi.useFakeTimers();
  vi.stubEnv('DISCORD_BOT_TOKEN', 'test');
  vi.stubGlobal(
    'fetch',
    discord.mockReset().mockImplementation(async () => Response.json({ id: '99' })),
  );
  mocks.owner.mockReset().mockImplementation((id) => id === 'discord:42');
  mocks.control.mockReset().mockResolvedValueOnce(draft);
  mocks.notify.mockReset();
  db = new Database(':memory:');
  db.exec(`CREATE TABLE messages_in (seq,kind,channel_type,platform_id,thread_id,messaging_group_id,is_group,content,trigger,host_accepted_input_id,host_accepted_route_key,host_accepted_at,host_acceptance_ended_at);
  INSERT INTO messages_in VALUES(1,'chat-sdk','discord','discord:g:33','discord:g:33:77','mg',1,'{"senderId":"42"}',1,'in-1','route',datetime('now'),null)`);
  db.prepare('UPDATE messages_in SET host_accepted_at=?').run(new Date().toISOString());
});
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(3 * 3600_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(mocks.root, { recursive: true, force: true });
});
it('posts the saved draft with a single owner alert and four choices in the requesting thread', async () => {
  await request();
  expect(mocks.control).toHaveBeenCalledExactlyOnceWith({ ...target, action: 'inspect' });
  expect(discord.mock.calls[0][0]).toBe('https://discord.com/api/v10/channels/77/messages');
  expect(card().content).toContain('<@42>');
  expect(card().content).toContain('Send (Yente)');
  expect(card().content).toContain('Send (Dan)');
  expect(card().allowed_mentions).toEqual({ parse: [], users: ['42'] });
  const description = card().embeds[0].description;
  for (const text of [draft.from, draft.to, draft.cc, draft.bcc, draft.subject, draft.body])
    expect(description).toContain(text);
  expect(description).not.toContain('invented');
  expect(card().components[0].components.map((b: { label: string; style: number }) => [b.label, b.style])).toEqual([
    ['Discard', 4],
    ['Leave in drafts', 2],
    ['Send (Yente)', 3],
    ['Send (Dan)', 2],
  ]);
});
it('requires the original Discord component and consumes a send exactly once, including concurrent clicks', async () => {
  await request();
  const p = click();
  for (const bad of [
    { transportReceipt: undefined },
    { userId: '88' },
    { value: 'yes' },
    { value: 'send' },
    { transportReceipt: { ...p.transportReceipt!, channelId: '3' } },
    { transportReceipt: { ...p.transportReceipt!, messageId: '5' } },
  ]) {
    expect(canDispatchPlatformAction({ ...p, ...bad })).toBe(false);
    await expect(respond({ ...p, ...bad })).rejects.toBeInstanceOf(RejectedPlatformAction);
  }
  expect(canDispatchPlatformAction(p)).toBe(true);
  mocks.control.mockResolvedValueOnce({ status: 'sent' });
  const first = respond(p);
  await expect(respond(p)).rejects.toBeInstanceOf(RejectedPlatformAction);
  await expect(first).resolves.toBe(true);
  expect(mocks.control).toHaveBeenCalledTimes(2);
  expect(mocks.control).toHaveBeenLastCalledWith({ ...target, action: 'send', mode: 'yente', revision: 'r1' });
  expect(card(1).content).toBe('Email sent (Yente).');
  expect(card(1).components).toEqual([]);
  expect(getHostQuestionRender(p.questionId)).toBeUndefined();
});
it('sends plain text with Dan signature when Send (Dan) is clicked', async () => {
  await request();
  mocks.control.mockResolvedValueOnce({ status: 'sent' });
  await respond(click('send-dan'));
  expect(mocks.control).toHaveBeenLastCalledWith({ ...target, action: 'send', mode: 'dan', revision: 'r1' });
  expect(card(1).content).toBe('Email sent (Dan).');
});
it('leaves the draft alone and prevents later use of the same card', async () => {
  await request();
  await respond(click('leave'));
  expect(canDispatchPlatformAction(click())).toBe(false);
  expect(mocks.control).toHaveBeenCalledTimes(1);
  expect(card(1).content).toMatch(/drafts/i);
});
it('discards only the reviewed revision', async () => {
  await request();
  mocks.control.mockResolvedValueOnce({ status: 'discarded' });
  await respond(click('discard'));
  expect(mocks.control).toHaveBeenLastCalledWith({ ...target, action: 'discard', revision: 'r1' });
  expect(card(1).content).toMatch(/discarded/i);
});
it('leaves an expired card inert', async () => {
  await request();
  await vi.advanceTimersByTimeAsync(3 * 3600_000);
  expect(canDispatchPlatformAction(click())).toBe(false);
  expect(mocks.control).toHaveBeenCalledTimes(1);
  expect(card(1).content).toMatch(/expired/i);
});
it('rejects an unverified requester before retrieving mail', async () => {
  mocks.owner.mockReturnValue(false);
  await request();
  expect(discord).not.toHaveBeenCalled();
  expect(mocks.control).not.toHaveBeenCalled();
});
it('never retries uncertain sends or reports success', async () => {
  await request();
  mocks.control.mockRejectedValueOnce(new Error('timeout'));
  await respond(click());
  expect(card(1).content).toMatch(/check.*sent/i);
  expect(canDispatchPlatformAction(click())).toBe(false);
  expect(mocks.control).toHaveBeenCalledTimes(2);
});
it('never truncates a long message or lets Markdown break out of a code block', async () => {
  const body = 'A'.repeat(4400) + '\n\x60\x60\x60example\x60\x60\x60\nend';
  mocks.control.mockReset().mockResolvedValue({ ...draft, body });
  const posting = request();
  await vi.advanceTimersByTimeAsync(5000);
  await posting;
  const parts = discord.mock.calls.map((_, i) => card(i));
  expect(parts.length).toBeGreaterThan(1);
  for (const part of parts) {
    expect(part.embeds[0].title).toContain('Personal Gmail');
    expect(part.embeds[0].thumbnail.url).toBe('attachment://email-personal.jpg');
    expect(part.embeds[0].footer.text).toContain(draft.from);
  }
  const text = parts
    .map((p) => {
      const description = p.embeds[0].description;
      expect(description.length).toBeLessThan(4000);
      const inside = description.slice(4, -4);
      expect(inside).not.toContain('\x60\x60\x60');
      return inside;
    })
    .join('');
  expect(text.endsWith(body)).toBe(true);
  for (const p of parts.slice(0, -1)) expect(p.components?.length ?? 0).toBe(0);
  expect(parts.at(-1).components[0].components).toHaveLength(4);
});

it.each([
  [0, 'discard', { action: 'discard' }, 'discarded'],
  [1, 'leave', null, ''],
  [2, 'send-yente', { action: 'send', mode: 'yente' }, 'sent'],
  [3, 'send-dan', { action: 'send', mode: 'dan' }, 'sent'],
] as const)('routes Discord button %s (%s) through the gateway', async (index, value, controlArgs, status) => {
  await request();
  const payload = (...args: Parameters<ChannelSetup['onAction']>): ResponsePayload => ({
    channelType: 'discord',
    platformId: '',
    threadId: null,
    questionId: args[0],
    value: args[1],
    userId: args[2],
    transportReceipt: args[3],
  });
  const onAction = vi.fn((...args: Parameters<ChannelSetup['onAction']>) => respond(payload(...args)));
  const setup: ChannelSetup = {
    onInbound: vi.fn(),
    onInboundEvent: vi.fn(),
    onMetadata: vi.fn(),
    onAction,
    onActionPreflight: (...args) => canDispatchPlatformAction(payload(...args)),
  };
  const callback = vi.fn().mockResolvedValue(Response.json({}));
  const event = (userId: string) =>
    JSON.stringify({
      type: 'GATEWAY_INTERACTION_CREATE',
      data: {
        id: '123',
        token: 'test',
        type: 3,
        channel_id: '77',
        message: { id: '99', embeds: card().embeds },
        member: { user: { id: userId } },
        data: { custom_id: card().components[0].components[index].custom_id },
      },
    });
  const adapter = { name: 'discord', handleWebhook: vi.fn() };
  await handleForwardedEvent(event('88'), adapter, setup, 'test', callback);
  expect(JSON.parse(callback.mock.calls[0][1].body).data.flags).toBe(64);
  expect(onAction).not.toHaveBeenCalled();
  mocks.control.mockResolvedValueOnce({ status });
  await handleForwardedEvent(event('42'), adapter, setup, 'test', callback);
  await onAction.mock.results[0].value;
  expect(onAction.mock.calls[0][1]).toBe(value);
  const ack = JSON.parse(callback.mock.calls[1][1].body).data;
  expect(ack.components).toEqual([]);
  expect(ack.content).toContain(card().components[0].components[index].label);
  // Omit the original embed and its attachments from both edits so Discord preserves them.
  for (const edit of [ack, card(1)]) {
    expect(edit.embeds).toBeUndefined();
    expect(edit.attachments).toBeUndefined();
  }
  if (controlArgs)
    expect(mocks.control).toHaveBeenLastCalledWith({ ...target, ...controlArgs, revision: draft.revision });
  else expect(mocks.control).toHaveBeenCalledTimes(1);
});
it('does not post competing cards for one draft and lets a new request follow Leave', async () => {
  mocks.control.mockResolvedValue(draft);
  await Promise.all([request(), request()]);
  expect(discord).toHaveBeenCalledOnce();
  const old = click();
  await respond(click('leave'));
  await request();
  expect(discord).toHaveBeenCalledTimes(3);
  expect(canDispatchPlatformAction(old)).toBe(false);
});
it('keeps the draft if the card could not be delivered and allows a fresh review', async () => {
  discord.mockRejectedValueOnce(new Error('unavailable'));
  await request();
  expect(mocks.control).toHaveBeenCalledTimes(1);
  expect(mocks.notify.mock.calls[0][1]).toContain('Leave the draft');
  mocks.control.mockResolvedValueOnce(draft);
  await request();
  expect(discord).toHaveBeenCalledTimes(2);
});

it('does not flood Discord with fragmented code or offer a partial review', async () => {
  mocks.control.mockReset().mockResolvedValue({ ...draft, body: '\x60\x60\x60'.repeat(50) });
  const posting = request();
  await vi.advanceTimersByTimeAsync(60_000);
  await posting;
  expect(discord).not.toHaveBeenCalled();
  expect(mocks.notify).toHaveBeenCalledOnce();
});

it.each([
  ['personal', 'Personal Gmail', 'email-personal.jpg', 'personal image'],
  ['glowforge', 'Glowforge', 'email-glowforge.png', 'company image'],
])('identifies the %s account in the alert, title and corner thumbnail', async (account, label, filename, bytes) => {
  await mocks.actions.get('request_email_review')!({ ...input, account }, session, db, 'out');
  const message = card();
  expect(message.content).toContain(label);
  expect(message.embeds[0].title).toContain(label);
  expect(message.embeds[0].thumbnail.url).toBe('attachment://' + filename);
  expect(message.embeds[0].description).toContain('From: ' + draft.from);
  const init = discord.mock.calls[0][1];
  expect(init.headers['Content-Type']).toBeUndefined();
  const file = init.body.get('files[0]');
  expect(file.name).toBe(filename);
  expect(await file.text()).toBe(bytes);
});
it('keeps a clearly labeled review usable if a sender image is missing', async () => {
  fs.unlinkSync(path.join(mocks.root, 'email-personal.jpg'));
  await request();
  expect(card().embeds[0].title).toContain('Personal Gmail');
  expect(card().embeds[0].thumbnail).toBeUndefined();
  expect(card().embeds[0].description).toContain(draft.from);
  expect(canDispatchPlatformAction(click())).toBe(true);
});
