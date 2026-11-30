# AgentMail Reply-Context Exception Implementation Plan

> **For agentic workers:** Execute this plan task by task with a fresh
> implementer and a specification-plus-quality review after every task. Track
> progress with the checkbox steps below.

## User Request

### Requested result
Inbound AgentMail replies from non-greenlisted senders are delivered (routed to the agent session) when the message belongs to a conversation Yente initiated outbound — for example, a restaurant replying to a reservation inquiry Yente sent — instead of being blocked as `sender_not_greenlisted`. Cold inbound (a new conversation) from non-greenlisted senders stays blocked exactly as today, and outbound sending is unchanged.

### Explicit constraints
- Runtime changes land only on the NanoClaw fork (github.com/danshapiro/nanoclaw), branch work based on `overlay/shapiroserver2`; never upstream `main`.
- The reply-detection signal must be provider-attested thread linkage (the inbound message shares the AgentMail thread with a prior Yente outbound message), not a client-supplied In-Reply-To header alone.
- Cold inbound from non-greenlisted senders must remain blocked; suppression-before-routing and idempotent routing must not change.
- The sender greenlist with per-sender SPF/DKIM/DMARC policy stays in place for all non-reply inbound.
- Follow TDD: failing behavioral test first for each task; do not reduce existing test coverage.
- Keep code and logs observable: structured logging for the exception decision; persisted route state must distinguish reply-context routing from ordinary routing.
- No secrets in code, env, or docs; OneCLI/AgentMail key handling unchanged.
- This run does not deploy, does not merge to overlay/shapiroserver2, and does not touch the live host; production deploy and shapiroserver2 repo updates (deploy pin, Deployment.md contract, smoke expectations) are an explicit follow-up step.

### Accepted tradeoffs and residuals
- Deliberate, user-approved loosening of the sender greenlist: anyone who receives an outbound email from Yente can get their reply in that thread delivered to the agent, without SPF/DKIM/DMARC policy checks; thread membership is provider-attested so outsiders cannot force their way into an existing thread by header forgery. Accepted under the stated threat model.
- If catch-up batch ordering cannot guarantee the outbound row exists before its replies are processed, a same-batch reply could still be blocked once; acceptable only if validation confirms that is rare or impossible.
- Live e2e verification against the real AgentMail provider happens in the follow-up deploy/smoke step, not in this run.

**Goal:** A reply sent by anyone Yente emailed can reach the Yente agent session through AgentMail, while cold email from strangers stays blocked and all existing routing guarantees hold.

**Architecture:** Extend the AgentMail route-state ledger with a nullable `route_reason` column and a provider-thread index, add a state lookup that detects prior Yente outbound mail in a provider thread (matching only provider-attested label provenance, never forgeable header-based suppression reasons), and use that lookup at the sender-greenlist gate in `routeMessage` to bypass the block for reply-context messages, guarded by a `AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED` kill switch. Because the runtime only learns about skill-helper outbound sends (the `using-yente-agentmail` helper sends through the provider API directly, not through `deliver()`) when catch-up observes them, a local-row lookup alone would miss a fast reply; the gate therefore falls back to fetching the provider's own thread object (`client.inboxes.threads.get`) and accepting the reply when the provider-attested thread contains a message from our own inbox address carrying the `sent` or `nanoclaw:outbound` label (both provider/API-applied, not spoofable by external senders). On any provider-fetch error the gate fails safe and blocks as configured. `deliver()` additionally records its own outbound send synchronously as a suppressed row (using the thread id from the reply response or the stored reply context), so runtime replies normally resolve from local state without the extra provider call. Thread-membership boundary, stated honestly: the provider derives its thread id from standard email headers (`Message-ID`/`In-Reply-To`/`References`), so anyone holding a copy of Yente's outbound mail (its recipient, or anyone the recipient forwards it to) can send mail that joins the thread — that is exactly the recipient-side delivery the user accepted. What non-recipients cannot do is produce a valid reference: observed provider message ids are high-entropy (Amazon SES 128-bit ids and UUIDs), so a cold forged-reference join is not an opportunistic attack. The provider is not documented to thread by subject alone; the post-run smoke list includes a negative forged-reference probe to keep this claim checked against the real provider.

**Tech Stack:** TypeScript (Node 22), vitest 4 with real in-memory better-sqlite3 (`initTestDb` + `runMigrations`), pnpm 10, ESLint 9 + prettier (husky pre-commit runs `format:fix`).

## Global Constraints

- All work happens in the worktree `/home/dan/code/nanoclaw-agentmail-reply-context/.worktrees/agentmail-reply-context` on branch `the-usual/agentmail-reply-context` (base `47b148712caedc7de8b6d73a968c6ca483c8d5b9`, the deployed production pin). Never touch upstream `main` or the live host.
- Commit style: capitalized imperative prose without a type prefix, e.g. `Add the AgentMail reply-context exception`. One focused commit per task.
- Logger house style: `log.<level>('AgentMail ...', { camelCaseFields })` from `src/log.ts`; pass caught errors as `err`.
- All SQL uses explicit column lists (no `SELECT *`), better-sqlite3 named parameters, and existing never-downgrade CASE guards must not be weakened.
- New env parsing follows the established kill-switch precedent (`DISCORD_CATCHUP_DISABLED`): exact `'1'` match after `trim()`, non-throwing, any other value means the feature stays enabled.
- Suppression-before-routing order in `routeMessage` (terminal check → suppression → greenlist gate → policy gate → claim) must not change.
- Do not remove or weaken any existing test. New tests extend the existing files and copy their harness patterns (`FakeSocket`, `fakeApi`, `BASE_AGENTMAIL_ENV`, `setupCollector`, `setImmediate` settling, `getDb().prepare` row assertions).
- Known pre-existing failures at base (from the run baseline ledger, do not "fix" them): `src/delivery.test.ts > deliverSessionMessages — concurrent invocations > stops the cancelled pending and pushed requests after the real runner acknowledgement` (deterministic), plus load-probabilistic flakes in `src/delivery.test.ts` ("yields to the event loop..."), `setup/register.test.ts` (Discord thread session test), and `src/router.test.ts` under full-suite load.
- No comments in code except load-bearing rationale; the repo's current convention keeps them short and purposeful.

---

### Task 1: Migration 019 — `route_reason` column and provider-thread index, plus `recordAgentMailMessageRoute` extension

**Files:**
- Create: `src/db/migrations/019-agentmail-route-reason.ts`
- Create: `src/db/migrations/019-agentmail-route-reason.test.ts`
- Modify: `src/db/migrations/index.ts` (import + array tail, around lines 19-44)
- Modify: `src/channels/agentmail-state.ts:161-175` (`recordAgentMailMessageRoute`)
- Test: `src/channels/agentmail-state.test.ts` (extend; also extend the `getDb` import from `../db/connection.js` if missing)

**Interfaces:**
- Consumes: `Migration` type from `./index.js` (`{ version: number; name: string; up: (db) => void }`); `AgentMailMessageRouteInput` from `agentmail-state.ts:13-23`.
- Produces: `migration019` (name `'019-agentmail-route-reason'`, version `19`) adding nullable `route_reason TEXT` to `agentmail_message_routes` and index `idx_agentmail_message_routes_provider_thread (inbox_id, agentmail_thread_id)`; `recordAgentMailMessageRoute(input: AgentMailMessageRouteInput & { routeReason?: string | null })` that assigns `route_reason = @routeReason` (plain assignment — a retry that routes under different circumstances overwrites the previous value, so the column always reflects the attempt that actually routed).

- [ ] **Step 1: Write the failing behavioral tests**

Create `src/db/migrations/019-agentmail-route-reason.test.ts`:

```ts
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../connection.js';
import { migration019 } from './019-agentmail-route-reason.js';
import { runMigrations } from './index.js';

function tableColumns(table: string): Set<string> {
  return new Set(
    (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
  );
}

function indexNames(table: string): Set<string> {
  return new Set(
    (
      getDb()
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`)
        .all(table) as Array<{ name: string }>
    ).map((row) => row.name),
  );
}

describe('migration 019: agentmail route reason and provider-thread index', () => {
  beforeEach(() => {
    const db = initTestDb();
    runMigrations(db);
  });

  afterEach(() => closeDb());

  it('adds a nullable route_reason column to agentmail_message_routes', () => {
    expect(tableColumns('agentmail_message_routes')).toContain('route_reason');
  });

  it('adds an index for provider-thread lookups on agentmail_message_routes', () => {
    expect(indexNames('agentmail_message_routes')).toContain('idx_agentmail_message_routes_provider_thread');
  });

  it('is idempotent when re-applied', () => {
    expect(() => migration019.up(getDb())).not.toThrow();
  });
});
```

Append to the `describe('AgentMail state helpers', ...)` block in `src/channels/agentmail-state.test.ts` (after the existing tests, before the closing `});`), extending the `../db/connection.js` import to include `getDb`:

```ts
  it('records the reply-context route reason and clears it when a later call omits it', () => {
    claimAgentMailMessage('yente@agentmail.to', 'm-reason', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-reason',
      eventId: null,
      agentmailThreadId: 'am-thread-r',
      nanoThreadId: 'agentmail:yente:am-thread-r',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'vendor@example.com',
      subject: 'Re: Reservation',
      receivedAt: '2026-06-12T00:00:00.000Z',
      routeReason: 'reply_context_exception',
    });
    const read = () =>
      getDb()
        .prepare(`SELECT route_reason FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-reason') as { route_reason: string | null };
    expect(read().route_reason).toBe('reply_context_exception');

    // A later routing attempt (e.g. a retry after a failed first pass) that does
    // not pass a routeReason must overwrite the stale value, so the column
    // always states why the successful attempt was allowed.
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-reason',
      eventId: null,
      agentmailThreadId: 'am-thread-r',
      nanoThreadId: 'agentmail:yente:am-thread-r',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'vendor@example.com',
      subject: 'Re: Reservation',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    expect(read().route_reason).toBeNull();
  });
```

- [ ] **Step 2: Run the tests and verify the intended failure**

Run: `pnpm exec vitest run src/db/migrations/019-agentmail-route-reason.test.ts src/channels/agentmail-state.test.ts`

Expected: FAIL — the migration test file fails to resolve `./019-agentmail-route-reason.js` (module does not exist yet), and once the module stub exists the column assertions fail because `route_reason` is not in the table; the state test fails with `no such column: route_reason`. These are the intended missing-behavior failures, not setup accidents.

- [ ] **Step 3: Add the minimal production implementation**

Create `src/db/migrations/019-agentmail-route-reason.ts`:

```ts
import type { Migration } from './index.js';

export const migration019: Migration = {
  version: 19,
  name: '019-agentmail-route-reason',
  up(db) {
    // PRAGMA-guarded additive ALTER, per migration 012/015 policy: 016 already
    // created this table on live databases, so the column must be added here.
    const columns = db.prepare('PRAGMA table_info(agentmail_message_routes)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'route_reason')) {
      db.exec('ALTER TABLE agentmail_message_routes ADD COLUMN route_reason TEXT');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_agentmail_message_routes_provider_thread
        ON agentmail_message_routes(inbox_id, agentmail_thread_id)
    `);
  },
};
```

Register it in `src/db/migrations/index.ts`: add `import { migration019 } from './019-agentmail-route-reason.js';` beside the other migration imports and append `migration019,` after `migration018,` in the `migrations` array.

Replace `recordAgentMailMessageRoute` in `src/channels/agentmail-state.ts:161-175`:

```ts
export function recordAgentMailMessageRoute(
  input: AgentMailMessageRouteInput & { routeReason?: string | null },
): void {
  getDb()
    .prepare(
      `UPDATE agentmail_message_routes
           SET event_id = @eventId,
               agentmail_thread_id = @agentmailThreadId,
               nano_thread_id = @nanoThreadId,
               messaging_group_id = @messagingGroupId,
               sender_email = @senderEmail,
               subject = @subject,
               received_at = @receivedAt,
               route_reason = @routeReason
         WHERE inbox_id = @inboxId AND message_id = @messageId`,
    )
    .run({ ...input, routeReason: input.routeReason ?? null });
}
```

(`?? null` keeps better-sqlite3 from ever binding `undefined`.)

- [ ] **Step 4: Run the focused test**

Run: `pnpm exec vitest run src/db/migrations/019-agentmail-route-reason.test.ts src/channels/agentmail-state.test.ts`

Expected: PASS

- [ ] **Step 5: Refactor while green**

No refactor needed: the migration follows the 012/015 guard pattern exactly and the state function change is a two-line extension of an existing UPDATE.

- [ ] **Step 6: Run impacted-test verification**

`recordAgentMailMessageRoute` has exactly one production caller (`src/channels/agentmail.ts` route path) and the adapter tests assert rows via named-column SELECTs; migration registration affects every test that calls `runMigrations`. The impacted set is all agentmail tests plus all migration tests.

Run: `pnpm exec vitest run src/channels/agentmail.test.ts src/channels/agentmail-state.test.ts src/channels/agentmail-config.test.ts src/db/migrations/`

Expected: PASS (no failures — these files were green at baseline)

- [ ] **Step 7: Commit the task**

```bash
git add src/db/migrations/019-agentmail-route-reason.ts src/db/migrations/019-agentmail-route-reason.test.ts src/db/migrations/index.ts src/channels/agentmail-state.ts src/channels/agentmail-state.test.ts
git commit -m "Add the agentmail route_reason column and provider-thread index"
```

---

### Task 2: State lookup `hasAgentMailOutboundInThread`

**Files:**
- Modify: `src/channels/agentmail-state.ts` (new exported function, placed after `isAgentMailMessageTerminal` around line 224)
- Test: `src/channels/agentmail-state.test.ts` (extend; import `hasAgentMailOutboundInThread`, `markAgentMailMessageBlocked`, `recordAgentMailMessageRoute` as needed)

**Interfaces:**
- Consumes: the `agentmail_message_routes` table shape from migration 016 (+ `route_reason` from 019); the existing `SUPPRESSED_INPUT` fixture in `agentmail-state.test.ts:19-31`.
- Produces: `hasAgentMailOutboundInThread(inboxId: string, agentmailThreadId: string): boolean` — true iff a row exists with the same `inbox_id`, same `agentmail_thread_id`, `status = 'suppressed'`, and `last_error` in `('label:nanoclaw:outbound', 'label:sent')`.

- [ ] **Step 1: Write the failing behavioral tests**

Append to `describe('AgentMail state helpers', ...)` in `src/channels/agentmail-state.test.ts`:

```ts
  it('detects prior outbound mail in a provider thread for the reply-context exception', () => {
    markAgentMailMessageSuppressed(SUPPRESSED_INPUT);
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(true);
  });

  it('accepts the provider-applied sent label as outbound provenance', () => {
    markAgentMailMessageSuppressed({ ...SUPPRESSED_INPUT, messageId: 'm-sent-label', reason: 'label:sent' });
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(true);
  });

  it('rejects forged header-derived outbound markers as reply-context provenance', () => {
    markAgentMailMessageSuppressed({
      ...SUPPRESSED_INPUT,
      messageId: 'm-forged',
      senderEmail: 'spammer@example.com',
      reason: 'header:x-nanoclaw-outbound',
    });
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(false);
  });

  it('rejects auto-submitted, blocked, and routed rows as outbound provenance', () => {
    markAgentMailMessageSuppressed({
      ...SUPPRESSED_INPUT,
      messageId: 'm-auto',
      senderEmail: 'noreply@example.com',
      reason: 'header:auto-submitted',
    });
    markAgentMailMessageBlocked({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-blocked',
      eventId: null,
      agentmailThreadId: 'am-thread-s',
      nanoThreadId: 'agentmail:yente:am-thread-s',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'spammer@example.com',
      subject: 'Cold pitch',
      receivedAt: '2026-06-12T00:00:00.000Z',
      blockedAt: '2026-06-12T00:00:00.000Z',
      reason: 'sender_not_greenlisted:spammer@example.com',
    });
    claimAgentMailMessage('yente@agentmail.to', 'm-routed', '2026-06-12T00:00:00.000Z', '2026-06-12T00:05:00.000Z');
    recordAgentMailMessageRoute({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-routed',
      eventId: null,
      agentmailThreadId: 'am-thread-s',
      nanoThreadId: 'agentmail:yente:am-thread-s',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'person@example.com',
      subject: 'Re: Reservation',
      receivedAt: '2026-06-12T00:00:00.000Z',
    });
    markAgentMailMessageRouted('yente@agentmail.to', 'm-routed', '2026-06-12T00:01:00.000Z');
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-s')).toBe(false);
  });

  it('scopes outbound provenance to the same inbox and provider thread', () => {
    markAgentMailMessageSuppressed(SUPPRESSED_INPUT);
    expect(hasAgentMailOutboundInThread('yente-qa@agentmail.to', 'am-thread-s')).toBe(false);
    expect(hasAgentMailOutboundInThread('yente@agentmail.to', 'am-thread-other')).toBe(false);
  });
```

- [ ] **Step 2: Run the test and verify the intended failure**

Run: `pnpm exec vitest run src/channels/agentmail-state.test.ts`

Expected: FAIL — `hasAgentMailOutboundInThread` is not exported from `./agentmail-state.js`, so the new tests fail at module load. That is the intended missing-behavior failure.

- [ ] **Step 3: Add the minimal production implementation**

Add to `src/channels/agentmail-state.ts` after `isAgentMailMessageTerminal`:

```ts
// Reply-context provenance must only trust provider-attested labels on mail
// sent from our own inboxes. Header-derived suppression reasons
// (header:x-nanoclaw-outbound, header:auto-submitted) can appear on forged
// external mail and must never qualify a thread.
export function hasAgentMailOutboundInThread(inboxId: string, agentmailThreadId: string): boolean {
  return (
    getDb()
      .prepare(
        `SELECT 1 FROM agentmail_message_routes
          WHERE inbox_id = ? AND agentmail_thread_id = ? AND status = 'suppressed'
            AND last_error IN ('label:nanoclaw:outbound', 'label:sent')
          LIMIT 1`,
      )
      .get(inboxId, agentmailThreadId) != null
  );
}
```

- [ ] **Step 4: Run the focused test**

Run: `pnpm exec vitest run src/channels/agentmail-state.test.ts`

Expected: PASS

- [ ] **Step 5: Refactor while green**

No refactor needed: one SELECT with a three-column filter, served by the `idx_agentmail_message_routes_provider_thread` index from Task 1.

- [ ] **Step 6: Run impacted-test verification**

The function is new and has no callers yet; the impacted set is the state test file plus the migration test (schema dependency).

Run: `pnpm exec vitest run src/channels/agentmail-state.test.ts src/db/migrations/019-agentmail-route-reason.test.ts`

Expected: PASS

- [ ] **Step 7: Commit the task**

```bash
git add src/channels/agentmail-state.ts src/channels/agentmail-state.test.ts
git commit -m "Detect prior outbound agentmail per provider thread"
```

---

### Task 3: Kill-switch env parsing `AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED`

**Files:**
- Modify: `src/channels/agentmail-config.ts` (new constant + parser, placed after `agentMailTrustedAuthServersFromEnv` ending at line 254)
- Test: `src/channels/agentmail-config.test.ts` (extend; import the new parser)

**Interfaces:**
- Consumes: `NodeJS.ProcessEnv` parser conventions in `agentmail-config.ts`.
- Produces: `AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV = 'AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED'` and `agentMailReplyContextExceptionDisabledFromEnv(env: NodeJS.ProcessEnv): boolean`.

- [ ] **Step 1: Write the failing behavioral test**

Append inside the existing top-level `describe` in `src/channels/agentmail-config.test.ts`:

```ts
  it('enables the reply-context exception unless the kill switch is exactly 1', () => {
    expect(agentMailReplyContextExceptionDisabledFromEnv({})).toBe(false);
    expect(
      agentMailReplyContextExceptionDisabledFromEnv({
        [AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV]: '1',
      }),
    ).toBe(true);
    expect(
      agentMailReplyContextExceptionDisabledFromEnv({
        [AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV]: ' 1 ',
      }),
    ).toBe(true);
    expect(
      agentMailReplyContextExceptionDisabledFromEnv({
        [AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV]: 'true',
      }),
    ).toBe(false);
    expect(
      agentMailReplyContextExceptionDisabledFromEnv({
        [AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV]: '0',
      }),
    ).toBe(false);
  });
```

- [ ] **Step 2: Run the test and verify the intended failure**

Run: `pnpm exec vitest run src/channels/agentmail-config.test.ts`

Expected: FAIL — the constant and parser are not exported from `./agentmail-config.js` (module-load failure). Intended missing-behavior failure.

- [ ] **Step 3: Add the minimal production implementation**

Add to `src/channels/agentmail-config.ts` after `agentMailTrustedAuthServersFromEnv` (after line 254):

```ts
export const AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV = 'AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED';

// Kill switch, DISCORD_CATCHUP_DISABLED style: exact '1' after trimming; any
// other value (including garbage) leaves the reply-context exception enabled.
export function agentMailReplyContextExceptionDisabledFromEnv(env: NodeJS.ProcessEnv): boolean {
  return env[AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED_ENV]?.trim() === '1';
}
```

- [ ] **Step 4: Run the focused test**

Run: `pnpm exec vitest run src/channels/agentmail-config.test.ts`

Expected: PASS

- [ ] **Step 5: Refactor while green**

No refactor needed; the parser is three lines following the established precedent.

- [ ] **Step 6: Run impacted-test verification**

The parser has no callers yet; the impacted set is the config test file only.

Run: `pnpm exec vitest run src/channels/agentmail-config.test.ts`

Expected: PASS

- [ ] **Step 7: Commit the task**

```bash
git add src/channels/agentmail-config.ts src/channels/agentmail-config.test.ts
git commit -m "Parse the agentmail reply-context exception kill switch"
```

---

### Task 4: The reply-context exception at the sender-greenlist gate in `routeMessage`

**Files:**
- Modify: `src/channels/agentmail-api.ts:44-54` (add `getThread` to the `AgentMailApi` interface) and the SDK implementation object in the same file (add a `getThread` method wrapping `client.inboxes.threads.get`)
- Modify: `src/channels/agentmail.ts:148-231` (gate restructure), `src/channels/agentmail.ts:70-71` (adapter config), `src/channels/agentmail.ts:255-302` (pass `routeReason` to `recordAgentMailMessageRoute`; emit the post-routing exception log)
- Test: `src/channels/agentmail.test.ts` (new `describe` block; extend imports with `markAgentMailMessageSuppressed` from `./agentmail-state.js`; add a `getThread` stub to `fakeApi`)
- Test: `src/channels/agentmail-api.test.ts` (extend the hoisted SDK-client mock with a threads endpoint; one new API-boundary test for `getThread`)

**Interfaces:**
- Consumes: `hasAgentMailOutboundInThread` (Task 2), `agentMailReplyContextExceptionDisabledFromEnv` (Task 3), `recordAgentMailMessageRoute`'s new `routeReason` (Task 1), `senderEmailForAgentMailMessage` from `agentmail-config.ts`.
- Produces: `AgentMailApi.getThread(inboxId: string, threadId: string): Promise<{ messages: AgentMailMessageLike[] }>` (SDK call `client.inboxes.threads.get(inboxId, threadId)`, messages mapped through the module's existing message normalization — check how `listMessages`/`getMessage` normalize and copy that pattern; on provider error the call throws). Adapter behavior — a message the greenlist or auth-policy gate would block is routed instead, with `route_reason = 'reply_context_exception'`, when the reply-context check passes: first the local check (`hasAgentMailOutboundInThread(message.inboxId, message.threadId)`), and if no local row exists, a provider fallback that fetches the thread and accepts it when the thread contains a message from our own inbox address carrying the `sent` or `nanoclaw:outbound` label (both provider/API-applied; an unlabelled self-addressed message — e.g. a spoofed From — never qualifies). On provider-fetch error the fallback logs a warning and blocks as configured (fail safe). One new INFO log line, emitted after successful routing (not at the decision point): `'AgentMail routed message via reply-context exception'`.

- [ ] **Step 1: Write the failing behavioral tests**

Extend the import in `src/channels/agentmail.test.ts` with `markAgentMailMessageSuppressed` from `./agentmail-state.js`, and add `getThread: vi.fn(),` to the `fakeApi` factory object (beside `downloadAttachment` — the new `AgentMailApi.getThread` method; its bare default returns `undefined`, which the adapter's fallback catches and treats as a failed fetch). Add a new `describe('reply-context exception', ...)` block inside the existing top-level suite, after the greenlist tests:

```ts
  describe('reply-context exception', () => {
    const OUTBOUND_SEED = {
      inboxId: 'yente@agentmail.to',
      messageId: 'm-outbound',
      eventId: null,
      agentmailThreadId: 'thread-vendor',
      nanoThreadId: 'agentmail:yente:thread-vendor',
      messagingGroupId: 'mg-agentmail-yente',
      senderEmail: 'yente@agentmail.to',
      subject: 'Reservation inquiry',
      receivedAt: '2026-06-12T00:00:00.000Z',
      suppressedAt: '2026-06-12T00:00:00.000Z',
      reason: 'label:nanoclaw:outbound',
    };

    function vendorReply(threadId = 'thread-vendor', messageId = 'm-vendor-reply') {
      return {
        type: 'event',
        eventType: 'message.received',
        eventId: `event-${messageId}`,
        message: {
          inboxId: 'yente@agentmail.to',
          messageId,
          threadId,
          from_: 'reservations@toyoeatery.com',
          subject: 'Re: Reservation inquiry',
          text: 'We have a table at 7pm.',
        },
      };
    }

    it('routes a non-greenlisted reply in a thread where Yente sent outbound mail', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;
      const infoSpy = vi.spyOn(log, 'info');

      await adapter.setup(setupCollector(inbound));
      markAgentMailMessageSuppressed(OUTBOUND_SEED);
      socket.emit('message', vendorReply());
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(1);
      expect(inbound[0][0]).toBe('yente@agentmail.to');
      const row = getDb()
        .prepare(`SELECT status, route_reason FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-vendor-reply') as { status: string; route_reason: string | null };
      expect(row).toEqual({ status: 'routed', route_reason: 'reply_context_exception' });
      expect(fake.updateLabels).toHaveBeenCalledWith('yente@agentmail.to', 'm-vendor-reply', {
        add: ['nanoclaw:routed'],
        remove: ['unread'],
      });
      expect(
        infoSpy.mock.calls.filter(([message]) => message === 'AgentMail routed message via reply-context exception'),
      ).toHaveLength(1);
    });

    it('still blocks reply-context senders when the exception is disabled', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: {
          ...BASE_AGENTMAIL_ENV,
          AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV,
          AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED: '1',
        },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      await adapter.setup(setupCollector(inbound));
      markAgentMailMessageSuppressed(OUTBOUND_SEED);
      socket.emit('message', vendorReply());
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(0);
      const row = getDb()
        .prepare(`SELECT status, route_reason, last_error FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-vendor-reply') as
        | { status: string; route_reason: string | null; last_error: string }
        | undefined;
      expect(row).toEqual({
        status: 'blocked',
        route_reason: null,
        last_error: 'sender_not_greenlisted:reservations@toyoeatery.com',
      });
    });

    it('blocks non-greenlisted senders in threads without prior outbound mail', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      await adapter.setup(setupCollector(inbound));
      markAgentMailMessageSuppressed(OUTBOUND_SEED);
      socket.emit('message', vendorReply('thread-cold', 'm-cold'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(0);
      const row = getDb()
        .prepare(`SELECT status FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-cold') as { status: string } | undefined;
      expect(row?.status).toBe('blocked');
    });

    it('routes a greenlisted sender failing its auth policy in an outbound thread', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      await adapter.setup(setupCollector(inbound));
      markAgentMailMessageSuppressed({ ...OUTBOUND_SEED, agentmailThreadId: 'thread-dan', nanoThreadId: 'agentmail:yente:thread-dan' });
      socket.emit('message', {
        type: 'event',
        eventType: 'message.received',
        eventId: 'event-dan-reply',
        message: {
          inboxId: 'yente@agentmail.to',
          messageId: 'm-dan-reply',
          threadId: 'thread-dan',
          from_: 'dan@danshapiro.com',
          subject: 'Re: Reservation inquiry',
          text: 'Great, book it.',
        },
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(1);
      const row = getDb()
        .prepare(`SELECT status, route_reason FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-dan-reply') as { status: string; route_reason: string | null };
      expect(row).toEqual({ status: 'routed', route_reason: 'reply_context_exception' });
    });

    it('still suppresses auto-submitted replies in outbound threads before the exception', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      await adapter.setup(setupCollector(inbound));
      markAgentMailMessageSuppressed(OUTBOUND_SEED);
      socket.emit('message', {
        type: 'event',
        eventType: 'message.received',
        eventId: 'event-auto-reply',
        message: {
          inboxId: 'yente@agentmail.to',
          messageId: 'm-auto-reply',
          threadId: 'thread-vendor',
          from_: 'reservations@toyoeatery.com',
          subject: 'Out of office',
          text: 'We are closed.',
          headers: { 'Auto-Submitted': 'auto-generated' },
        },
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(0);
      const row = getDb()
        .prepare(`SELECT status, last_error FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-auto-reply') as { status: string; last_error: string } | undefined;
      expect(row?.status).toBe('suppressed');
      expect(row?.last_error).toBe('header:auto-submitted');
    });

    it('does not treat forged header-only outbound markers as reply-context provenance', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      await adapter.setup(setupCollector(inbound));
      markAgentMailMessageSuppressed({
        ...OUTBOUND_SEED,
        agentmailThreadId: 'thread-forged',
        nanoThreadId: 'agentmail:yente:thread-forged',
        senderEmail: 'spammer@example.com',
        reason: 'header:x-nanoclaw-outbound',
      });
      socket.emit('message', vendorReply('thread-forged', 'm-forged-reply'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(0);
      const row = getDb()
        .prepare(`SELECT status FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-forged-reply') as { status: string } | undefined;
      expect(row?.status).toBe('blocked');
    });

    it('routes a reply that catch-up processes after the outbound in the same page', async () => {      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      vi.mocked(fake.listMessages).mockImplementation(async (inboxId: string) => ({
        messages:
          inboxId === 'yente@agentmail.to'
            ? ([
                {
                  inboxId,
                  messageId: 'm-vendor-reply',
                  threadId: 'thread-catchup',
                  from_: 'reservations@toyoeatery.com',
                  subject: 'Re: Reservation inquiry',
                  text: 'We have a table at 7pm.',
                },
                {
                  inboxId,
                  messageId: 'm-outbound-catchup',
                  threadId: 'thread-catchup',
                  from_: 'yente@agentmail.to',
                  subject: 'Reservation inquiry',
                  text: 'Do you have a table?',
                  labels: ['sent', 'nanoclaw:outbound'],
                },
              ] as never)
            : [],
      }));
      vi.mocked(fake.getMessage).mockImplementation(async (inboxId: string, messageId: string) => {
        if (messageId === 'm-outbound-catchup') {
          return {
            inboxId,
            messageId,
            threadId: 'thread-catchup',
            from_: 'yente@agentmail.to',
            subject: 'Reservation inquiry',
            text: 'Do you have a table?',
            labels: ['sent', 'nanoclaw:outbound'],
          } as never;
        }
        return {
          inboxId,
          messageId,
          threadId: 'thread-catchup',
          from_: 'reservations@toyoeatery.com',
          subject: 'Re: Reservation inquiry',
          text: 'We have a table at 7pm.',
        } as never;
      });

      await adapter.setup(setupCollector(inbound));
      socket.emit('message', {
        type: 'subscribed',
        inboxIds: ['yente@agentmail.to', 'yente-qa@agentmail.to', 'yente-aidy@agentmail.to'],
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(1);
      const outboundRow = getDb()
        .prepare(`SELECT status FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-outbound-catchup') as { status: string } | undefined;
      expect(outboundRow?.status).toBe('suppressed');
      const replyRow = getDb()
        .prepare(`SELECT status, route_reason FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-vendor-reply') as { status: string; route_reason: string | null };
      expect(replyRow).toEqual({ status: 'routed', route_reason: 'reply_context_exception' });
    });

    it('falls back to the provider thread when no local outbound row exists yet', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;
      const infoSpy = vi.spyOn(log, 'info');

      await adapter.setup(setupCollector(inbound));
      vi.mocked(fake.getThread).mockImplementation(async () => ({
        messages: [
          {
            inboxId: 'yente@agentmail.to',
            messageId: 'm-helper-outbound',
            threadId: 'thread-race',
            from_: 'yente@agentmail.to',
            subject: 'Reservation inquiry',
            text: 'Do you have a table?',
            labels: ['sent', 'nanoclaw:outbound'],
          },
        ] as never,
      }));
      socket.emit('message', vendorReply('thread-race', 'm-race-reply'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(fake.getThread).toHaveBeenCalledWith('yente@agentmail.to', 'thread-race');
      expect(inbound).toHaveLength(1);
      const row = getDb()
        .prepare(`SELECT status, route_reason FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-race-reply') as { status: string; route_reason: string | null };
      expect(row).toEqual({ status: 'routed', route_reason: 'reply_context_exception' });
      expect(
        infoSpy.mock.calls.filter(([message]) => message === 'AgentMail routed message via reply-context exception'),
      ).toHaveLength(1);
    });

    it('blocks the provider fallback when the thread has no labeled outbound message', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      await adapter.setup(setupCollector(inbound));
      vi.mocked(fake.getThread).mockImplementation(async () => ({
        messages: [
          {
            inboxId: 'yente@agentmail.to',
            messageId: 'm-stranger',
            threadId: 'thread-stranger',
            from_: 'stranger@example.com',
            subject: 'Cold pitch',
            text: 'Buy now',
            labels: ['received'],
          },
        ] as never,
      }));
      socket.emit('message', vendorReply('thread-stranger', 'm-stranger-reply'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(0);
      const row = getDb()
        .prepare(`SELECT status, last_error FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-stranger-reply') as { status: string; last_error: string } | undefined;
      expect(row?.status).toBe('blocked');
    });

    it('blocks, with a warning, when the provider fallback fetch fails', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;
      const warnSpy = vi.spyOn(log, 'warn');

      await adapter.setup(setupCollector(inbound));
      vi.mocked(fake.getThread).mockImplementation(async () => {
        throw new Error('provider unavailable');
      });
      socket.emit('message', vendorReply('thread-down', 'm-down-reply'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(0);
      const row = getDb()
        .prepare(`SELECT status FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-down-reply') as { status: string } | undefined;
      expect(row?.status).toBe('blocked');
      expect(
        warnSpy.mock.calls.filter(([message]) => message === 'AgentMail reply-context provider fallback failed'),
      ).toHaveLength(1);
    });

    it('never treats an unlabelled self-addressed thread message as outbound provenance', async () => {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;

      await adapter.setup(setupCollector(inbound));
      vi.mocked(fake.getThread).mockImplementation(async () => ({
        messages: [
          {
            inboxId: 'yente@agentmail.to',
            messageId: 'm-forged-self',
            threadId: 'thread-forged-fallback',
            from_: 'yente@agentmail.to',
            subject: 'Re: Reservation inquiry',
            text: 'Let me in.',
            labels: ['received'],
          },
        ] as never,
      }));
      socket.emit('message', vendorReply('thread-forged-fallback', 'm-forged-fallback-reply'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(0);
      const row = getDb()
        .prepare(`SELECT status FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-forged-fallback-reply') as { status: string } | undefined;
      expect(row?.status).toBe('blocked');
    });
  });
```

Also extend `src/channels/agentmail-api.test.ts` so the new boundary is exercised at the API level, not only through the adapter fake. Replace the existing hoisted state and mocked client (lines 6-15 of that file) with:

```ts
const agentMailTestState = vi.hoisted(() => ({ getAttachment: vi.fn(), getThread: vi.fn() }));
vi.mock('agentmail', async (importOriginal) => {
  const actual = await importOriginal<typeof import('agentmail')>();
  return {
    ...actual,
    AgentMailClient: class {
      inboxes = {
        messages: { getAttachment: agentMailTestState.getAttachment },
        threads: { get: agentMailTestState.getThread },
      };
    },
  };
});
```

And append one test to the API test suite:

```ts
  it('normalizes provider thread messages for the reply-context fallback', async () => {
    agentMailTestState.getThread.mockResolvedValueOnce({
      thread_id: 'thread-1',
      messages: [
        {
          inbox_id: 'yente@agentmail.to',
          message_id: 'm-out-1',
          thread_id: 'thread-1',
          from_: 'yente@agentmail.to',
          labels: ['sent', 'nanoclaw:outbound'],
        },
      ],
    });
    const api = createAgentMailApi({ mode: 'api-key', apiKey: 'test-key' });
    const thread = await api.getThread('yente@agentmail.to', 'thread-1');
    expect(agentMailTestState.getThread).toHaveBeenCalledWith('yente@agentmail.to', 'thread-1');
    expect(thread.messages).toHaveLength(1);
    expect(thread.messages[0]).toMatchObject({
      inboxId: 'yente@agentmail.to',
      messageId: 'm-out-1',
      threadId: 'thread-1',
      labels: ['sent', 'nanoclaw:outbound'],
    });
  });
```

(The mocked-client shape must match whatever the file's existing `createAgentMailApi` construction uses; if existing tests construct the api with a `fetchImpl` override for the attachment path, copy that construction style here. The assertion that matters: the raw snake_case provider thread becomes `AgentMailMessageLike`-shaped messages, because the gate reads `from_`/`labels` through that normalization.)

- [ ] **Step 2: Run the test and verify the intended failure**

Run: `pnpm exec vitest run src/channels/agentmail.test.ts src/channels/agentmail-api.test.ts`

Expected: FAIL — the intended-red tests fail because the reply is blocked today: test 1 (`routes a non-greenlisted reply...`), test 4 (`routes a greenlisted sender failing its auth policy...`), test 7 (`routes a reply that catch-up processes...`), `falls back to the provider thread when no local outbound row exists yet` (blocked, and `getThread` is never called), and `blocks, with a warning, when the provider fallback fetch fails` (fails at the missing `'AgentMail reply-context provider fallback failed'` warning). In `agentmail-api.test.ts`, the new `getThread` test fails because `createAgentMailApi` does not yet expose the method (type/property failure). The remaining tests PASS before implementation and are guard-rails proving existing behavior that must stay green — never "fix" one to make it fail: test 2 (kill switch), test 3 (cold thread), test 5 (auto-submitted suppression), test 6 (forged header-only marker), `blocks the provider fallback when the thread has no labeled outbound message`, and `never treats an unlabelled self-addressed thread message as outbound provenance`.

- [ ] **Step 3: Add the minimal production implementation**

In `src/channels/agentmail-api.ts`, extend the `AgentMailApi` interface (after `getMessage` around line 42) with:

```ts
  getThread(inboxId: string, threadId: string): Promise<{ messages: AgentMailMessageLike[] }>;
```

and add the SDK implementation to the object returned by `createAgentMailApi` (copy the normalization pattern the file already uses for `listMessages`/`getMessage` when mapping provider messages; the raw SDK `Thread` carries `messages` alongside `senders`/`labels`):

```ts
    async getThread(inboxId, threadId) {
      const response = await client.inboxes.threads.get(inboxId, threadId);
      return { messages: (response.messages ?? []).map((message) => normalizeMessage(message)) };
    },
```

(If `normalizeMessage`'s exact name or export shape differs, use whatever `listMessages` already uses for the same purpose — the requirement is that the returned messages are `AgentMailMessageLike`-normalized, snake/camel tolerant.)

In `src/channels/agentmail.ts`, first extend the imports from `./agentmail-config.js` with `agentMailReplyContextExceptionDisabledFromEnv` and from `./agentmail-state.js` with `hasAgentMailOutboundInThread`. Then in `createAgentMailAdapter`, after line 71 (`const trustedAuthServers = ...`), add:

```ts
  const replyContextExceptionDisabled = agentMailReplyContextExceptionDisabledFromEnv(env);
```

Add a module-level helper below `createAgentMailAdapter` (or above `routeMessage` inside it, matching how the file organizes its helpers — `shouldSuppressAgentMailMessage` at line 410 is a plain function inside the adapter closure):

```ts
  function threadHasProviderOutbound(thread: { messages: AgentMailMessageLike[] }, inboxId: string): boolean {
    const wanted = inboxId.toLowerCase();
    return thread.messages.some((message) => {
      const from = senderEmailForAgentMailMessage(message);
      const labels = new Set((message.labels ?? []).map((label) => label.toLowerCase()));
      return from === wanted && (labels.has('sent') || labels.has('nanoclaw:outbound'));
    });
  }
```

Replace the gate at lines 148-231 (everything from `const senderEmail = senderEmailForAgentMailMessage(message);` through the end of the auth-policy block) with:

```ts
    const senderEmail = senderEmailForAgentMailMessage(message);
    const senderAuthPolicy = senderAuthPolicies.get(senderEmail);
    let routeReason: string | null = null;

    const viaReplyContextException = async (): Promise<boolean> => {
      if (replyContextExceptionDisabled || !message.threadId) return false;
      if (hasAgentMailOutboundInThread(message.inboxId, message.threadId)) return true;
      try {
        const thread = await api.getThread(message.inboxId, message.threadId);
        return threadHasProviderOutbound(thread, message.inboxId);
      } catch (err) {
        log.warn('AgentMail reply-context provider fallback failed', {
          inboxId: message.inboxId,
          messageId: message.messageId,
          threadId: message.threadId,
          senderEmail,
          source,
          err,
        });
        return false;
      }
    };

    if (!senderAuthPolicy) {
      if (await viaReplyContextException()) {
        routeReason = 'reply_context_exception';
      } else {
        const blockedAt = now();
        const nanoThreadId = nanoThreadIdForAgentMailMessage(route, message);
        const reason = `sender_not_greenlisted:${senderEmail}`;
        markAgentMailMessageBlocked({
          inboxId: message.inboxId,
          messageId: message.messageId,
          eventId: message.eventId ?? null,
          agentmailThreadId: message.threadId ?? null,
          nanoThreadId,
          messagingGroupId: route.messagingGroupId,
          senderEmail,
          subject: message.subject ?? '',
          receivedAt: message.timestamp ?? message.receivedAt ?? message.createdAt ?? blockedAt,
          blockedAt,
          reason,
        });
        log.warn('AgentMail message blocked by sender greenlist', {
          inboxId: message.inboxId,
          messageId: message.messageId,
          senderEmail,
          source,
        });
        try {
          await api.updateLabels(message.inboxId, message.messageId, {
            add: ['nanoclaw:blocked-sender'],
            remove: ['unread'],
          });
        } catch (err) {
          log.warn('AgentMail label update failed after sender-greenlist block', {
            inboxId: message.inboxId,
            messageId: message.messageId,
            err,
          });
        }
        return;
      }
    } else {
      const authEvaluation = evaluateAgentMailSenderAuthPolicy(
        message,
        senderEmail,
        senderAuthPolicy,
        trustedAuthServers,
      );
      if (!authEvaluation.allowed) {
        if (await viaReplyContextException()) {
          routeReason = 'reply_context_exception';
        } else {
          const blockedAt = now();
          const nanoThreadId = nanoThreadIdForAgentMailMessage(route, message);
          markAgentMailMessageBlocked({
            inboxId: message.inboxId,
            messageId: message.messageId,
            eventId: message.eventId ?? null,
            agentmailThreadId: message.threadId ?? null,
            nanoThreadId,
            messagingGroupId: route.messagingGroupId,
            senderEmail,
            subject: message.subject ?? '',
            receivedAt: message.timestamp ?? message.receivedAt ?? message.createdAt ?? blockedAt,
            blockedAt,
            reason: authEvaluation.reason,
          });
          log.warn('AgentMail message blocked by sender authentication policy', {
            inboxId: message.inboxId,
            messageId: message.messageId,
            senderEmail,
            source,
            authservId: authEvaluation.authservId,
            detail: authEvaluation.detail,
          });
          try {
            await api.updateLabels(message.inboxId, message.messageId, {
              add: ['nanoclaw:blocked-auth'],
              remove: ['unread'],
            });
          } catch (err) {
            log.warn('AgentMail label update failed after sender-auth block', {
              inboxId: message.inboxId,
              messageId: message.messageId,
              err,
            });
          }
          return;
        }
      }
    }
```

The block bodies are byte-identical to the current code; only the surrounding control flow changes, and no log fires at the decision point. Then in the routing section (around line 255), pass the reason into the existing call:

```ts
      recordAgentMailMessageRoute({
        inboxId: routedMessage.inboxId,
        messageId: routedMessage.messageId,
        eventId: routedMessage.eventId ?? null,
        agentmailThreadId: routedMessage.threadId ?? null,
        nanoThreadId,
        messagingGroupId: route.messagingGroupId,
        senderEmail: senderEmailForAgentMailMessage(routedMessage),
        subject: routedMessage.subject ?? '',
        receivedAt: routedMessage.timestamp ?? routedMessage.receivedAt ?? routedMessage.createdAt ?? claimedAt,
        routeReason,
      });
```

And immediately after the existing `markAgentMailMessageRouted(message.inboxId, message.messageId, now());` call (inside the same try, after routing succeeded — never at the decision point), add:

```ts
      if (routeReason) {
        log.info('AgentMail routed message via reply-context exception', {
          inboxId: message.inboxId,
          messageId: message.messageId,
          threadId: message.threadId,
          senderEmail,
          source,
          routeReason,
        });
      }
```

- [ ] **Step 4: Run the focused test**

Run: `pnpm exec vitest run src/channels/agentmail.test.ts src/channels/agentmail-api.test.ts`

Expected: PASS (all 24 pre-existing plus the 11 new adapter tests, and the new `getThread` API test)

- [ ] **Step 5: Refactor while green**

No refactor: the two block branches stay verbatim; the new helper is five lines. If the double `if (!senderAuthPolicy)` / `else` nesting reads poorly, leave it — matching the existing code's shape is worth more here than deduplication.

- [ ] **Step 6: Run impacted-test verification**

The gate change affects every `routeMessage` path and adds an `AgentMailApi` method: all agentmail adapter tests, the API tests (interface consumers), the state tests (shared table), and the config tests (new parser consumed here). Run them together.

Run: `pnpm exec vitest run src/channels/agentmail.test.ts src/channels/agentmail-api.test.ts src/channels/agentmail-state.test.ts src/channels/agentmail-config.test.ts`

Expected: PASS

- [ ] **Step 7: Commit the task**

```bash
git add src/channels/agentmail.ts src/channels/agentmail-api.ts src/channels/agentmail.test.ts src/channels/agentmail-api.test.ts
git commit -m "Route agentmail replies from Yente-initiated threads past the sender gate"
```

---

### Task 5: `deliver()` records its outbound send synchronously

**Files:**
- Modify: `src/channels/agentmail-api.ts:44-54` (interface return type) and `src/channels/agentmail-api.ts:157-166` (cast)
- Modify: `src/channels/agentmail.ts:520-567` (`deliver`)
- Test: `src/channels/agentmail.test.ts` (extend the `reply-context exception` describe block)

**Interfaces:**
- Consumes: `markAgentMailMessageSuppressed` (already imported in `agentmail.ts`), `findLatestAgentMailReplyContext`'s row shape `{ inbox_id, message_id, agentmail_thread_id, nano_thread_id }`.
- Produces: `replyToMessage` returns `Promise<{ messageId?: string; message_id?: string; threadId?: string; thread_id?: string }>`; `deliver()` persists a suppressed row for its own sent message (reason `'label:nanoclaw:outbound'`, `senderEmail` = the route inbox address, `agentmailThreadId` = response thread id falling back to the stored reply context's `agentmail_thread_id`) before returning, with the write wrapped in try/catch so a state failure never fails the send.

- [ ] **Step 1: Write the failing behavioral tests**

Append inside `describe('reply-context exception', ...)` in `src/channels/agentmail.test.ts`. One shared helper seeds a routed Dan inbound in `thread-1` (Dan is greenlisted and his header passes the policy, so his message becomes the routed reply context `deliver()` needs) and returns the adapter, socket, and inbound collector:

```ts
    async function seedRoutedThreadAndAdapter() {
      const socket = new FakeSocket();
      fake = fakeApi(socket);
      const inbound: Parameters<ChannelSetup['onInbound']>[] = [];
      const adapter = createAgentMailAdapter({
        api: fake,
        env: { ...BASE_AGENTMAIL_ENV, AGENTMAIL_SENDER_GREENLIST: DAN_AUTH_POLICY_ENV },
        now: () => '2026-06-12T00:00:00.000Z',
      })!;
      await adapter.setup(setupCollector(inbound));
      // Keep the provider fallback out of these deliver-time tests: an empty
      // thread means only the local deliver-time row can qualify the reply.
      vi.mocked(fake.getThread).mockImplementation(async () => ({ messages: [] }));
      socket.emit('message', {
        type: 'event',
        eventType: 'message.received',
        eventId: 'evt-deliver-seed',
        message: {
          inboxId: 'yente@agentmail.to',
          messageId: 'm-inbound-seed',
          threadId: 'thread-1',
          from_: 'Dan Shapiro <dan@danshapiro.com>',
          subject: 'Hello',
          text: 'hi',
          headers: {
            'Authentication-Results':
              'amazonses.com; spf=none smtp.mailfrom=danshapiro.com; dkim=pass header.i=@danshapiro.com; dmarc=none header.from=danshapiro.com',
          },
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(inbound).toHaveLength(1);
      return { adapter, socket, inbound };
    }

    it('records the outbound send as a suppressed route row at deliver time', async () => {
      const { adapter } = await seedRoutedThreadAndAdapter();

      await adapter.deliver('yente@agentmail.to', 'agentmail:yente:thread-1', {
        kind: 'chat',
        content: { text: 'hello back' },
      } as never);

      const row = getDb()
        .prepare(
          `SELECT status, agentmail_thread_id, sender_email, last_error FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`,
        )
        .get('yente@agentmail.to', 'reply-1') as
        | { status: string; agentmail_thread_id: string | null; sender_email: string | null; last_error: string }
        | undefined;
      expect(row).toEqual({
        status: 'suppressed',
        agentmail_thread_id: 'thread-1',
        sender_email: 'yente@agentmail.to',
        last_error: 'label:nanoclaw:outbound',
      });
    });

    it('routes a fast non-greenlisted reply that arrives before any catch-up pass', async () => {
      const { adapter, socket, inbound } = await seedRoutedThreadAndAdapter();

      await adapter.deliver('yente@agentmail.to', 'agentmail:yente:thread-1', {
        kind: 'chat',
        content: { text: 'hello back' },
      } as never);
      socket.emit('message', {
        type: 'event',
        eventType: 'message.received',
        eventId: 'evt-fast-reply',
        message: {
          inboxId: 'yente@agentmail.to',
          messageId: 'm-fast-reply',
          threadId: 'thread-1',
          from_: 'reservations@toyoeatery.com',
          subject: 'Re: Reservation inquiry',
          text: 'Confirmed.',
        },
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(inbound).toHaveLength(2);
      const row = getDb()
        .prepare(`SELECT status, route_reason FROM agentmail_message_routes WHERE inbox_id = ? AND message_id = ?`)
        .get('yente@agentmail.to', 'm-fast-reply') as { status: string; route_reason: string | null };
      expect(row).toEqual({ status: 'routed', route_reason: 'reply_context_exception' });
    });

    it('still sends successfully when the outbound route-state write fails', async () => {
      const { adapter } = await seedRoutedThreadAndAdapter();

      getDb()
        .prepare(
          `CREATE TRIGGER fail_outbound_record BEFORE INSERT ON agentmail_message_routes
             WHEN NEW.status = 'suppressed' AND NEW.last_error = 'label:nanoclaw:outbound'
               AND NEW.sender_email = 'yente@agentmail.to'
           BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
        )
        .run();

      const warnSpy = vi.spyOn(log, 'warn');
      await expect(
        adapter.deliver('yente@agentmail.to', 'agentmail:yente:thread-1', {
          kind: 'chat',
          content: { text: 'hello back' },
        } as never),
      ).resolves.toBe('reply-1');
      expect(
        warnSpy.mock.calls.filter(([message]) => message === 'AgentMail outbound route-state record failed'),
      ).toHaveLength(1);
    });

    it('prefers the provider-returned thread id when the send response carries one', async () => {
      const { adapter } = await seedRoutedThreadAndAdapter();
      vi.mocked(fake.replyToMessage).mockImplementation(async () => ({
        messageId: 'reply-9',
        threadId: 'thread-9',
      }));

      await adapter.deliver('yente@agentmail.to', 'agentmail:yente:thread-1', {
        kind: 'chat',
        content: { text: 'hello back' },
      } as never);

      const row = getDb()
        .prepare(`SELECT agentmail_thread_id FROM agentmail_message_routes WHERE message_id = ?`)
        .get('reply-9') as { agentmail_thread_id: string | null };
      expect(row.agentmail_thread_id).toBe('thread-9');
    });

    it('keeps the deliver-time outbound row untouched when catch-up later lists the sent message', async () => {
      const { adapter, socket } = await seedRoutedThreadAndAdapter();

      await adapter.deliver('yente@agentmail.to', 'agentmail:yente:thread-1', {
        kind: 'chat',
        content: { text: 'hello back' },
      } as never);

      vi.mocked(fake.listMessages).mockImplementation(async (inboxId: string) => ({
        messages:
          inboxId === 'yente@agentmail.to'
            ? ([
                {
                  inboxId,
                  messageId: 'reply-1',
                  threadId: 'thread-1',
                  from_: 'yente@agentmail.to',
                  subject: 'Hello',
                  text: 'hello back',
                  labels: ['sent', 'nanoclaw:outbound'],
                },
              ] as never)
            : [],
      }));
      vi.mocked(fake.getMessage).mockImplementation(async (inboxId: string, messageId: string) =>
        ({
          inboxId,
          messageId,
          threadId: 'thread-1',
          from_: 'yente@agentmail.to',
          subject: 'Hello',
          text: 'hello back',
          labels: ['sent', 'nanoclaw:outbound'],
        }) as never,
      );
      socket.emit('message', {
        type: 'subscribed',
        inboxIds: ['yente@agentmail.to', 'yente-qa@agentmail.to', 'yente-aidy@agentmail.to'],
      });
      await new Promise((resolve) => setImmediate(resolve));

      const rows = getDb()
        .prepare(`SELECT status, attempts, last_error FROM agentmail_message_routes WHERE message_id = ?`)
        .all('reply-1') as Array<{ status: string; attempts: number; last_error: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        status: 'suppressed',
        attempts: 1,
        last_error: 'label:nanoclaw:outbound',
      });
      // Pre-implementation, catch-up has no deliver-time row, so it full-fetches
      // the sent message (isAgentMailMessageTerminal is checked before getMessage
      // in catchUp, agentmail.ts:384-385). Post-implementation the row is
      // terminal and catch-up skips the fetch entirely.
      expect(vi.mocked(fake.getMessage)).not.toHaveBeenCalledWith('yente@agentmail.to', 'reply-1');
    });
```

One type note for the implementer: `AgentMailMessageRouteInput.nanoThreadId` is non-nullable `string`; in `deliver()` the reply context exists only when `threadId` is non-null, so bind `nanoThreadId: threadId ?? context.nano_thread_id ?? ''` (the `''` arm is unreachable in practice but keeps the type honest).

- [ ] **Step 2: Run the test and verify the intended failure**

Run: `pnpm exec vitest run src/channels/agentmail.test.ts`

Expected: FAIL — tests 1 (`records the outbound send...`), 2 (`routes a fast non-greenlisted reply...`), and 4 (`prefers the provider-returned thread id...`) fail because no row exists for `'reply-1'` / `'reply-9'` after `deliver()` (and the fast reply is blocked, and the type does not accept `threadId` in the mocked return). Test 3 (`still sends successfully when the outbound route-state write fails`) fails at the missing `'AgentMail outbound route-state record failed'` log assertion (the send itself succeeds either way). Test 5 (`keeps the deliver-time outbound row untouched...`) fails at its `getMessage` assertion: with no deliver-time row, catch-up full-fetches `'reply-1'`; post-implementation the deliver-time row is terminal and catch-up skips the fetch. Every intended-red failure is the missing deliver-time recording, not a setup accident.

- [ ] **Step 3: Add the minimal production implementation**

In `src/channels/agentmail-api.ts`, change the `replyToMessage` return type at line 54 to:

```ts
  ): Promise<{ messageId?: string; message_id?: string; threadId?: string; thread_id?: string }>;
```

and the cast at line 165 to:

```ts
      return response as { messageId?: string; message_id?: string; threadId?: string; thread_id?: string };
```

In `src/channels/agentmail.ts`, keep the `api.replyToMessage(...)` call in `deliver()`'s try block exactly as it is (lines 543-550) — the send itself must not change. Replace only the final `return sent.messageId ?? sent.message_id;` line of the try block with:

```ts
        const sentMessageId = sent.messageId ?? sent.message_id;
        const sentThreadId = sent.threadId ?? sent.thread_id ?? context.agentmail_thread_id ?? null;
        if (sentMessageId) {
          try {
            markAgentMailMessageSuppressed({
              inboxId: route.inboxId,
              messageId: sentMessageId,
              eventId: null,
              agentmailThreadId: sentThreadId,
              nanoThreadId: threadId ?? context.nano_thread_id ?? '',
              messagingGroupId: route.messagingGroupId,
              senderEmail: route.inboxId,
              subject: '',
              receivedAt: now(),
              suppressedAt: now(),
              reason: 'label:nanoclaw:outbound',
            });
          } catch (err) {
            log.warn('AgentMail outbound route-state record failed', {
              inboxId: route.inboxId,
              nanoThreadId: threadId,
              providerMessageId: sentMessageId,
              err,
            });
          }
        }
        return sentMessageId;
```

- [ ] **Step 4: Run the focused test**

Run: `pnpm exec vitest run src/channels/agentmail.test.ts`

Expected: PASS

- [ ] **Step 5: Refactor while green**

No refactor needed: the shared `seedRoutedThreadAndAdapter` helper is introduced with the tests in Step 1, and the production change is a self-contained block inside `deliver()`.

- [ ] **Step 6: Run impacted-test verification**

The `replyToMessage` type is consumed only by `agentmail.ts` and the test fake; `deliver()` is exercised by the pre-existing outbound reply test (`agentmail.test.ts:751`). Run the full agentmail set plus the api-adjacent files:

Run: `pnpm exec vitest run src/channels/agentmail.test.ts src/channels/agentmail-api.test.ts src/channels/agentmail-state.test.ts src/channels/agentmail-config.test.ts`

Expected: PASS

- [ ] **Step 7: Commit the task**

```bash
git add src/channels/agentmail.ts src/channels/agentmail-api.ts src/channels/agentmail.test.ts
git commit -m "Record agentmail outbound sends in route state at deliver time"
```

---

### Task 6: Whole-branch verification gate

**Files:**
- No source changes expected; this task runs the gates and records results.

**Interfaces:**
- Consumes: everything from Tasks 1-5; the run baseline ledger's enumerated pre-existing failures.
- Produces: recorded gate results for the recap (typecheck, lint, full suite with attribution against the baseline ledger).

- [ ] **Step 1: Run typecheck**

Run: `pnpm exec tsc --noEmit`

Expected: PASS (exit 0)

- [ ] **Step 2: Run lint and compare to baseline**

Run: `pnpm lint`

Expected: the command exits 0 and reports `0 errors`; the warning count must not exceed the baseline's 195 warnings. If new warnings appear in the touched files, fix the code (not the config) before committing anything. (Do not pipe this command — a pipe would report the final pipe stage's exit status, not lint's.)

- [ ] **Step 3: Run the full host suite and attribute failures**

Run: `pnpm exec vitest run`

Expected: PASS except the baseline ledger's exact enumerated pre-existing failures — the deterministic `src/delivery.test.ts > deliverSessionMessages — concurrent invocations > stops the cancelled pending and pushed requests after the real runner acknowledgement`, and under load the known flaky cases in `src/delivery.test.ts` ("yields to the event loop..."), `setup/register.test.ts` (Discord thread session test), and `src/router.test.ts`. Attribution rule, strictly: the baseline run already characterized which files flake under load, so a failure that is NOT one of those exact enumerated cases is a gate failure introduced or exposed by this change — it blocks the gate whether or not it reproduces when its file runs alone. A new load- or order-dependent failure in a previously-stable file means this change added test fragility and must be fixed, not waved through. No test in any `agentmail*` or migration file may fail under any conditions.

- [ ] **Step 4: Record the gate result**

Append the gate outcome (commands, exit statuses, pass/fail counts, attribution of any failures to baseline ledger rows) to the run record's progress notes in the run-state file. No commit is needed unless a fix was required; if a fix lands, commit it as `Fix <what> found by the whole-branch gate`.

---

## Post-run notes (out of scope for this run, recorded for the recap)

- Production deploy: advance `srv/nanoclaw/source.conf` on shapiroserver2 `main` to the exact tested overlay commit, land the branch on `overlay/shapiroserver2`, publish `deploy/nanoclaw`, run `bash srv/nanoclaw/deploy-host.sh --target prod`, then run the AgentMail e2e smokes (`agentmail-preflight.mjs`, `run-agentmail-e2e-smoke.sh`, full and catch-up modes per `docs/nanoclaw/Deployment.md`) plus a real reply from a non-greenlisted external sender to prove the exception live.
- Add to the post-deploy smoke list: a negative forged-reference probe — send mail from a non-greenlisted external address with `In-Reply-To`/`References` pointing at a fabricated message id plus a subject-only control, and confirm the provider does not thread-join either into an existing Yente thread (if it does, record the provider behavior and revisit the exception's exposure before considering it production-safe).
- Also check in the post-deploy smoke: which reply-context log line fires for a greenlisted sender. The provider's docs say received-message `headers` never include `Authentication-Results` (the runtime's policy evaluation reads that header; pre-existing behavior this plan does not change). If live payloads follow the docs, greenlisted senders fail the auth policy today and route via the exception's auth-fail branch — the smoke should observe which branch actually fires live.
- The two vendor replies blocked in production before this change (Toyoeatery `Re: A question about the tasting menu...`, Manila yacht charter `Re: Private Manila Bay fishing trip...`) are terminal `blocked` rows and will NOT be retroactively routed after deploy; the operator can re-trigger those conversations by asking the senders to reply again, or by manually clearing those rows during the deploy window if the content still matters.
- shapiroserver2 repo doc updates at deploy time: `docs/nanoclaw/Deployment.md` AgentMail channel contract (reply-context exception behavior, `AGENTMAIL_REPLY_CONTEXT_EXCEPTION_DISABLED` env key, `route_reason` column), `services-and-security.md` greenlist paragraph, `AGENTS.md` AgentMail contract line, and `changes.md`.
- Residual window, as narrowed by the provider-thread fallback: a reply can still be blocked once only when the sender gate finds no local outbound row AND the provider thread fetch fails at that moment (provider or gateway outage) — the gate fails safe toward blocking. The former helper-send race (reply arriving inside the ≤5-minute catch-up window after a skill-helper send) and the cross-page catch-up straddle (needs ≥25 newer messages in one window; production volume is 2–8 messages/day — verified against the live ledger, and the only high-density minute, 66 rows on 2026-07-10, was the historical catch-up busy-loop bug) are both covered: the gate consults the provider's own thread object whenever local state has not observed the outbound yet. Runtime replies (`deliver()`) additionally get a synchronous local row, so they normally skip the fallback call.
