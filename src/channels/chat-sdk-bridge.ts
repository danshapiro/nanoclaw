import { DeliveryUnavailableError, extractHttpStatusFromError } from '../delivery-errors.js';
/**
 * Chat SDK bridge — wraps a Chat SDK adapter + Chat instance
 * to conform to the NanoClaw ChannelAdapter interface.
 *
 * Used by Discord, Slack, and other Chat SDK-supported platforms.
 */
import http from 'http';
import { createHash } from 'node:crypto';

import {
  Chat,
  Card,
  CardText,
  Actions,
  Button,
  type Adapter,
  type ConcurrencyStrategy,
  type Message as ChatMessage,
} from 'chat';
import { log } from '../log.js';
import { SqliteStateAdapter } from '../state-sqlite.js';
import { registerWebhookAdapter } from '../webhook-server.js';
import { getAskQuestionRender } from '../db/sessions.js';
import { getMessagingGroupWithAgentCount } from '../db/messaging-groups.js';
import { normalizeOptions, type NormalizedOption, type QuestionRender } from './ask-question.js';
import { normalizeDiscordApplicationCommandInteraction } from './discord-commands.js';
import type { ChannelAdapter, ChannelSetup, InboundMessage } from './adapter.js';
import {
  MAX_INBOUND_ATTACHMENT_BYTES,
  INBOUND_ATTACHMENT_TIMEOUT_MS,
  stageInboundAttachment,
  stageInboundAttachmentBuffer,
} from '../yente/attachments.js';

/** Adapter with optional gateway support (e.g., Discord). */
interface GatewayAdapter extends Adapter {
  startGatewayListener?(
    options: { waitUntil?: (task: Promise<unknown>) => void },
    durationMs?: number,
    abortSignal?: AbortSignal,
    webhookUrl?: string,
  ): Promise<Response>;
}

type ForwardedEventAdapter = Pick<GatewayAdapter, 'name' | 'handleWebhook'>;

type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/**
 * Minimal shortcode -> unicode map for reaction emoji. Agents routinely pass
 * shortcodes like `white_check_mark` that @chat-adapter/discord's emoji table
 * does not resolve; the literal name is then sent to Discord which rejects it
 * with 400 (code 10014 Unknown Emoji). Resolve the common ones locally.
 */
const REACTION_EMOJI_SHORTCODES: Record<string, string> = {
  white_check_mark: '✅',
  check: '✅',
  thumbsup: '👍',
  thumbs_up: '👍',
  '+1': '👍',
  thumbsdown: '👎',
  thumbs_down: '👎',
  '-1': '👎',
  heart: '❤️',
  eyes: '👀',
  tada: '🎉',
  fire: '🔥',
  rocket: '🚀',
  laughing: '😂',
  joy: '😂',
  thinking: '🤔',
  thinking_face: '🤔',
  wave: '👋',
  pray: '🙏',
  clap: '👏',
  '100': '💯',
};

/** Resolve an emoji shortcode to unicode; pass unicode emoji through as-is. */
function resolveReactionEmoji(emoji: string): string {
  // Already unicode (contains a non-ASCII code point) -- pass through untouched.
  if ([...emoji].some((ch) => (ch.codePointAt(0) ?? 0) > 0x7f)) return emoji;
  const key = emoji.replace(/^:+|:+$/g, '').toLowerCase();
  return REACTION_EMOJI_SHORTCODES[key] ?? emoji;
}

/**
 * Discord thread ids have the 4-part shape `discord:guild:parentChannel:thread`,
 * and a thread's id equals its starter message's id -- but the starter message
 * row lives in the PARENT channel. Reacting to / editing the starter message
 * via the thread channel 404s (Discord 10008 Unknown Message), so retarget to
 * the parent channel (`discord:guild:parentChannel`).
 */
function retargetThreadStarterTid(tid: string, messageId: string): string {
  const parts = tid.split(':');
  if (parts.length === 4 && parts[0] === 'discord' && parts[3] === messageId) {
    return `${parts[0]}:${parts[1]}:${parts[2]}`;
  }
  return tid;
}

/** Reply context extracted from a platform's raw message. */
export interface ReplyContext {
  text: string;
  sender: string;
}

/** Extract reply context from a platform-specific raw message. Return null if no reply. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ReplyContextExtractor = (raw: Record<string, any>) => ReplyContext | null;

export interface ChatSdkBridgeConfig {
  adapter: Adapter;
  concurrency?: ConcurrencyStrategy;
  /** Bot token for authenticating forwarded Gateway events (required for interaction handling). */
  botToken?: string;
  /** Platform-specific reply context extraction. */
  extractReplyContext?: ReplyContextExtractor;
  /**
   * Whether this platform uses threads as the primary conversation unit.
   * See `ChannelAdapter.supportsThreads`. Declared by the calling channel
   * skill, not inferred, because some platforms (Discord) can be used either
   * way and the default depends on installation style.
   */
  supportsThreads: boolean;
  /**
   * Optional transform applied to outbound text/markdown before it reaches the
   * adapter. Used by channels that need to sanitize for a platform-specific
   * quirk (e.g. Telegram's legacy Markdown parse mode).
   */
  transformOutboundText?: (text: string) => string;
  /**
   * Maximum text length the underlying adapter accepts in a single message.
   * When set, the bridge splits outbound text longer than this on paragraph
   * → line → hard-char boundaries and posts multiple messages. Without this,
   * adapters like Discord (2000) and Telegram (4096) silently truncate
   * mid-response. The returned id is the first chunk's id so subsequent edits
   * and reactions still target the head of the reply.
   */
  maxTextLength?: number;
  /**
   * Invoked once per setup() with the local gateway webhook URL, immediately
   * after the webhook server binds and before the gateway listener starts.
   * The Discord channel uses this to arm its catch-up engine, which POSTs
   * synthesized gateway events back to this URL (see discord-catchup.ts).
   * The 24h gateway listener restart reuses the same URL, so this fires
   * exactly once per setup().
   */
  onGatewayWebhookReady?: (webhookUrl: string) => void;
  /**
   * Called with the platform message id immediately after a message is
   * actually forwarded inbound — i.e. a registered Chat SDK handler accepted
   * it and the host `onInbound` completed. Chat SDK dispatch resolves void
   * whether or not any handler matched, and the vendored adapters' forwards
   * resolve either way, so channels that keep route bookkeeping (Discord) use
   * this to distinguish "dispatched to a handler" from "no handler matched".
   * REQUIRED (not optional) so that wiring it is compile-gated: an optional
   * hook could be silently dropped by a channel factory, leaving every routed
   * message recorded as failed (plan-review round-2 finding 2).
   */
  onInboundForwarded: (messageId: string) => void;
  /**
   * Override for the Chat SDK's incoming-message dedupe TTL (default 300s).
   * Channels with their own idempotent claim/replay layer (Discord's
   * message-route claim + catch-up) set this BELOW their re-presentation
   * cadence so a re-presented message id dispatches again; the SDK layer
   * then only absorbs same-process duplicate bursts. Never set 0: the dedupe
   * TTL path (chat core + the sqlite state adapter's setIfNotExists) treats 0
   * as no-expiry (permanent dedupe).
   */
  dedupeTtlMs?: number;
}

type SerializableAttachment = Record<string, unknown>;
type AttachmentData = Buffer | Uint8Array | ArrayBuffer | string;
type ChatSdkAttachment = SerializableAttachment & {
  fetchData?: () => Promise<AttachmentData>;
};

export async function serializeChatSdkAttachmentForInbound(
  att: ChatSdkAttachment,
  serializedAttachment?: SerializableAttachment,
  options: { stagingDir?: string; maxBytes?: number; timeoutMs?: number; channel?: string } = {},
): Promise<SerializableAttachment> {
  const startedAt = Date.now();
  const entry: SerializableAttachment = {
    id: att.id,
    type: att.type,
    name: att.name,
    mimeType: att.mimeType,
    size: att.size,
    width: att.width,
    height: att.height,
  };

  const maxBytes = options.maxBytes ?? MAX_INBOUND_ATTACHMENT_BYTES;
  const url = attachmentDownloadUrl(att, serializedAttachment);
  const declaredSize = typeof att.size === 'number' ? att.size : sizeFromSerializedAttachment(serializedAttachment);
  if (declaredSize != null && declaredSize > maxBytes) {
    throw new Error(`Attachment is too large to download: ${declaredSize} bytes (limit ${maxBytes})`);
  }

  if (url) {
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs ?? INBOUND_ATTACHMENT_TIMEOUT_MS);
    try {
      const response = await fetch(url, { method: 'GET', signal: controller.signal });
      if (!response.ok) {
        await cancelResponseBody(response);
        throw new Error(`Attachment download failed with HTTP ${response.status}`);
      }
      const contentLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await cancelResponseBody(response);
        throw new Error(`Attachment is too large to download: ${contentLength} bytes (limit ${maxBytes})`);
      }
      const source = response.body ?? new ReadableStream<Uint8Array>({ start: (stream) => stream.close() });
      const staged = await stageInboundAttachment(source, {
        ...(options.stagingDir ? { stagingDir: options.stagingDir } : {}),
        maxBytes,
        signal: controller.signal,
      });
      entry.stagedHostPath = staged.stagedHostPath;
      entry.size = staged.sizeBytes;
      log.info('Inbound attachment staged', {
        channel: options.channel ?? 'chat-sdk',
        id: att.id,
        name: att.name,
        type: att.type,
        bytes: staged.sizeBytes,
        durationMs: Date.now() - startedAt,
      });
      return entry;
    } catch (error) {
      if (timedOut) {
        // eslint-disable-next-line preserve-caught-error -- Avoid retaining upstream details that can include signed URLs.
        throw new Error('Attachment download timed out');
      }
      if (error instanceof Error && error.message.startsWith('Attachment exceeds')) throw error;
      if (
        error instanceof Error &&
        (error.message.startsWith('Attachment is too large to download:') ||
          /^Attachment download failed with HTTP \d{3}$/.test(error.message))
      ) {
        throw error;
      }
      // eslint-disable-next-line preserve-caught-error -- Never retain an upstream error that may contain a signed URL.
      throw new Error('Attachment download failed');
    } finally {
      clearTimeout(timeout);
    }
  }

  if (!att.fetchData) return entry;
  let data: Buffer;
  try {
    data = bufferFromAttachmentData(
      await awaitWithTimeout(att.fetchData(), options.timeoutMs ?? INBOUND_ATTACHMENT_TIMEOUT_MS),
    );
  } catch (_error) {
    // eslint-disable-next-line preserve-caught-error -- Provider errors can contain signed attachment URLs.
    throw new Error('Attachment download failed');
  }
  if (data.byteLength > maxBytes) {
    throw new Error(`Attachment is too large to download: ${data.byteLength} bytes (limit ${maxBytes})`);
  }
  const staged = await stageInboundAttachmentBuffer(data, {
    ...(options.stagingDir ? { stagingDir: options.stagingDir } : {}),
    maxBytes,
  });
  entry.stagedHostPath = staged.stagedHostPath;
  entry.size = staged.sizeBytes;
  log.info('Inbound attachment staged', {
    channel: options.channel ?? 'chat-sdk',
    id: att.id,
    name: att.name,
    type: att.type,
    bytes: staged.sizeBytes,
    durationMs: Date.now() - startedAt,
  });
  return entry;
}

export function safeAttachmentDownloadError(error: unknown): string {
  if (error instanceof Error && error.message.startsWith('Attachment exceeds the ')) return error.message;
  if (error instanceof Error && error.message.startsWith('Attachment is too large to download:')) {
    return error.message;
  }
  if (error instanceof Error) {
    const status = /\bHTTP (\d{3})\b/.exec(error.message)?.[1];
    if (status) return `Attachment download failed with HTTP ${status}`;
  }
  return 'Attachment download failed';
}

export function shouldDownloadChatSdkAttachments(
  wiredAgentCount: number | null,
  isApprovalCandidate = false,
  isDeniedChannel = false,
): boolean {
  return wiredAgentCount === null || wiredAgentCount > 0 || (isApprovalCandidate && !isDeniedChannel);
}

async function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Attachment download timed out')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function bufferFromAttachmentData(data: AttachmentData): Buffer {
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
}

function attachmentDownloadUrl(
  att: SerializableAttachment,
  serializedAttachment?: SerializableAttachment,
): string | null {
  for (const source of [att, serializedAttachment]) {
    if (!source) continue;
    for (const key of ['url', 'proxyURL', 'proxyUrl', 'proxy_url']) {
      const value = source[key];
      if (typeof value === 'string' && isHttpUrl(value)) return value;
    }
  }
  return null;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function sizeFromSerializedAttachment(serializedAttachment?: SerializableAttachment): number | null {
  if (!serializedAttachment) return null;
  const value = serializedAttachment.size;
  return typeof value === 'number' ? value : null;
}

/**
 * Split `text` into chunks no larger than `limit`, preferring paragraph
 * breaks, then line breaks, then a hard character cut as a last resort.
 * Preserves code fences only structurally — a fenced block that straddles a
 * chunk boundary will render as two independent blocks on the receiving
 * platform, which is the same behavior as manually re-opening a fence.
 */
/**
 * Decode the actual option value from a button callback. Buttons are encoded
 * with an integer index (to keep under Telegram's 64-byte callback_data cap),
 * and the real value is looked up via `getAskQuestionRender(questionId)`.
 * Falls back to treating the tail as a literal value so old in-flight cards
 * (encoded before this shortening landed) still resolve.
 */
function resolveSelectedOption(
  render: { options: NormalizedOption[] } | undefined,
  eventValue: string | undefined,
  tail: string | undefined,
): string {
  const candidate = eventValue ?? tail ?? '';
  if (render && /^\d+$/.test(candidate)) {
    const idx = Number(candidate);
    if (render.options[idx]) return render.options[idx].value;
  }
  return candidate;
}

export function splitForLimit(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut <= 0) cut = remaining.lastIndexOf('\n', limit);
    if (cut <= 0) cut = remaining.lastIndexOf(' ', limit);
    if (cut <= 0) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

type ChatSdkForwardSource = 'subscribed' | 'mention' | 'dm' | 'plain';

type ChatSdkMessageIdentity = {
  id?: string;
  author?: {
    isMe?: boolean;
    isBot?: boolean | 'unknown';
    userId?: string;
    userName?: string;
    fullName?: string;
  };
};

export function isOwnChatSdkMessageForTest(message: ChatSdkMessageIdentity): boolean {
  const author = message.author as { isMe?: boolean } | undefined;
  return author?.isMe === true;
}

export async function forwardChatSdkInboundMessage<
  TMessage extends {
    id: string;
    author?: { isMe?: boolean; userId?: string; userName?: string };
  },
>(opts: {
  adapterName: string;
  channelId: string;
  threadId: string | null;
  message: TMessage;
  isMention: boolean;
  isGroup: boolean;
  source: ChatSdkForwardSource;
  onInbound: ChannelSetup['onInbound'];
  toInbound: (message: TMessage, isMention: boolean, isGroup: boolean) => Promise<InboundMessage>;
  onForwarded?: (messageId: string) => void;
}): Promise<'dropped' | 'forwarded'> {
  const { adapterName, channelId, threadId, message, isMention, isGroup, source, onInbound, toInbound, onForwarded } =
    opts;
  if (isOwnChatSdkMessageForTest(message)) {
    const author = message.author;
    log.warn('chat_sdk_same_bot_message_dropped', {
      adapter: adapterName,
      channelId,
      threadId,
      messageId: message.id,
      authorId: author?.userId,
      authorName: author?.userName,
      source,
    });
    return 'dropped';
  }

  await onInbound(channelId, threadId, await toInbound(message, isMention, isGroup));
  onForwarded?.(message.id);
  return 'forwarded';
}

export function createChatSdkBridge(config: ChatSdkBridgeConfig): ChannelAdapter {
  const { adapter } = config;
  const transformText = (t: string): string => (config.transformOutboundText ? config.transformOutboundText(t) : t);
  let chat: Chat;
  let state: SqliteStateAdapter;
  let setupConfig: ChannelSetup;
  let gatewayAbort: AbortController | null = null;

  async function messageToInbound(
    message: ChatMessage,
    isMention: boolean,
    isGroup?: boolean,
    channelId?: string,
  ): Promise<InboundMessage> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const serialized = message.toJSON() as Record<string, any>;

    // Download attachment data before serialization loses fetchData()
    const messagingGroup = channelId ? getMessagingGroupWithAgentCount(adapter.name, channelId) : null;
    const wiredAgentCount = channelId ? (messagingGroup?.agentCount ?? 0) : null;
    const isApprovalCandidate = isMention || isGroup === false;
    const isDeniedChannel = !!messagingGroup?.mg.denied_at;
    if (
      message.attachments &&
      message.attachments.length > 0 &&
      shouldDownloadChatSdkAttachments(wiredAgentCount, isApprovalCandidate, isDeniedChannel)
    ) {
      const enriched = [];
      const serializedAttachments = Array.isArray(serialized.attachments) ? serialized.attachments : [];
      for (const [index, att] of message.attachments.entries()) {
        const attachment = att as unknown as ChatSdkAttachment;
        let entry: SerializableAttachment;
        try {
          entry = await serializeChatSdkAttachmentForInbound(attachment, serializedAttachments[index], {
            channel: adapter.name,
          });
        } catch (err) {
          const safeError = safeAttachmentDownloadError(err);
          log.warn('Failed to download attachment', {
            channel: adapter.name,
            messageId: message.id,
            attachmentId: attachment.id,
            name: attachment.name,
            type: attachment.type,
            error: safeError,
          });
          entry = {
            id: attachment.id,
            type: attachment.type,
            name: attachment.name,
            mimeType: attachment.mimeType,
            size: attachment.size,
            width: attachment.width,
            height: attachment.height,
            error: safeError,
          };
        }
        enriched.push(entry);
      }
      serialized.attachments = enriched;
    }

    // Extract reply context via platform-specific hook
    if (config.extractReplyContext && message.raw) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const replyTo = config.extractReplyContext(message.raw as Record<string, any>);
      if (replyTo) serialized.replyTo = replyTo;
    }

    // Project chat-sdk's nested author into the flat sender fields the router
    // expects (see src/router.ts extractAndUpsertUser). Native adapters already
    // populate these directly; this brings chat-sdk adapters in line.
    const author = serialized.author as { userId?: string; fullName?: string; userName?: string } | undefined;
    if (author) {
      const name = author.fullName ?? author.userName;
      serialized.senderId = author.userId;
      serialized.sender = name;
      serialized.senderName = name;
    }

    // Drop raw to save DB space (can be very large)
    serialized.raw = undefined;

    return {
      id: message.id,
      kind: 'chat-sdk',
      content: serialized,
      timestamp: message.metadata.dateSent.toISOString(),
      isMention,
      isGroup,
    };
  }

  async function forwardInboundMessage(
    channelId: string,
    threadId: string,
    message: ChatMessage,
    isMention: boolean,
    isGroup: boolean,
    source: ChatSdkForwardSource,
  ): Promise<void> {
    await forwardChatSdkInboundMessage({
      adapterName: adapter.name,
      channelId,
      threadId,
      message,
      isMention,
      isGroup,
      source,
      // Prefer the strict inbound variant when the host provides it: it
      // propagates router failures instead of swallowing them, so the
      // acceptance hook stays silent on failure and the message remains
      // catch-up eligible instead of being falsely marked routed.
      onInbound: setupConfig.onInboundStrict ?? setupConfig.onInbound,
      toInbound: (message, isMention, isGroup) => messageToInbound(message, isMention, isGroup, channelId),
      onForwarded: config.onInboundForwarded,
    });
  }

  const bridge: ChannelAdapter = {
    name: adapter.name,
    channelType: adapter.name,
    supportsThreads: config.supportsThreads,

    async setup(hostConfig: ChannelSetup) {
      setupConfig = hostConfig;

      state = new SqliteStateAdapter();

      chat = new Chat({
        adapters: { [adapter.name]: adapter },
        userName: adapter.userName || 'NanoClaw',
        concurrency: config.concurrency ?? 'concurrent',
        state,
        logger: 'silent',
        dedupeTtlMs: config.dedupeTtlMs,
      });

      // Four SDK dispatch paths — bridge just forwards. All per-wiring
      // engage / accumulate / drop / subscribe decisions live in the host
      // router (src/router.ts routeInbound / evaluateEngage). The bridge
      // only resolves channel ids and sets the platform-confirmed isMention
      // flag that routeInbound evaluates; the router calls back into
      // bridge.subscribe(...) when a mention-sticky wiring engages.

      // Subscribed threads — every message in a thread we've previously
      // engaged. Carry the SDK's `message.isMention` through so mention-mode
      // wirings still fire on in-thread mentions.
      chat.onSubscribedMessage(async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        await forwardInboundMessage(channelId, thread.id, message, message.isMention === true, true, 'subscribed');
      });

      // @mention in an unsubscribed thread — SDK-confirmed bot mention.
      chat.onNewMention(async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        await forwardInboundMessage(channelId, thread.id, message, true, true, 'mention');
      });

      // DMs — by definition addressed to the bot. Thread id flows through
      // so sub-thread context reaches delivery (Slack users can open threads
      // inside a DM). Router collapses DM sub-threads to one session via
      // is_group=0 short-circuit.
      chat.onDirectMessage(async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        log.info('Inbound DM received', {
          adapter: adapter.name,
          channelId,
          sender: (message.author as any)?.fullName ?? (message.author as any)?.userId ?? 'unknown',
          threadId: thread.id,
        });
        await forwardInboundMessage(channelId, thread.id, message, true, false, 'dm');
      });

      // Plain messages in unsubscribed threads.
      //
      // Chat SDK dispatch (handling-events.mdx §"How routing works") is
      // exclusive: subscribed → onSubscribedMessage; unsubscribed+mention →
      // onNewMention; unsubscribed+pattern-match → onNewMessage. Registering
      // with `/[\s\S]*/` — which intentionally also matches the empty string —
      // lets the router see every plain message on every unsubscribed thread
      // the bot can see, including attachment-only posts: Discord sends those
      // with empty content, and the previous `/./` silently dropped them
      // (2026-08-15 incident). messageToInbound checks
      // getMessagingGroupWithAgentCount (~1 DB read) before downloading
      // attachments, skipping deterministic non-mention drops on unwired
      // channels while retaining files for mentions and DMs that may need approval.
      chat.onNewMessage(/[\s\S]*/, async (thread, message) => {
        const channelId = adapter.channelIdFromThreadId(thread.id);
        await forwardInboundMessage(channelId, thread.id, message, false, true, 'plain');
      });

      // Handle button clicks (ask_user_question)
      chat.onAction(async (event) => {
        if (!event.actionId.startsWith('ncq:')) return;
        const parts = event.actionId.split(':');
        if (parts.length < 3) return;
        const questionId = parts[1];
        const tail = parts.slice(2).join(':');
        const userId = event.user?.userId || '';

        // Resolve render metadata BEFORE dispatching onAction (which deletes the row).
        const render: QuestionRender | undefined = getAskQuestionRender(questionId);
        // New format: button id/value is an integer index into options (kept
        // short to fit Telegram's 64-byte callback_data cap). Old format:
        // the full value is embedded in actionId/value directly.
        const selectedOption = resolveSelectedOption(render, event.value, tail);
        const title = render?.title ?? '❓ Question';
        const matched = render?.options.find((o) => o.value === selectedOption);
        const selectedLabel = matched?.selectedLabel ?? selectedOption ?? '(clicked)';

        // The host validates approval identity before any card is consumed.
        const receipt =
          adapter.name === 'discord'
            ? {
                source: 'discord-component' as const,
                channelId: event.threadId.split(':').at(-1) ?? '',
                messageId: event.messageId.split(':').at(-1) ?? '',
              }
            : undefined;
        const accepted = setupConfig.onActionPreflight?.(questionId, selectedOption, userId, receipt);
        if (accepted === false) return;
        if (render?.preserveEmbed) {
          void setupConfig.onAction(questionId, selectedOption, userId, receipt);
          return;
        }

        // Update the card to show the selected answer and remove buttons
        try {
          const tid = event.threadId;
          await adapter.editMessage(tid, event.messageId, {
            markdown: `${title}\n\n${selectedLabel}`,
          });
        } catch (err) {
          log.warn('Failed to update card after action', { err });
        }
        void setupConfig.onAction(questionId, selectedOption, userId, receipt);
      });

      await chat.initialize();

      // Start Gateway listener for adapters that support it (e.g., Discord)
      const gatewayAdapter = adapter as GatewayAdapter;
      if (gatewayAdapter.startGatewayListener) {
        gatewayAbort = new AbortController();

        // Start local HTTP server to receive forwarded Gateway events (including interactions)
        const webhookUrl = await startLocalWebhookServer(gatewayAdapter, setupConfig, config.botToken);

        if (config.onGatewayWebhookReady) {
          try {
            config.onGatewayWebhookReady(webhookUrl);
          } catch (err) {
            log.error('onGatewayWebhookReady hook failed', { adapter: adapter.name, err });
          }
        }

        const startGateway = () => {
          if (gatewayAbort?.signal.aborted) return;
          // Capture the long-running listener promise via waitUntil
          let listenerPromise: Promise<unknown> | undefined;
          gatewayAdapter.startGatewayListener!(
            {
              waitUntil: (p: Promise<unknown>) => {
                listenerPromise = p;
              },
            },
            24 * 60 * 60 * 1000,
            gatewayAbort!.signal,
            webhookUrl,
          ).then(() => {
            // startGatewayListener resolves immediately with a Response;
            // the actual work is in the listenerPromise passed to waitUntil
            if (listenerPromise) {
              listenerPromise
                .then(() => {
                  if (!gatewayAbort?.signal.aborted) {
                    log.info('Gateway listener expired, restarting', { adapter: adapter.name });
                    startGateway();
                  }
                })
                .catch((err) => {
                  if (!gatewayAbort?.signal.aborted) {
                    log.error('Gateway listener error, restarting in 5s', { adapter: adapter.name, err });
                    setTimeout(startGateway, 5000);
                  }
                });
            }
          });
        };
        startGateway();
        log.info('Gateway listener started', { adapter: adapter.name });
      } else {
        // Non-gateway adapters (Slack, Teams, GitHub, etc.) — register on the shared webhook server
        registerWebhookAdapter(chat, adapter.name);
      }

      log.info('Chat SDK bridge initialized', { adapter: adapter.name });
    },

    async deliver(platformId: string, threadId: string | null, message): Promise<string | undefined> {
      // platformId is already in the adapter's encoded format (e.g. "telegram:6037840640",
      // "discord:guildId:channelId") — use it directly as the thread ID
      const tid = threadId ?? platformId;
      const content = message.content as Record<string, unknown>;

      if (content.operation === 'edit' && content.messageId) {
        await adapter.editMessage(
          retargetThreadStarterTid(tid, content.messageId as string),
          content.messageId as string,
          {
            markdown: transformText((content.text as string) || (content.markdown as string) || ''),
          },
        );
        return;
      }

      if (content.operation === 'reaction' && content.messageId && content.emoji) {
        const messageId = content.messageId as string;
        const emoji = resolveReactionEmoji(content.emoji as string);
        await adapter.addReaction(retargetThreadStarterTid(tid, messageId), messageId, emoji);
        return;
      }

      // Ask question card — render as Card with buttons
      if (content.type === 'ask_question' && content.questionId && content.options) {
        const questionId = content.questionId as string;
        const title = content.title as string;
        const question = content.question as string;
        if (!title) {
          throw new DeliveryUnavailableError(`ask_question ${questionId} is missing a title`, false);
        }
        const options: NormalizedOption[] = normalizeOptions(content.options as never);
        const card = Card({
          title,
          children: [
            CardText(question),
            Actions(
              // Encode button id/value with the option index rather than the
              // full value. Telegram caps callback_data at 64 bytes, and
              // long values (e.g. ISO datetimes, URLs) push the JSON payload
              // well past that. The onAction handlers resolve the index back
              // to the real value via getAskQuestionRender(questionId).
              options.map((opt, idx) =>
                Button({ id: `ncq:${questionId}:${idx}`, label: opt.label, value: String(idx) }),
              ),
            ),
          ],
        });
        const result = await adapter.postMessage(tid, {
          card,
          fallbackText: `${title}\n\n${question}\nOptions: ${options.map((o) => o.label).join(', ')}`,
        });
        return result?.id;
      }

      // Normal message
      const rawText = (content.markdown as string) || (content.text as string);
      const text = rawText ? transformText(rawText) : rawText;
      const fileUploads = message.files?.map((f) => ({ data: f.data, filename: f.filename }));
      if (!text && !fileUploads?.length) {
        throw new DeliveryUnavailableError('Message has no deliverable text or files', false);
      }
      const chunks =
        text && config.maxTextLength && text.length > config.maxTextLength
          ? splitForLimit(text, config.maxTextLength)
          : [text || ''];
      if (chunks.length > 1) {
        log.info('Outbound text split for adapter limit', {
          adapter: adapter.name,
          maxTextLength: config.maxTextLength,
          textLength: text.length,
          chunkCount: chunks.length,
        });
      }
      const filePlan = fileUploads?.map((file) => ({
        filename: file.filename,
        sha256: createHash('sha256').update(file.data).digest('hex'),
      }));
      const observer = message.deliveryParts;
      observer?.planned(
        chunks.map((chunk, index) => ({
          index,
          count: chunks.length,
          channelType: adapter.name,
          platformId,
          threadId: tid,
          fileCount: index === 0 ? (fileUploads?.length ?? 0) : 0,
          sourcePartSha256: createHash('sha256')
            .update(JSON.stringify({ markdown: chunk, files: index === 0 ? filePlan : undefined }))
            .digest('hex'),
        })),
      );
      let firstId: string | undefined;
      for (let index = 0; index < chunks.length; index++) {
        const attachFiles = index === 0 && fileUploads && fileUploads.length > 0;
        observer?.sending(index);
        let result;
        try {
          result = await adapter.postMessage(
            tid,
            attachFiles ? { markdown: chunks[index], files: fileUploads } : { markdown: chunks[index] },
          );
        } catch (error) {
          observer?.failed(index, error, !attachFiles && extractHttpStatusFromError(error) === 429);
          throw error;
        }
        const raw = result?.raw as { content?: unknown } | undefined;
        // Persist acceptance before another part can be sent. A write failure
        // aborts here with the sending guard intact; it never replays the part.
        observer?.accepted(
          index,
          result?.id,
          typeof raw?.content === 'string' ? createHash('sha256').update(raw.content).digest('hex') : undefined,
        );
        if (index === 0) firstId = result?.id;
      }
      return firstId;
    },

    async setTyping(platformId: string, threadId: string | null) {
      const tid = threadId ?? platformId;
      await adapter.startTyping(tid);
    },

    async teardown() {
      gatewayAbort?.abort();
      await chat.shutdown();
      log.info('Chat SDK bridge shut down', { adapter: adapter.name });
    },

    isConnected() {
      return true;
    },

    async subscribe(_platformId: string, threadId: string) {
      // Chat SDK's subscription state lives on the StateAdapter (not on the
      // Chat instance itself). SqliteStateAdapter.subscribe is idempotent —
      // a second call on an already-subscribed thread is a no-op. threadId
      // is the SDK's thread id, which is what the router already has from
      // the original inbound event.
      await state.subscribe(threadId);
    },
  };

  // Only expose openDM when the underlying Chat SDK adapter implements it.
  // Delegate straight to adapter.openDM rather than going through chat.openDM:
  // the latter dispatches via inferAdapterFromUserId, which only recognizes
  // Discord snowflakes, Slack U-ids, Teams 29:-ids, and gChat users/-ids, and
  // throws for everything else (Telegram numeric ids, iMessage, Matrix, …).
  // Calling adapter.openDM directly also preserves the adapter's native
  // platform_id encoding via channelIdFromThreadId (e.g. "telegram:<chatId>"),
  // which matches what onInbound stores in messaging_groups — avoiding a
  // duplicate-row / decode-error cascade at delivery time. See user-dm.ts for
  // the direct-addressable fallback when the adapter has no openDM at all.
  if (adapter.openDM) {
    bridge.openDM = async (userHandle: string): Promise<string> => {
      const threadId = await adapter.openDM!(userHandle);
      return adapter.channelIdFromThreadId(threadId);
    };
  }

  return bridge;
}

/**
 * Disable HTTP keep-alive idle-timeout races on the local webhook server.
 * Node's default keepAliveTimeout is 5s: after an idle gap the server closes
 * the kept-alive socket, and undici's pooled client (globalThis.fetch in the
 * Gateway forwarder) occasionally dispatches the next forward onto that
 * just-closed socket -> `TypeError: fetch failed` on the first forward after
 * a burst. Setting keepAliveTimeout = 0 removes the server-side idle close
 * entirely, so the client can never race a server-initiated close. Traffic
 * is low-volume and same-host (127.0.0.1), so connection handling cost is
 * negligible. Exported for tests.
 */
export function disableWebhookServerKeepAlive(server: http.Server): void {
  server.keepAliveTimeout = 0;
}

/**
 * Start a local HTTP server to receive forwarded Gateway events.
 * This is needed because the Gateway listener in webhook-forwarding mode
 * sends ALL raw events (including INTERACTION_CREATE for button clicks)
 * to the webhookUrl, which we handle here.
 */
function startLocalWebhookServer(
  adapter: GatewayAdapter,
  setupConfig: ChannelSetup,
  botToken?: string,
): Promise<string> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        handleForwardedEvent(body, adapter, setupConfig, botToken)
          .then(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
          })
          .catch((err) => {
            log.error('Webhook server error', { err });
            res.writeHead(500);
            res.end('{"error":"internal"}');
          });
      });
    });

    disableWebhookServerKeepAlive(server);

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const url = `http://127.0.0.1:${addr.port}/webhook`;
      log.info('Local webhook server started', { port: addr.port });
      resolve(url);
    });
  });
}

export async function handleForwardedEvent(
  body: string,
  adapter: ForwardedEventAdapter,
  setupConfig: ChannelSetup,
  botToken?: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  let event: { type: string; data: Record<string, unknown> };
  try {
    event = JSON.parse(body);
  } catch {
    return;
  }

  // Handle interaction events (button clicks) — not handled by adapter's handleForwardedGatewayEvent
  if (event.type === 'GATEWAY_INTERACTION_CREATE' && event.data) {
    const interaction = event.data;
    if (interaction.type === 2) {
      const normalized = normalizeDiscordApplicationCommandInteraction(interaction);
      if (normalized) {
        await acknowledgeDiscordInteraction(interaction, fetchImpl);
        await setupConfig.onInbound(normalized.platformId, normalized.threadId, {
          id:
            typeof interaction.id === 'string'
              ? `discord-command-${interaction.id}`
              : `discord-command-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          kind: 'chat-sdk',
          timestamp: new Date().toISOString(),
          isMention: true,
          isGroup: typeof interaction.guild_id === 'string',
          content: {
            text: normalized.text,
            sender: normalized.senderName,
            senderName: normalized.senderName,
            senderId: normalized.userId.replace(/^discord:/, ''),
            applicationCommand: true,
            commandName: normalized.commandName,
          },
        });
        return;
      }
    }
    // type 3 = MessageComponent (button/select)
    if (interaction.type === 3) {
      const customId = (interaction.data as Record<string, unknown>)?.custom_id as string;
      // In guilds the clicker is at interaction.member.user; in DMs it's interaction.user directly.
      const user =
        ((interaction.member as Record<string, unknown>)?.user as Record<string, string> | undefined) ??
        (interaction.user as Record<string, string> | undefined);
      const interactionId = interaction.id as string;
      const interactionToken = interaction.token as string;

      // Parse the selected option from custom_id
      let questionId: string | undefined;
      let tail: string | undefined;
      if (customId?.startsWith('ncq:')) {
        const colonIdx = customId.indexOf(':', 4); // after "ncq:"
        if (colonIdx !== -1) {
          questionId = customId.slice(4, colonIdx);
          tail = customId.slice(colonIdx + 1);
        }
      }

      // Update the card to show the selected answer and remove buttons
      const originalEmbeds =
        ((interaction.message as Record<string, unknown>)?.embeds as Array<Record<string, unknown>>) || [];
      const originalDescription = (originalEmbeds[0]?.description as string) || '';
      const render: QuestionRender | undefined = questionId ? getAskQuestionRender(questionId) : undefined;
      // Discord custom_id mirrors the new index-based encoding (see Button
      // construction). Decode back to the real option value for downstream.
      const selectedOption = resolveSelectedOption(render, tail, tail);
      const cardTitle = render?.title ?? ((originalEmbeds[0]?.title as string) || '❓ Question');
      const matchedOpt = render?.options.find((o) => o.value === selectedOption);
      const selectedLabel = matchedOpt?.selectedLabel ?? selectedOption ?? customId;
      const receipt = {
        source: 'discord-component' as const,
        channelId: typeof interaction.channel_id === 'string' ? interaction.channel_id : '',
        messageId:
          typeof (interaction.message as Record<string, unknown> | undefined)?.id === 'string'
            ? (interaction.message as Record<string, string>).id
            : '',
      };
      const accepted =
        questionId && selectedOption
          ? setupConfig.onActionPreflight?.(questionId, selectedOption, user?.id || '', receipt)
          : false;
      try {
        await fetchImpl(`https://discord.com/api/v10/interactions/${interactionId}/${interactionToken}/callback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: accepted === false ? 4 : 7,
            data:
              accepted === false
                ? { content: 'This approval is unavailable or belongs to a different requester.', flags: 64 }
                : render?.preserveEmbed
                  ? { content: selectedLabel, components: [] }
                  : {
                      embeds: [
                        {
                          title: cardTitle,
                          description: `${originalDescription}\n\n${selectedLabel}`,
                        },
                      ],
                      components: [], // remove buttons
                    },
          }),
        });
      } catch (err) {
        log.error('Failed to update interaction', { err });
      }
      if (accepted !== false && questionId && selectedOption)
        void setupConfig.onAction(questionId, selectedOption, user?.id || '', receipt);
      return;
    }
  }

  // Forward other events to the adapter's webhook handler for normal processing
  const fakeRequest = new Request('http://localhost/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-discord-gateway-token': botToken || '',
    },
    body,
  });
  await adapter.handleWebhook(fakeRequest, {});
}

async function acknowledgeDiscordInteraction(
  interaction: Record<string, unknown>,
  fetchImpl: FetchLike,
): Promise<void> {
  if (typeof interaction.id !== 'string' || typeof interaction.token !== 'string') return;
  try {
    const response = await fetchImpl(
      `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 5, data: { flags: 64 } }),
      },
    );
    if (!response.ok) {
      log.warn('Failed to acknowledge Discord application command', {
        status: response.status,
        text: await response.text(),
      });
    }
  } catch (err) {
    log.warn('Failed to acknowledge Discord application command', { err });
  }
}
