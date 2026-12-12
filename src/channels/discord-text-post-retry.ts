import { DiscordSendPacer } from './discord-send-pacing.js';

const MAX_RETRIES = 2;
const RETRY_WINDOW_MS = 5_000;
const RATE_LIMIT_PREFIX = 'Discord API error: 429 ';
const MESSAGE_CREATE_PATH = /^\/channels\/([0-9]+)\/messages$/;
const REACTION_PATH = /^\/channels\/([0-9]+)\/messages\/[0-9]+\/reactions\/[^/]+\/@me$/;
const installed = new WeakSet<object>();

type DiscordFetch = (path: string, method: string, body?: unknown) => Promise<Response>;
type FilePost = (channelId: string, threadId: string, payload: unknown, files: unknown[]) => Promise<unknown>;

function pacedChannel(path: string, method: string): string | undefined {
  if (method === 'POST') return MESSAGE_CREATE_PATH.exec(path)?.[1];
  if (method === 'PUT') return REACTION_PATH.exec(path)?.[1];
  return undefined;
}

function isPlainTextMessage(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    Object.keys(body).length === 1 &&
    'content' in body &&
    typeof body.content === 'string' &&
    body.content.length > 0
  );
}

type Rejection = { delay: number; global: boolean; textPost: boolean };

/** The pinned SDK throws these envelopes only after receiving an HTTP response. */
function rejection(error: unknown): Rejection | null {
  if (
    !(error instanceof Error) ||
    error.name !== 'NetworkError' ||
    !('adapter' in error) ||
    error.adapter !== 'discord' ||
    !('code' in error) ||
    error.code !== 'NETWORK_ERROR' ||
    error.message.length > 2_048
  )
    return null;
  const prefix = error.message.startsWith(RATE_LIMIT_PREFIX)
    ? RATE_LIMIT_PREFIX
    : error.message.startsWith('Failed to post message: 429 ')
      ? 'Failed to post message: 429 '
      : null;
  if (!prefix) return null;
  try {
    const response: unknown = JSON.parse(error.message.slice(prefix.length));
    if (
      response &&
      typeof response === 'object' &&
      'retry_after' in response &&
      typeof response.retry_after === 'number' &&
      Number.isFinite(response.retry_after) &&
      response.retry_after >= 0 &&
      Number.isFinite(response.retry_after * 1000)
    )
      return {
        delay: Math.max(1, Math.ceil(response.retry_after * 1000)),
        global: 'global' in response && response.global === true,
        textPost: prefix === RATE_LIMIT_PREFIX,
      };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return null;
}

/** SDK error bodies are available here; failed-response headers are not. */
function observeRejection(pacer: DiscordSendPacer, channelId: string, error: unknown): void {
  const limit = rejection(error);
  if (limit) pacer.block(channelId, limit.delay, limit.global);
}

/**
 * Pace message creates and reaction adds at the pinned SDK transport seams.
 * Only a rejected plain-text POST can retry here. Reaction retries remain
 * owned by delivery. The SDK's private files method bypasses discordFetch:
 * it shares conservative admission/cooldown gates but does not expose headers.
 */
export function installDiscordTextPostRetry(adapter: object): void {
  const transport = adapter as { discordFetch?: DiscordFetch; postMessageWithFiles?: FilePost };
  const original = transport.discordFetch;
  if (typeof original !== 'function' || installed.has(adapter)) return;
  const pacer = new DiscordSendPacer();

  transport.discordFetch = async function (path, method, body) {
    const channelId = pacedChannel(path, method);
    if (!channelId) return original.call(this, path, method, body);
    let deadline = 0;
    let lastError: unknown;
    const send = () =>
      pacer.run(channelId, async () => {
        if (deadline && performance.now() >= deadline) throw lastError;
        if (!deadline) deadline = performance.now() + RETRY_WINDOW_MS;
        try {
          const response = await original.call(this, path, method, body);
          pacer.observeHeaders(channelId, response.headers);
          return response;
        } catch (error) {
          observeRejection(pacer, channelId, error);
          throw error;
        }
      });
    if (method !== 'POST' || !isPlainTextMessage(body)) return send();

    for (let retries = 0; ; retries++) {
      try {
        return await send();
      } catch (error) {
        lastError = error;
        const limit = rejection(error);
        if (!limit?.textPost || retries >= MAX_RETRIES || performance.now() + limit.delay >= deadline) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, limit.delay));
        if (performance.now() >= deadline) throw error;
      }
    }
  };
  const originalFiles = transport.postMessageWithFiles;
  if (typeof originalFiles === 'function') {
    transport.postMessageWithFiles = function (channelId, threadId, payload, files) {
      return pacer.run(channelId, async () => {
        try {
          return await originalFiles.call(this, channelId, threadId, payload, files);
        } catch (error) {
          observeRejection(pacer, channelId, error);
          throw error;
        }
      });
    };
  }
  installed.add(adapter);
}
