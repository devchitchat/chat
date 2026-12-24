# Plan: Work Surface + Work-Scoped Helper Agents

**Status:** Proposed
**Date:** 2026-12-23
**Touches:** chat (server + client), chatopsjs, agent runtime (non-mesh platform repo), new `helper` runtime
**Mockup:** `/workspace/mockups/work-surface/` (index.html, out/work-surface.mp4)

---

## Problem

1. **Agent work is buried in chat.** A multi-step agent job shows up as a growing card or a
   wall of text in the message list. You can't see the work while it happens, results don't
   stay in place, and there's no record of *how* the agent got there.
2. **Bots have too much standing access for helper work.** Today every bot is a permanent
   user. `BotService.createBot` auto-joins it to every public channel,
   `addBotsToPublicChannel` adds it to every future one, and `_autoJoinIfPublic`
   (messageHandlers.js) joins it to any public channel it sends to. A worker that should exist
   for 6 seconds of one task would get a forever account in every room.

---

## Goals

1. A **Work** is a first-class object attached to a channel: a live surface beside the chat
   with participants, tiles, cards, an approval gate, and an evidence timeline.
2. An agent can start helper agents that are **scoped to one Work**: they get short-lived
   tokens, can only write to that Work, and are removed when it closes.
3. **Approval is enforced by the server, not by agent code.** No bot token, parent or child,
   can resolve an approval.
4. **Evidence is replayable**: every Work step is an append-only event, and the timeline is a
   projection of those events at step N.
5. Chat only carries milestones (started / needs approval / done) as compact messages with
   chips that link into the surface.
6. Existing bots, cards and receipts keep working unchanged.

## Non-goals (v1)

- Multiple simultaneous Works per channel in the UI (the model allows it; the UI shows the latest).
- Live video screencast of helper browsers. v1 tiles are periodic screenshots, and CDP
  screencast comes later.
- Helpers in DMs or private channels.
- Free-form canvas editing by humans (moving/resizing cards). The layout is server-assigned in v1.

---

## Concepts

| Term | Meaning |
|---|---|
| **Work** | One job in one channel: `open → running → awaiting_approval → done / failed / cancelled` |
| **Owner** | The bot that opened the Work (e.g. `claude`). Only it can add helpers or request approval |
| **Helper** | A short-lived identity created for this Work (`scout-1 · via claude`) |
| **Tile** | A participant's live view (screenshot + URL + activity line). Same idea as call tiles |
| **Item** | A card on the surface (table, list, map, draft, plan, note). Updated in place |
| **Step** | One evidence entry: who, action, target, artifact refs, timestamp. Append-only |
| **Gate** | An approval request. Resolved only by a human channel member |

---

## Data model (SQLite, migration `migrate/005-work-surface.js`)

Follows the existing numbered migrations (`001`–`004` in `migrate/`). Note: CLAUDE.md says
`scripts/migrate/`, but the runner and files actually live in `migrate/`; the doc needs fixing.

```sql
CREATE TABLE IF NOT EXISTS works (
  work_id        TEXT PRIMARY KEY,
  channel_id     TEXT NOT NULL,
  owner_user_id  TEXT NOT NULL,          -- the bot that opened it
  requested_by   TEXT,                   -- human whose message started it
  source_msg_id  TEXT,
  title          TEXT NOT NULL,
  status         TEXT NOT NULL,          -- open|running|awaiting_approval|done|failed|cancelled
  created_at     INTEGER NOT NULL,
  closed_at      INTEGER,
  expires_at     INTEGER NOT NULL        -- hard cap; reaper closes stale Works
);

CREATE TABLE IF NOT EXISTS work_participants (
  work_id     TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  role        TEXT NOT NULL,             -- owner|helper|viewer
  parent_id   TEXT,                      -- helper → owner user_id
  joined_at   INTEGER NOT NULL,
  left_at     INTEGER,
  PRIMARY KEY (work_id, user_id)
);

CREATE TABLE IF NOT EXISTS work_items (
  item_id     TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,             -- plan|table|list|map|draft|note|gate
  author_id   TEXT NOT NULL,
  data_json   TEXT NOT NULL,             -- kind-specific, validated in core/work.js
  layout_json TEXT,                      -- {x,y,w,h}; server-assigned in v1
  version     INTEGER NOT NULL,          -- optimistic concurrency for patches
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS work_steps (
  work_id     TEXT NOT NULL,
  seq         INTEGER NOT NULL,          -- per-Work sequence
  actor_id    TEXT NOT NULL,
  action      TEXT NOT NULL,             -- navigate|read|extract|item.patch|gate.request|gate.resolve|...
  summary     TEXT NOT NULL,             -- one human-readable line
  refs_json   TEXT,                      -- {url, item_id, upload_id (screenshot), row}
  at          INTEGER NOT NULL,
  PRIMARY KEY (work_id, seq)
);
```

**`bot_tokens` additions** (`ALTER TABLE … ADD COLUMN` in the same migration; nullable, so
existing tokens are unaffected):

```sql
scope            TEXT,   -- NULL = full bot token (today's behaviour); 'work:<work_id>' = scoped
parent_token_id  TEXT,   -- token that minted this one (audit + cascade revoke)
work_id          TEXT
```

Helpers are real `users` rows with roles `['bot','helper']`, so avatars, presence and
attribution all work. They are **excluded** from `listPublicNonDm` auto-join and from
`addBotsToPublicChannel`, and they're tombstoned (`left_at`, token revoked) when the Work
closes.

> **Event-sourcing fit:** `work_steps` is append-only, which matches
> `plans/event-sourcing.md`. Once that pipeline exists, `WorkOpened`, `ItemPatched`,
> `StepRecorded`, `GateRequested` and `GateResolved` become domain events, and timeline replay
> is literally "project items as of seq N". v1 doesn't depend on it, but it shouldn't fight it.

---

## Protocol (new WebSocket frames, `ChatServer.js` switch)

| Frame | Who may send | Effect |
|---|---|---|
| `work.open` `{channel_id, title, source_msg_id}` | full bot token, channel member | creates Work, owner participant, milestone message |
| `work.helper_create` `{work_id, handle_hint, display_name, ttl_ms}` | **owner only**, full token | creates helper user + **scoped token**, returns plain token once |
| `work.tile` `{work_id, url, activity, upload_id?}` | owner or helper of that Work | updates the sender's tile |
| `work.item_upsert` `{work_id, item_id?, kind, data, base_version?}` | owner or helper | create/patch item; version conflict → `CONFLICT` |
| `work.step` `{work_id, action, summary, refs}` | owner or helper | appends evidence (server assigns `seq`) |
| `work.gate_request` `{work_id, question, actions, item_id?}` | **owner only** | status → `awaiting_approval`, milestone message with chip |
| `work.gate_resolve` `{work_id, gate_id, action}` | **human channel member only** | records decision as a step, notifies owner |
| `work.close` `{work_id, status, summary}` | owner (or reaper / admin) | revokes all helper tokens, tombstones helpers, final milestone |
| `work.get` / `work.replay` `{work_id, seq?}` | any channel member | `work.get_result` / `work.replay_result`: snapshot, optionally as of `seq` |

Broadcast events (past tense, per the repo's `noun.verb` convention) reuse the existing
`publishChannel` fan-out: `work.opened`, `work.helper_joined`, `work.tile_updated`,
`work.item_upserted`, `work.step_recorded`, `work.gate_requested`, `work.gate_resolved`,
`work.closed`. Errors use the standard `{ ok: false, error: { code, message } }`.

---

## Server changes (chat)

Inside-out, per CLAUDE.md: migration → core → service (with in-memory repos, TDD) → transport → client.

0. **ADR-008 in `plans/architecture-decisions.md`**: "Work-scoped helper identities and
   human-only approval gates". It's a significant decision because it introduces a second kind of
   bot token and a server-enforced rule that bots can never approve.
1. **Ports and adapters**: `IWorkRepository` with `SqliteWorkRepository` and
   `InMemoryWorkRepository`. `WorkService` never touches `bun:sqlite`.
2. **`src/core/work.js`** (pure, testable like `core/receipt.js`): status transitions,
   per-kind item validation and size limits, scope checks
   (`canWrite(token, workId)`, `isOwner`, `isHuman`).
3. **`src/services/WorkService.js`**: open/close, helper creation, item upsert with
   versioning, step append, gate request/resolve, and a reaper (close Works past
   `expires_at`, revoke their helpers).
4. **`BotService`**
   - `_insertToken` takes `{scope, parentTokenId, workId}`.
   - `authenticateToken` returns `scope` and `workId` so `ws.data` carries them.
   - New `createHelper({ownerUserId, workId, ttlMs})`. It refuses if the owner token is
     itself scoped (**helpers can't mint helpers**), caps `ttlMs` (default 30 min, max 2 h),
     and caps helpers per Work (default 4).
   - `createBot` / `addBotsToPublicChannel` skip `helper` users.
5. **`authHandlers.handleHello`**: put `token_scope` and `work_id` on `ws.data`.
6. **A scope guard at the dispatch layer (`ChatServer`):** a scoped connection may only send
   `work.tile | work.item_upsert | work.step | work.get | hello`, and only for its own
   `work_id`. Everything else (`msg.send`, `channel.join`, `dm.open`, …) gets `FORBIDDEN`.
   This also stops `_autoJoinIfPublic` from ever firing for a helper.
7. **`work.gate_resolve` rejects any connection whose roles include `bot`**, even a full
   owner token. This is the guardrail that keeps an agent from approving its own gate. It
   lives in the server so changes to agent code can't weaken it.
8. **Uploads:** helpers can upload screenshots for tiles and steps through the existing upload
   path, limited to the Work's channel and size-capped.
9. **Audit:** every helper creation, token revoke and gate decision is recorded as a step.

## Client changes (chat)

1. A **Chat | Work surface** toggle in the topbar, with a live dot while a Work is running.
2. **`WorkSurfaceView`** (new): a tiles strip that reuses the `.tile-panel` / tile-grid CSS
   from calls, an items area, a gate card, and an evidence timeline with scrubbing. Replay
   calls `work.replay {seq}` and renders that snapshot read-only with a "Back to live" banner.
3. Chat becomes the right-hand rail while the surface is open. Milestone messages render
   chips that focus the matching item.
4. The sidebar "Agents" section shows helpers nested under their owner while the Work is live.
5. Mobile: the surface becomes a full-screen sheet (like the threads sheet), and tiles
   collapse into a horizontal strip.

---

## Agent-side changes

### 1. Agent runtime (`@devchitchat/agent`, the non-mesh platform repo)

**Joey changes this, not the agent.** The runtime is kept off mesh on purpose (blast radius),
and these changes give the agent a new capability (creating helpers), so they shouldn't be
made by the agent that will use them.

- **`DevchitchatAdapter`**: send and receive the `work.*` frames. Expose
  `openWork`, `createHelper`, `upsertItem`, `step`, `requestGate`, `closeWork`, and
  `onGateResolved`.
- **`modules/llm`**: decide when a request becomes a Work (an explicit `/work`, or a
  heuristic such as multi-step + browsing + external side effects). Map the existing stream
  events onto the surface: `tool_use` → `work.step`; final receipt → `work.close` summary;
  receipt `ask` → `work.gate_request` instead of a card ask.
- **Gate handling**: anything with side effects (send email, push, merge, deploy) must go
  through `requestGate` and wait for `onGateResolved`. Agent code still can't approve, because
  the server enforces server-change 7 above.
- **Helper spawning**: `createHelper` returns a scoped token. The runtime launches a helper
  process (below) with that token passed in an environment variable. Never write it to disk
  or logs.

### 2. chatopsjs

- Add `createWorkItem({kind, data})`, `workStep({action, summary, refs})` and
  `createGate({question, actions})` alongside `createCardResponse`, so any chatopsjs bot (the
  agent, q01, future bots) can drive a Work without knowing the frame format.
- `Adapter` gets optional `work*` methods. Adapters without Work support fall back to today's
  cards, so the Discord/CLI examples keep working.

### 3. New `helper` runtime (small, Bun)

- Input: `{work_id, token, goal, constraints}`. Connects with the scoped token.
- Loop: model ⇄ tools (`Bun.WebView` navigate / read / click / screenshot) → `work.tile`
  every ~1 s, `work.step` per action, `work.item_upsert` for findings.
- **No side-effect tools.** Helpers only browse and propose. The owner does anything
  external, after a gate.
- Runs as a child process of the agent first. Later it can run on the M4 (next to q01) or as
  a Job in `apps`, because it only needs network access to devchitchat plus its token.

### 4. q01 / local-agent (optional, later)

Through chatopsjs (2), q01 could open small Works itself, or act as a helper runtime on the M4.

---

## Security rules (summary)

1. Scoped tokens can only send `work.*` writes for their own Work. The server enforces this
   at dispatch.
2. Only a full owner token can create helpers. Scoped tokens can't create more helpers.
3. Helper TTL is capped (default 30 min, max 2 h) and they're revoked when the Work closes;
   the reaper catches the rest.
4. **Gates can only be resolved by humans.** Any `bot` role is rejected, server-side.
5. Helpers never auto-join channels, never appear in `listPublicNonDm` fan-out, and never get DMs.
6. Every privileged action (helper created, token revoked, gate decided) is an evidence step,
   so the audit trail is the timeline.
7. Item and step payloads are size-capped and HTML-escaped. Helper-scraped text is untrusted
   input to whatever renders or reads it.

---

## Phases

| Phase | Scope | Proves |
|---|---|---|
| **0** | `works`, `work_items`, `work_steps`; `work.open/item_upsert/step/close` for **owner only**; read-only surface + timeline in client | Surface UX with one agent, no new token types |
| **1** | Gates: `work.gate_request/resolve`, human-only enforcement, agent maps side effects to gates | The safety model |
| **2** | Scoped helper tokens + `work.helper_create`, dispatch scope guard, reaper, helper runtime (screenshots) | Multi-agent Work |
| **3** | Replay (`work.replay {seq}`), chips focusing items, mobile sheet | Evidence as a feature |
| **4** | CDP screencast tiles, chatopsjs helpers for other bots, q01 / M4 helpers | Polish + reach |

Phase 0 has value on its own: the agent's tool stream lands on the surface instead of
growing a card.

---

## Test plan

- `core/work.js` unit tests: transitions, validation, scope predicates (same style as `receipt.js`).
- `WorkService` with in-memory repositories: open → items → steps → close. Close revokes
  helper tokens, and the reaper closes expired Works.
- Security tests, each must fail:
  - a scoped token sends `msg.send` / `channel.join` / `dm.open`;
  - a scoped token writes to another Work;
  - a scoped token calls `work.helper_create`;
  - **any bot token calls `work.gate_resolve`**;
  - an expired or revoked helper token connects.
- Replay: snapshot at seq N equals the projection of steps 1…N.
- Client: Playwright run of the mockup flow against a dev server (open → items → gate →
  approve → replay).

---

## Open questions

1. **Encryption:** `BotCryptoManager` does ECDH/AES-GCM for bots. Should Work items and steps
   be encrypted like messages, or is Work content server-readable (needed for server-side
   replay and search)?
2. **Where do helper screenshots live?** The current uploads store with a retention policy, or
   a Work-scoped store that's purged N days after close?
3. **Should one Work's evidence be exportable** (zip of steps + screenshots) as the
   "observable evidence" deliverable for clients?
4. **Concurrency:** one Work per channel in the v1 UI, or a Works list from day one?
5. **Cost visibility:** should `usageHandlers` / token usage be attributed per Work and per
   helper and shown on the surface?
