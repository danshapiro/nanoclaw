import { postGwsControl, resolveGwsFinalizationConfig } from '../../gws-finalization.js';

export type Draft = { account: 'personal' | 'glowforge'; draftId: string };
export type Preview = {
  from: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  revision: string;
};
export type SendMode = 'yente' | 'dan';
type Inspect = Draft & { action: 'inspect' };
type Decision =
  | (Draft & { action: 'send'; mode: SendMode; revision: string })
  | (Draft & { action: 'discard'; revision: string });
type Config = ReturnType<typeof resolveGwsFinalizationConfig>;

export class ReviewRefused extends Error {}

export function reviewGmailDraft(request: Inspect, config?: Config): Promise<Preview>;
export function reviewGmailDraft(request: Decision, config?: Config): Promise<{ status: 'sent' | 'discarded' }>;
export async function reviewGmailDraft(request: Inspect | Decision, config = resolveGwsFinalizationConfig()) {
  const result = await postGwsControl({ ...config, timeoutMs: 45_000 }, '/gmail/draft-review', request);
  if (result.status === 409) throw new ReviewRefused('The draft changed. Request a new review.');
  if (result.status === 422) throw new ReviewRefused('This draft cannot be reviewed verbatim. Review it in Gmail.');
  if (result.status === 429) throw new ReviewRefused('Gmail rate limit reached. Request a new review later.');
  if (result.status !== 200 || result.contentType.split(';')[0].trim() !== 'application/json')
    throw new Error('Gmail review failed with HTTP ' + result.status);
  const data = JSON.parse(result.body.toString('utf8'));
  if (request.action === 'inspect') {
    if (
      !data?.revision ||
      !['from', 'to', 'cc', 'bcc', 'subject', 'body', 'revision'].every((k) => typeof data[k] === 'string')
    )
      throw new Error('Incomplete Gmail preview');
    return data as Preview;
  }
  const status = request.action === 'send' ? 'sent' : 'discarded';
  if (data?.status !== status) throw new Error('Gmail did not confirm the requested action');
  return { status } as const;
}
