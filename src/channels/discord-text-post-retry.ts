const MAX_RETRIES = 2;
const RETRY_WINDOW_MS = 5_000;
const RATE_LIMIT_PREFIX = 'Discord API error: 429 ';
const MESSAGE_CREATE_PATH = /^\/channels\/[0-9]+\/messages$/;
const installed = new WeakSet<object>();

type DiscordFetch = (path: string, method: string, body?: unknown) => Promise<Response>;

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

/** The pinned SDK throws this exact envelope only after receiving an HTTP response. */
function retryDelay(error: unknown): number | null {
  if (
    !(error instanceof Error) ||
    error.name !== 'NetworkError' ||
    !('adapter' in error) ||
    error.adapter !== 'discord' ||
    !('code' in error) ||
    error.code !== 'NETWORK_ERROR' ||
    !error.message.startsWith(RATE_LIMIT_PREFIX) ||
    error.message.length > 2_048
  ) {
    return null;
  }
  try {
    const response: unknown = JSON.parse(error.message.slice(RATE_LIMIT_PREFIX.length));
    if (
      typeof response === 'object' &&
      response !== null &&
      'retry_after' in response &&
      typeof response.retry_after === 'number' &&
      Number.isFinite(response.retry_after) &&
      response.retry_after >= 0
    ) {
      return Math.max(1, Math.ceil(response.retry_after * 1000));
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Unknown SDK/provider error shape is not safe to retry.
  }
  return null;
}

/**
 * Retry a single rejected text POST at the SDK's transport seam. The caller
 * handles multipart replies, so this cannot re-post an accepted earlier part.
 * Files, cards, edits, reactions, interaction callbacks and ambiguous errors
 * stay on their existing paths. If the SDK seam changes, retry nothing.
 */
export function installDiscordTextPostRetry(adapter: object): void {
  const transport = adapter as { discordFetch?: DiscordFetch };
  const original = transport.discordFetch;
  if (typeof original !== 'function' || installed.has(adapter)) return;

  transport.discordFetch = async function (path, method, body) {
    const post = () => original.call(this, path, method, body);
    if (method !== 'POST' || !MESSAGE_CREATE_PATH.test(path) || !isPlainTextMessage(body)) {
      return post();
    }

    const deadline = performance.now() + RETRY_WINDOW_MS;
    for (let retries = 0; ; retries++) {
      try {
        return await post();
      } catch (error) {
        const delay = retryDelay(error);
        if (delay === null || retries >= MAX_RETRIES || performance.now() + delay >= deadline) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        if (performance.now() >= deadline) throw error;
      }
    }
  };
  installed.add(adapter);
}
