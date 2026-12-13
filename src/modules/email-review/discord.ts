import { DiscordSendPacer } from '../../channels/discord-send-pacing.js';
import { readEnvFile } from '../../env.js';
import type { Preview } from './gmail.js';

// Discord's native button styles include green Success, which the Chat SDK omits.
export const choices = [
  { label: 'Discard', value: 'discard', style: 4 },
  { label: 'Leave in drafts', value: 'leave', style: 2 },
  { label: 'Send', value: 'send', style: 3 },
];

async function message(
  channelId: string,
  payload: object,
  { messageId, pacer }: { messageId?: string; pacer?: DiscordSendPacer },
) {
  const token = process.env.DISCORD_BOT_TOKEN || readEnvFile(['DISCORD_BOT_TOKEN']).DISCORD_BOT_TOKEN;
  if (!token || !/^\d+$/.test(channelId)) throw new Error('Missing Discord destination or token');
  const url = 'https://discord.com/api/v10/channels/' + channelId + '/messages' + (messageId ? '/' + messageId : '');
  const response = await fetch(url, {
    method: messageId ? 'PATCH' : 'POST',
    headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  pacer?.observeHeaders(channelId, response.headers);
  if (!response.ok) throw new Error('Discord email review returned HTTP ' + response.status);
  const result = (await response.json()) as { id?: string };
  if (!result.id) throw new Error('Discord did not acknowledge the email review');
  return result.id;
}

// Keep every character, including whitespace and Markdown, inside literal blocks.
// Reserve room for the gateway's acknowledgement and avoid splitting surrogate pairs.
function pages(preview: Preview) {
  const { from, to, cc, bcc, subject, body } = preview;
  let remaining = [
    'From: ' + from,
    'To: ' + to,
    ...(cc ? ['Cc: ' + cc] : []),
    ...(bcc ? ['Bcc: ' + bcc] : []),
    'Subject: ' + subject,
    '',
    body,
  ].join('\n');
  const chunks: string[] = [];
  while (remaining) {
    if (chunks.length >= 24) throw new Error('Draft requires too many Discord posts');
    let end = Math.min(3900, remaining.length);
    const fence = remaining.slice(0, end).indexOf('```');
    if (fence >= 0) end = fence + 2;
    if (end < remaining.length && /[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
    chunks.push('```\n' + remaining.slice(0, end) + '\n```');
    remaining = remaining.slice(end);
  }
  return chunks;
}

function reviewControls(userId: string, questionId: string) {
  const buttons = choices.map(({ label, style }, idx) => ({
    type: 2,
    style,
    label,
    custom_id: `ncq:${questionId}:${idx}`,
  }));
  return {
    content: `<@${userId}> Review this draft before sending. It stays in drafts if unanswered for 3 hours.`,
    allowed_mentions: { parse: [], users: [userId] },
    components: [{ type: 1, components: buttons }],
  };
}

export async function postReview(channelId: string, userId: string, questionId: string, preview: Preview) {
  const chunks = pages(preview);
  const pacer = new DiscordSendPacer();
  let messageId = '';
  for (const [i, description] of chunks.entries()) {
    const title =
      chunks.length === 1 ? 'Review email' : `Review email · ${questionId.slice(-6)} · ${i + 1} of ${chunks.length}`;
    const payload = {
      embeds: [{ title, description }],
      ...(i === chunks.length - 1 ? reviewControls(userId, questionId) : { allowed_mentions: { parse: [] } }),
    };
    messageId = await pacer.run(channelId, () => message(channelId, payload, { pacer }));
  }
  return messageId;
}

export function finishReview(channelId: string, messageId: string, outcome: string) {
  return message(channelId, { content: outcome, components: [], allowed_mentions: { parse: [] } }, { messageId });
}
