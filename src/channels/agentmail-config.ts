import fs from 'fs';

export const AGENTMAIL_CHANNEL_TYPE = 'agentmail';
export const DEFAULT_AGENTMAIL_ROUTES_PATH = '/srv/nanoclaw/agentmail-routes.json';
export const DEFAULT_AGENTMAIL_CATCHUP_PAGE_LIMIT = 25;
export const DEFAULT_AGENTMAIL_CATCHUP_MAX_PAGES = 4;
export const DEFAULT_AGENTMAIL_ROUTE_LEASE_MS = 5 * 60 * 1000;
export const DEFAULT_AGENTMAIL_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_AGENTMAIL_CATCHUP_INTERVAL_MS = 5 * 60 * 1000;
export type AgentMailEventType = 'message.received' | 'message.received.unauthenticated';
export const DEFAULT_AGENTMAIL_EVENT_TYPES = [
  'message.received',
  'message.received.unauthenticated',
] as const satisfies AgentMailEventType[];
const ALLOWED_AGENTMAIL_EVENT_TYPES = new Set<AgentMailEventType>([
  'message.received',
  'message.received.unauthenticated',
]);

export const AGENTMAIL_SENDER_GREENLIST_ENV = 'AGENTMAIL_SENDER_GREENLIST';
export const AGENTMAIL_AUTH_TRUSTED_SERVERS_ENV = 'AGENTMAIL_AUTH_TRUSTED_SERVERS';
export const DEFAULT_AGENTMAIL_AUTH_TRUSTED_SERVERS = ['amazonses.com', 'agentmail.to'] as const;

export type AgentMailAuthResultRequirement =
  | 'any'
  | 'pass'
  | 'none'
  | 'fail'
  | 'softfail'
  | 'neutral'
  | 'policy'
  | 'temperror'
  | 'permerror';

export type AgentMailDkimRequirement = AgentMailAuthResultRequirement | 'pass-aligned';

export type AgentMailSenderAuthPolicy = {
  spf: AgentMailAuthResultRequirement;
  dkim: AgentMailDkimRequirement;
  dmarc: AgentMailAuthResultRequirement;
};

export type AgentMailSenderAuthEvaluation =
  | {
      allowed: true;
      authservId: string;
    }
  | {
      allowed: false;
      reason: string;
      detail: string;
      authservId?: string;
    };

export type AgentMailRouteFile = {
  version: 1;
  domainEnv: 'AGENTMAIL_DOMAIN';
  maxRoutes: 3;
  routes: AgentMailRouteConfig[];
};

export type AgentMailRouteConfig = {
  localPart: string;
  name: string;
  agentGroupFolder: string;
  purpose: 'general' | 'qa-internal' | 'aidy-internal';
  sessionMode: 'per-thread';
};

export type AgentMailResolvedRoute = AgentMailRouteConfig & {
  inboxId: string;
  messagingGroupId: string;
};

export type AgentMailMessageLike = {
  inboxId: string;
  messageId: string;
  eventId?: string | null;
  threadId?: string | null;
  from?: string | null;
  from_?: string | null;
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  extractedText?: string | null;
  extracted_text?: string | null;
  extractedHtml?: string | null;
  extracted_html?: string | null;
  attachments?: unknown[];
  labels?: string[];
  headers?: Record<string, string | string[] | undefined>;
  timestamp?: string | null;
  createdAt?: string | null;
  receivedAt?: string | null;
};

export type AgentMailInboundContent = {
  text: string;
  html?: string;
  extractedText?: string;
  sender: string;
  senderId: string;
  senderName: string;
  inboxId: string;
  inboxLocalPart: string;
  messageId: string;
  threadId: string | null;
  subject: string;
  to: unknown;
  cc: unknown;
  bcc: unknown;
  labels: string[];
  attachments: unknown[];
  agentmail: {
    routePurpose: AgentMailRouteConfig['purpose'];
    provider: 'agentmail';
    inboxId: string;
    messageId: string;
    threadId: string | null;
    eventId: string | null;
  };
};

export function defaultAgentMailRouteFile(): AgentMailRouteFile {
  return {
    version: 1,
    domainEnv: 'AGENTMAIL_DOMAIN',
    maxRoutes: 3,
    routes: [
      {
        localPart: 'yente',
        name: 'AgentMail yente',
        agentGroupFolder: 'main',
        purpose: 'general',
        sessionMode: 'per-thread',
      },
      {
        localPart: 'yente-threads',
        name: 'AgentMail yente-threads',
        agentGroupFolder: 'main',
        purpose: 'qa-internal',
        sessionMode: 'per-thread',
      },
      {
        localPart: 'yente-aidy',
        name: 'AgentMail yente-aidy',
        agentGroupFolder: 'main',
        purpose: 'aidy-internal',
        sessionMode: 'per-thread',
      },
    ],
  };
}

export function readAgentMailRouteFile(path: string): AgentMailRouteFile {
  return JSON.parse(fs.readFileSync(path, 'utf8')) as AgentMailRouteFile;
}

export function resolveAgentMailRoutes(file: AgentMailRouteFile, env: NodeJS.ProcessEnv): AgentMailResolvedRoute[] {
  if (file.version !== 1) throw new Error(`Unsupported AgentMail route file version: ${String(file.version)}`);
  if (file.maxRoutes !== 3) throw new Error('AgentMail route file must set maxRoutes to 3');
  if (file.routes.length !== 3) throw new Error('Expected exactly three AgentMail routes for the free-tier inbox set');

  const domain = env[file.domainEnv]?.trim();
  if (!domain) throw new Error(`${file.domainEnv} is required when AgentMail is enabled`);
  if (!/^[A-Za-z0-9.-]+$/.test(domain)) throw new Error(`${file.domainEnv} must be a DNS domain`);

  const localParts = new Set<string>();
  return file.routes.map((route) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(route.localPart)) {
      throw new Error(`Invalid AgentMail inbox local part: ${route.localPart}`);
    }
    if (localParts.has(route.localPart)) throw new Error(`Duplicate AgentMail inbox local part: ${route.localPart}`);
    localParts.add(route.localPart);
    if (route.agentGroupFolder !== 'main') {
      throw new Error(`AgentMail route ${route.localPart} must target main in the initial Yente deployment`);
    }
    return {
      ...route,
      inboxId: `${route.localPart}@${domain}`,
      messagingGroupId: `mg-agentmail-${route.localPart}`,
    };
  });
}

export function catchupPageLimitFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.AGENTMAIL_CATCHUP_PAGE_LIMIT?.trim();
  if (!raw) return DEFAULT_AGENTMAIL_CATCHUP_PAGE_LIMIT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error('AGENTMAIL_CATCHUP_PAGE_LIMIT must be an integer from 1 through 100');
  }
  return parsed;
}

export function catchupMaxPagesFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.AGENTMAIL_CATCHUP_MAX_PAGES?.trim();
  if (!raw) return DEFAULT_AGENTMAIL_CATCHUP_MAX_PAGES;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
    throw new Error('AGENTMAIL_CATCHUP_MAX_PAGES must be an integer from 1 through 20');
  }
  return parsed;
}

export function agentMailEventTypesFromEnv(env: NodeJS.ProcessEnv): AgentMailEventType[] {
  const raw = env.AGENTMAIL_EVENT_TYPES?.trim();
  const values = raw
    ? raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [...DEFAULT_AGENTMAIL_EVENT_TYPES];
  return values.map((value) => {
    if (!ALLOWED_AGENTMAIL_EVENT_TYPES.has(value as AgentMailEventType)) {
      throw new Error(`Unsupported AGENTMAIL_EVENT_TYPES value: ${value}`);
    }
    return value as AgentMailEventType;
  });
}

const AUTH_RESULT_REQUIREMENTS = new Set<AgentMailAuthResultRequirement>([
  'any',
  'pass',
  'none',
  'fail',
  'softfail',
  'neutral',
  'policy',
  'temperror',
  'permerror',
]);
const DKIM_REQUIREMENTS = new Set<AgentMailDkimRequirement>([...AUTH_RESULT_REQUIREMENTS, 'pass-aligned']);

export function agentMailTrustedAuthServersFromEnv(env: NodeJS.ProcessEnv): Set<string> {
  const raw = env[AGENTMAIL_AUTH_TRUSTED_SERVERS_ENV]?.trim();
  const values = raw
    ? raw
        .split(/[\s,]+/)
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean)
    : [...DEFAULT_AGENTMAIL_AUTH_TRUSTED_SERVERS];

  for (const value of values) {
    if (!/^[a-z0-9.-]+$/.test(value)) {
      throw new Error(`${AGENTMAIL_AUTH_TRUSTED_SERVERS_ENV} contains an invalid auth service id: ${value}`);
    }
  }

  return new Set(values);
}

export const AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV = 'AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED';

// Kill switch, DISCORD_CATCHUP_DISABLED style: exact '1' after trimming; any
// other value (including garbage) leaves the reply-context exception enabled.
export function agentMailReplyContextExceptionDisabledFromEnv(env: NodeJS.ProcessEnv): boolean {
  return env[AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV]?.trim() === '1';
}

export function agentMailSenderAuthPoliciesFromEnv(env: NodeJS.ProcessEnv): Map<string, AgentMailSenderAuthPolicy> {
  const raw = env[AGENTMAIL_SENDER_GREENLIST_ENV]?.trim() ?? '';
  if (!raw) return new Map();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${AGENTMAIL_SENDER_GREENLIST_ENV} must be a JSON object mapping sender emails to auth policies`, {
      cause: err,
    });
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${AGENTMAIL_SENDER_GREENLIST_ENV} must be a JSON object mapping sender emails to auth policies`);
  }

  const policies = new Map<string, AgentMailSenderAuthPolicy>();
  for (const [email, policy] of Object.entries(parsed)) {
    const sender = normalizePolicyEmail(email);
    if (policies.has(sender)) throw new Error(`${AGENTMAIL_SENDER_GREENLIST_ENV} contains duplicate sender: ${sender}`);
    policies.set(sender, normalizeSenderAuthPolicy(sender, policy));
  }

  return policies;
}

function normalizePolicyEmail(email: string): string {
  const sender = email.trim().toLowerCase();
  if (!/^[^@\s<>]+@[^@\s<>]+$/.test(sender)) {
    throw new Error(`${AGENTMAIL_SENDER_GREENLIST_ENV} contains an invalid email address: ${sender || email}`);
  }
  return sender;
}

function normalizeSenderAuthPolicy(sender: string, policy: unknown): AgentMailSenderAuthPolicy {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error(`${AGENTMAIL_SENDER_GREENLIST_ENV}.${sender} must be an object with spf, dkim, and dmarc`);
  }
  const record = policy as Record<string, unknown>;
  const spf = normalizeAuthRequirement(`${AGENTMAIL_SENDER_GREENLIST_ENV}.${sender}.spf`, record.spf);
  const dkim = normalizeDkimRequirement(`${AGENTMAIL_SENDER_GREENLIST_ENV}.${sender}.dkim`, record.dkim);
  const dmarc = normalizeAuthRequirement(`${AGENTMAIL_SENDER_GREENLIST_ENV}.${sender}.dmarc`, record.dmarc);
  return { spf, dkim, dmarc };
}

function normalizeAuthRequirement(key: string, value: unknown): AgentMailAuthResultRequirement {
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  const normalized = value.trim().toLowerCase();
  if (!AUTH_RESULT_REQUIREMENTS.has(normalized as AgentMailAuthResultRequirement)) {
    throw new Error(`${key} must be one of ${[...AUTH_RESULT_REQUIREMENTS].join(', ')}`);
  }
  return normalized as AgentMailAuthResultRequirement;
}

function normalizeDkimRequirement(key: string, value: unknown): AgentMailDkimRequirement {
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  const normalized = value.trim().toLowerCase();
  if (!DKIM_REQUIREMENTS.has(normalized as AgentMailDkimRequirement)) {
    throw new Error(`${key} must be one of ${[...DKIM_REQUIREMENTS].join(', ')}`);
  }
  return normalized as AgentMailDkimRequirement;
}

export function nanoThreadIdForAgentMailMessage(route: AgentMailResolvedRoute, message: AgentMailMessageLike): string {
  const sourceThread = (message.threadId || message.messageId).trim();
  return `agentmail:${route.localPart}:${sourceThread}`;
}

export function senderEmailForAgentMailMessage(message: AgentMailMessageLike): string {
  const raw = (message.from ?? message.from_ ?? 'unknown@agentmail.local').trim();
  const match = raw.match(/<([^<>@\s]+@[^<>\s]+)>/);
  return (match?.[1] ?? raw).trim().toLowerCase();
}

type ParsedAuthMethod = {
  result: string;
  params: Record<string, string>;
};

type ParsedAuthenticationResults = {
  authservId: string;
  methods: Map<string, ParsedAuthMethod[]>;
};

export function evaluateAgentMailSenderAuthPolicy(
  message: AgentMailMessageLike,
  senderEmail: string,
  policy: AgentMailSenderAuthPolicy,
  trustedAuthServers: Set<string>,
): AgentMailSenderAuthEvaluation {
  if (policy.spf === 'any' && policy.dkim === 'any' && policy.dmarc === 'any') {
    return { allowed: true, authservId: 'not-required' };
  }

  const authResults = trustedAuthenticationResults(message, trustedAuthServers);
  if (!authResults) {
    return {
      allowed: false,
      reason: `sender_auth_failed:${senderEmail}:authentication_results_missing`,
      detail: 'no trusted Authentication-Results header was present',
    };
  }

  const spf = authRequirementMatches(authResults.methods.get('spf'), policy.spf);
  if (!spf) {
    return {
      allowed: false,
      reason: `sender_auth_failed:${senderEmail}:spf_${policy.spf}_required`,
      detail: authFailureDetail('spf', policy.spf, authResults.methods.get('spf')),
      authservId: authResults.authservId,
    };
  }

  const dkim =
    policy.dkim === 'pass-aligned'
      ? dkimPassesWithAlignedDomain(authResults.methods.get('dkim'), senderEmail)
      : authRequirementMatches(authResults.methods.get('dkim'), policy.dkim);
  if (!dkim) {
    return {
      allowed: false,
      reason: `sender_auth_failed:${senderEmail}:dkim_${policy.dkim}_required`,
      detail:
        policy.dkim === 'pass-aligned'
          ? `dkim=pass with header.i/header.d aligned to ${senderDomain(senderEmail)} is required`
          : authFailureDetail('dkim', policy.dkim, authResults.methods.get('dkim')),
      authservId: authResults.authservId,
    };
  }

  const dmarc = authRequirementMatches(authResults.methods.get('dmarc'), policy.dmarc);
  if (!dmarc) {
    return {
      allowed: false,
      reason: `sender_auth_failed:${senderEmail}:dmarc_${policy.dmarc}_required`,
      detail: authFailureDetail('dmarc', policy.dmarc, authResults.methods.get('dmarc')),
      authservId: authResults.authservId,
    };
  }

  return { allowed: true, authservId: authResults.authservId };
}

function trustedAuthenticationResults(
  message: AgentMailMessageLike,
  trustedAuthServers: Set<string>,
): ParsedAuthenticationResults | null {
  for (const value of authenticationResultsHeaderValues(message)) {
    const parsed = parseAuthenticationResultsHeader(value);
    if (parsed && trustedAuthServers.has(parsed.authservId)) return parsed;
  }
  return null;
}

function authenticationResultsHeaderValues(message: AgentMailMessageLike): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    if (name.toLowerCase() !== 'authentication-results') continue;
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (typeof item === 'string' && item.trim()) values.push(item.trim());
    }
  }
  return values;
}

function parseAuthenticationResultsHeader(value: string): ParsedAuthenticationResults | null {
  const segments = value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split(';')
    .map((segment) => segment.replace(/\n[ \t]*/g, ' ').trim())
    .filter(Boolean);
  const authservId = segments[0]?.split(/\s+/)[0]?.toLowerCase();
  if (!authservId) return null;

  const methods = new Map<string, ParsedAuthMethod[]>();
  for (const segment of segments.slice(1)) {
    const methodMatch = segment.match(/^([a-z][a-z0-9_-]*)\s*=\s*([a-z0-9_.-]+)/i);
    if (!methodMatch) continue;
    const method = methodMatch[1]!.toLowerCase();
    const result = methodMatch[2]!.toLowerCase();
    const rest = segment.slice(methodMatch[0].length);
    const params: Record<string, string> = {};
    for (const paramMatch of rest.matchAll(/([a-z][a-z0-9_.-]*)=("[^"]*"|[^\s;]+)/gi)) {
      params[paramMatch[1]!.toLowerCase()] = paramMatch[2]!.replace(/^"|"$/g, '').toLowerCase();
    }
    const entries = methods.get(method) ?? [];
    entries.push({ result, params });
    methods.set(method, entries);
  }

  return { authservId, methods };
}

function authRequirementMatches(
  methods: ParsedAuthMethod[] | undefined,
  requirement: AgentMailAuthResultRequirement,
): boolean {
  if (requirement === 'any') return true;
  return Boolean(methods?.some((method) => method.result === requirement));
}

function dkimPassesWithAlignedDomain(methods: ParsedAuthMethod[] | undefined, senderEmail: string): boolean {
  const expectedDomain = senderDomain(senderEmail);
  return Boolean(
    methods?.some((method) => {
      if (method.result !== 'pass') return false;
      const domains = [method.params['header.i'], method.params.i, method.params['header.d'], method.params.d]
        .map(dkimIdentityDomain)
        .filter((domain): domain is string => Boolean(domain));
      return domains.some((domain) => domain === expectedDomain);
    }),
  );
}

function dkimIdentityDomain(value: string | undefined): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/, '');
  const at = normalized.lastIndexOf('@');
  return at === -1 ? normalized : normalized.slice(at + 1);
}

function senderDomain(senderEmail: string): string {
  return senderEmail.split('@')[1]!.toLowerCase().replace(/\.$/, '');
}

function authFailureDetail(
  method: string,
  requirement: AgentMailAuthResultRequirement,
  methods: ParsedAuthMethod[] | undefined,
): string {
  const actual = methods?.map((entry) => entry.result).join(',') || 'missing';
  return `${method}=${requirement} is required; actual ${method} result(s): ${actual}`;
}

export function htmlToPlainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function firstText(...values: Array<string | null | undefined>): string | undefined {
  return values.find((value) => typeof value === 'string' && value.trim().length > 0)?.trim();
}

function headerValue(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const values = value
      .map((item) => headerValue(item))
      .filter((item): item is string => item !== undefined && item.length > 0);
    return values.length > 0 ? values.join(', ') : undefined;
  }
  try {
    return JSON.stringify(value);
    // eslint-disable-next-line no-catch-all/no-catch-all -- Header-like SDK fields can contain non-JSON values; fall back to a visible string.
  } catch {
    return String(value);
  }
}

function normalizeHeaderLineValue(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]*/g, '\n  ');
}

function appendHeader(
  headers: Map<string, { name: string; values: string[] }>,
  name: string,
  values: string | string[] | undefined,
): void {
  const trimmedName = name.trim();
  if (!trimmedName) return;
  const normalizedValues = (Array.isArray(values) ? values : [values])
    .filter((value): value is string => typeof value === 'string')
    .map((value) => normalizeHeaderLineValue(value.trim()));
  if (normalizedValues.length === 0) return;

  const key = trimmedName.toLowerCase();
  const existing = headers.get(key);
  if (existing) {
    existing.values.push(...normalizedValues);
  } else {
    headers.set(key, { name: trimmedName, values: normalizedValues });
  }
}

export function normalizedAgentMailHeaders(message: AgentMailMessageLike): Record<string, string | string[]> {
  const headers = new Map<string, { name: string; values: string[] }>();
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    appendHeader(headers, name, value);
  }

  const standardHeaders: Array<[string, unknown]> = [
    ['From', message.from ?? message.from_],
    ['To', message.to],
    ['Cc', message.cc],
    ['Bcc', message.bcc],
    ['Subject', message.subject],
  ];
  for (const [name, value] of standardHeaders) {
    const header = headerValue(value);
    if (header !== undefined && !headers.has(name.toLowerCase())) appendHeader(headers, name, header);
  }

  const ordered: Array<{ name: string; values: string[] }> = [];
  const added = new Set<string>();
  for (const name of standardHeaders.map(([headerName]) => headerName)) {
    const key = name.toLowerCase();
    const existing = headers.get(key);
    if (existing) {
      ordered.push(existing);
      added.add(key);
    }
  }
  for (const [key, value] of headers) {
    if (!added.has(key)) ordered.push(value);
  }

  return Object.fromEntries(
    ordered.map((header) => [header.name, header.values.length === 1 ? header.values[0]! : header.values]),
  );
}

function formatAgentMailHeaders(headers: Record<string, string | string[]>): string {
  return Object.entries(headers)
    .flatMap(([name, values]) => {
      const lines = Array.isArray(values) ? values : [values];
      return lines.map((value) => `${name}: ${value}`);
    })
    .join('\n');
}

function visibleAgentMailText(body: string, headers: Record<string, string | string[]>): string {
  const formattedHeaders = formatAgentMailHeaders(headers);
  if (!formattedHeaders) return body;
  return `Email headers:\n${formattedHeaders}\n\nEmail body:\n${body}`;
}

export function buildAgentMailInboundContent(
  route: Pick<AgentMailResolvedRoute, 'localPart' | 'inboxId' | 'purpose'>,
  message: AgentMailMessageLike,
): AgentMailInboundContent {
  const sender = senderEmailForAgentMailMessage(message);
  const html = firstText(message.extractedHtml, message.extracted_html, message.html);
  const body =
    (firstText(message.extractedText, message.extracted_text, message.text) ?? (html ? htmlToPlainText(html) : '')) ||
    '(empty email body)';
  const headers = normalizedAgentMailHeaders(message);

  return {
    text: visibleAgentMailText(body, headers),
    ...(html ? { html } : {}),
    ...(message.extractedText || message.extracted_text
      ? { extractedText: (message.extractedText ?? message.extracted_text)!.trim() }
      : {}),
    sender,
    senderId: `agentmail:${sender.toLowerCase()}`,
    senderName: sender,
    inboxId: route.inboxId,
    inboxLocalPart: route.localPart,
    messageId: message.messageId,
    threadId: message.threadId ?? null,
    subject: message.subject ?? '',
    to: message.to ?? [],
    cc: message.cc ?? [],
    bcc: message.bcc ?? [],
    labels: message.labels ?? [],
    attachments: message.attachments ?? [],
    agentmail: {
      routePurpose: route.purpose,
      provider: 'agentmail',
      inboxId: route.inboxId,
      messageId: message.messageId,
      threadId: message.threadId ?? null,
      eventId: message.eventId ?? null,
    },
  };
}
