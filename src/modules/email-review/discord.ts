import fs from 'node:fs';
import path from 'node:path';
import { NANOCLAW_ROOT } from '../../config.js';
import { log } from '../../log.js';
import { DiscordSendPacer } from '../../channels/discord-send-pacing.js';
import { readEnvFile } from '../../env.js';
import type { Draft, Preview } from './gmail.js';

// Discord's native button styles include green Success, which the Chat SDK omits.
export const choices = [
  { label: 'Discard', value: 'discard', style: 4 },
  { label: 'Leave in drafts', value: 'leave', style: 2 },
  { label: 'Send (Yente)', value: 'send-yente', style: 3 },
  { label: 'Send (Dan)', value: 'send-dan', style: 2 },
];

const senders = {
  personal: { label: 'Personal Gmail', filename: 'email-personal.jpg', mime: 'image/jpeg', color: 0x4285f4 },
  glowforge: { label: 'Glowforge', filename: 'email-glowforge.png', mime: 'image/png', color: 0x00a1aa },
};

// These small assets belong to the private host configuration. They are only
// attached to the Discord review, never to the saved or outgoing email.
function senderImage(account: Draft['account']) {
  const { filename, mime } = senders[account];
  try {
    return new File([new Uint8Array(fs.readFileSync(path.join(NANOCLAW_ROOT, filename)))], filename, { type: mime });
  } catch (error) {
    log.warn('Email review sender image unavailable', { account, code: (error as NodeJS.ErrnoException).code });
    return undefined;
  }
}

async function message(
  channelId: string,
  payload: object,
  { messageId, pacer, image }: { messageId?: string; pacer?: DiscordSendPacer; image?: File },
) {
  const token = process.env.DISCORD_BOT_TOKEN || readEnvFile(['DISCORD_BOT_TOKEN']).DISCORD_BOT_TOKEN;
  if (!token || !/^\d+$/.test(channelId)) throw new Error('Missing Discord destination or token');
  const url = 'https://discord.com/api/v10/channels/' + channelId + '/messages' + (messageId ? '/' + messageId : '');
  const headers: Record<string, string> = { Authorization: 'Bot ' + token };
  let body: FormData | string;
  if (image) {
    body = new FormData();
    body.set('payload_json', JSON.stringify({ ...payload, attachments: [{ id: 0, filename: image.name }] }));
    body.set('files[0]', image);
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }
  const response = await fetch(url, {
    method: messageId ? 'PATCH' : 'POST',
    headers,
    body,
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

function reviewControls(userId: string, questionId: string, label: string) {
  const buttons = choices.map(({ label, style }, idx) => ({
    type: 2,
    style,
    label,
    custom_id: `ncq:${questionId}:${idx}`,
  }));
  return {
    content: `<@${userId}> Review before sending from **${label}**. **Send (Yente)** adds *Sent by Yente, Dan's AI agent* at the top and *Sent by Yente* at the bottom; **Send (Dan)** adds \`--dan\` at the bottom. No response in 3 hours leaves it in drafts.`,
    allowed_mentions: { parse: [], users: [userId] },
    components: [{ type: 1, components: buttons }],
  };
}

export async function postReview(
  channelId: string,
  userId: string,
  questionId: string,
  account: Draft['account'],
  preview: Preview,
) {
  const chunks = pages(preview);
  const { label, color } = senders[account];
  const image = senderImage(account);
  const pacer = new DiscordSendPacer();
  let messageId = '';
  for (const [i, description] of chunks.entries()) {
    const page = chunks.length === 1 ? '' : ` · ${questionId.slice(-6)} · ${i + 1} of ${chunks.length}`;
    const payload = {
      embeds: [
        {
          title: `From ${label}${page}`,
          color,
          description,
          ...(image && { thumbnail: { url: 'attachment://' + image.name } }),
          ...(chunks.length > 1 && { footer: { text: 'From: ' + preview.from } }),
        },
      ],
      ...(i === chunks.length - 1 ? reviewControls(userId, questionId, label) : { allowed_mentions: { parse: [] } }),
    };
    messageId = await pacer.run(channelId, () => message(channelId, payload, { pacer, image }));
  }
  return messageId;
}

export function finishReview(channelId: string, messageId: string, outcome: string) {
  return message(channelId, { content: outcome, components: [], allowed_mentions: { parse: [] } }, { messageId });
}
