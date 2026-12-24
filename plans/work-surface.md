# Plan: Work Surface + Work-Scoped Helper Agents

**Status:** Proposed
**Date:** 2026-12-23
**Touches:** chat (server + client), chatopsjs, agent runtime (non-mesh platform repo), new `helper` runtime
**Mockup:** `/workspace/mockups/work-surface/` (index.html, out/work-surface.mp4)
**Part of:** `plans/agent-platform.md` Phase 4 (external agents drive the Work surface)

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

1. Each channel has a **persistent workspace** (the surface) — a live view alongside chat
   where items accumulate over time and agents show their work in place.
2. A **Work** within the workspace has a lifecycle, helpers, scoped tokens, evidence
   steps, and gates. Closing a Work does not clear the surface; items stay and are updated by
   future Works.
3. An agent can start helper agents that are **scoped to one Work**: they get short-lived
   tokens, can only write surface items for their channel, and are removed when the Work ends.
4. **Approval is enforced by the server, not by agent code.** No bot token, parent or child,
   can resolve an approval.
5. **Evidence is replayable**: every Work's steps are append-only, and the timeline is a
   projection of those steps at step N.
6. Chat only carries Work milestones (started / needs approval / done) as compact messages.
   The gate card lives on the surface; chat is not the approval UI.
7. Existing bots, cards and receipts keep working unchanged.

## Non-goals (v1)

- Live video screencast of helper browsers. v1 tiles are periodic screenshots; CDP
  screencast comes later.
- Helpers in DMs or private channels.
- Free-form canvas editing by humans (moving/resizing cards). Layout is kind-driven in v1.

---

## Concepts

| Term | Meaning |
|---|---|
| **Surface** | The persistent workspace for a channel. Always present. Items accumulate across Works. One per channel. |
| **Work** | One agent execution within the channel's surface: `open → running → awaiting_approval → done / failed / cancelled`. Does not create or destroy the surface. |
| **Work owner** | The bot that opened the Work (e.g. `claude`). Only it can add helpers or request approval. Distinct from the agent's human "Owner" in `plans/agent-platform.md` |
| **Helper** | A short-lived identity created for this Work (`scout-1 · via claude`). Tombstoned when the Work ends |
| **Tile** | A participant's live view (screenshot + URL + activity line). Visible while the Work is active |
| **Item** | A card on the surface (table, list, map, draft, plan, note). Channel-scoped — persists across Works, updated in place |
| **Step** | One evidence entry within a Work: who, action, target, artifact refs, timestamp. Append-only |
| **Gate** | An approval request within a Work. Resolved only by a human channel member |

---

## Data model (SQLite, migration `migrate/007-work-surface.js`)

Follows the existing numbered migrations (`001`–`006` in `migrate/`). All timestamps are
milliseconds epoch (`INTEGER NOT NULL`) — `Date.now()` on the application side, consistent
with every other table in the schema.

```sql
-- Tracks individual Works (not the surface itself — the surface is implicit per channel)
CREATE TABLE IF NOT EXISTS works (
  work_id        TEXT PRIMARY KEY,
  channel_id     TEXT NOT NULL,
  owner_user_id  TEXT NOT NULL,          -- the bot that opened the Work
  requested_by   TEXT,                   -- human whose message triggered it
  source_msg_id  TEXT,
  title          TEXT NOT NULL,
  status         TEXT NOT NULL,          -- running|awaiting_approval|done|failed|cancelled
  created_at     INTEGER NOT NULL,
  closed_at      INTEGER,
  expires_at     INTEGER NOT NULL        -- hard cap; reaper closes stale runs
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

-- Surface items are channel-scoped and persist across Works
CREATE TABLE IF NOT EXISTS surface_items (
  item_id       TEXT PRIMARY KEY,
  channel_id    TEXT NOT NULL,           -- owned by the channel, not a run
  kind          TEXT NOT NULL,           -- plan|table|list|map|draft|note|gate
  author_id     TEXT NOT NULL,           -- who created it
  last_work_id  TEXT,                    -- which Work last touched it (audit)
  last_actor_id TEXT,                    -- which user/bot last touched it
  data_json     TEXT NOT NULL,           -- kind-specific, validated in core/work.js
  version       INTEGER NOT NULL,        -- optimistic concurrency for patches
  updated_at    INTEGER NOT NULL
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
`addBotsToPublicChannel`, and they're tombstoned (`left_at`, token revoked) when the Work ends.
The server sets `via_provider` on any message a helper sends (e.g. `'claude'` for a Claude-backed
helper), consistent with agent-platform.md's "via" label requirement. The UI renders helpers as
`scout-1 · via claude` in the Agents sidebar.

---

## Protocol (new WebSocket frames, `ChatServer.js` switch)

| Frame | Who may send | Effect |
|---|---|---|
| `work.open` `{channel_id, title, source_msg_id}` | channel member with `reply` tier (full token or channel-scoped token) | creates a Work, owner participant, milestone message in chat |
| `work.helper_create` `{work_id, handle_hint, display_name, ttl_ms}` | **owner only**, full token | creates helper user + **scoped token**, returns plain token once |
| `work.tile` `{work_id, url, activity, upload_id?}` | owner or helper of that Work | updates the sender's tile on the surface |
| `work.item_upsert` `{work_id, item_id?, kind, data, base_version?}` | owner or helper | create/patch a surface item; `channel_id` resolved from the Work; version conflict → `CONFLICT` |
| `work.step` `{work_id, action, summary, refs}` | owner or helper | appends evidence to the Work (server assigns `seq`) |
| `work.gate_request` `{work_id, question, actions, item_id?}` | **owner only** | status → `awaiting_approval`, gate card appears on surface, milestone in chat |
| `work.gate_resolve` `{work_id, gate_id, action}` | **human channel member only** | records decision as a step, notifies owner |
| `work.close` `{work_id, status, summary}` | owner (or reaper / admin) | revokes all helper tokens, tombstones helpers, final milestone in chat. Surface items remain. |
| `surface.get` `{channel_id}` | any channel member | `surface.get_result`: current surface items for the channel |
| `work.get` / `work.replay` `{work_id, seq?}` | any channel member | `work.get_result` / `work.replay_result`: Work snapshot, optionally as of `seq` |

Broadcast events (past tense, per the repo's `noun.verb` convention) reuse the existing
`publishChannel` fan-out: `work.opened`, `work.helper_joined`, `work.tile_updated`,
`surface.item_upserted`, `work.step_recorded`, `work.gate_requested`, `work.gate_resolved`,
`work.closed`. Errors use the standard `{ ok: false, error: { code, message } }`.

---

## Server changes (chat)

Inside-out, per CLAUDE.md: migration → core → service (with in-memory repos, TDD) → transport → client.

0. **ADR-008 in `plans/architecture-decisions.md`**: "Persistent channel workspace with
   Work-scoped helper identities and human-only approval gates". Introduces a second kind of
   bot token, server-enforced human-only gate resolution, and channel-scoped surface items
   that outlive individual Works.
1. **Ports and adapters**: `IWorkRepository` with `SqliteWorkRepository` and
   `InMemoryWorkRepository`; `ISurfaceItemRepository` with `SqliteSurfaceItemRepository` and
   `InMemorySurfaceItemRepository`. Services never touch `bun:sqlite`.
2. **`src/core/work.js`** (pure, testable like `core/receipt.js`): Work status transitions,
   per-kind item validation and size limits, scope checks
   (`canWrite(token, workId)`, `isOwner`, `isHuman`).
3. **`src/services/WorkService.js`**: open/close Works, helper creation, surface item upsert
   with versioning, step append, gate request/resolve, and a reaper (close Works past
   `expires_at`, revoke their helpers). Item upserts resolve `channel_id` from the Work so
   callers only need `work_id`.
4. **`BotService`**
   - `_insertToken` takes `{scope, parentTokenId, workId}`.
   - `authenticateToken` returns `scope` and `workId` so `ws.data` carries them.
   - New `createHelper({ownerUserId, workId, ttlMs})`. It refuses if the owner token is
     itself scoped (**helpers can't mint helpers**), caps `ttlMs` (default 30 min, max 2 h),
     and caps helpers per Work (default 4).
   - `createBot` / `addBotsToPublicChannel` skip `helper` users.
5. **`authHandlers.handleHello`**: put `token_scope` and `work_id` on `ws.data`.
6. **A scope guard at the dispatch layer (`ChatServer`):** a scoped connection may only send
   `work.tile | work.item_upsert | work.step | work.get | surface.get | hello`, and only for
   its own `work_id`. Everything else (`msg.send`, `channel.join`, `dm.open`, …) gets
   `FORBIDDEN`. Full-token (channel-scoped) connections that send `work.open` also pass through
   `GovernanceService.checkAgentTier(agentUserId, channelId, 'open_work')` from
   `plans/agent-platform.md` — an agent below `reply` tier cannot open a Work.
7. **`work.gate_resolve` rejects any connection whose roles include `bot`**, even a full
   owner token. This is the guardrail that keeps an agent from approving its own gate. It
   lives in the server so changes to agent code can't weaken it.
8. **Uploads:** helpers can upload screenshots for tiles and steps through the existing upload
   path, limited to the Work's channel and size-capped.
9. **Audit:** every helper creation, token revoke and gate decision is recorded as a step.

## Client changes (chat)

1. A **Chat | Work surface** toggle in the topbar, always present for every channel. A live
   dot on the toggle indicates a Work is currently active.
2. **`WorkSurfaceView`** (new): a tiles strip (visible only during an active Work) that reuses
   the `.tile-panel` / tile-grid CSS from calls, an items area, a gate card, and an evidence
   timeline with scrubbing. Replay calls `work.replay {seq}` and renders that snapshot
   read-only with a "Back to live" banner.
   **Item layout:** CSS Grid auto-flow. Each item kind has a fixed column span — `plan` = 1
   col, `table` = 2 col, `map` = 1 col, `draft` = 1 col, `note` = 1 col. Items render in
   creation order; new items append to the end. No server-side position assignment needed.
3. When no Work is active the surface shows existing items in a read-only state — the
   accumulated workspace from prior Works. The tiles strip is hidden.
4. Chat becomes the right-hand rail while the surface is open. Chat-only Work milestones
   (Work started / Work closed) appear in the rail as compact rows; the gate card lives on the
   surface, not in chat.
5. **Thread panel coexistence:** opening a thread reply while in Work surface mode
   automatically flips the toggle back to Chat mode (normal Chat + Thread panel layout). The
   Work keeps going — only the view changes. The toggle's live dot persists so the user can
   flip back to the surface at any time.
6. The sidebar "Agents" section shows helpers nested under their owner while a Work is live.
   Helpers disappear from the sidebar when the Work closes (they are tombstoned, not permanent
   users).
7. Mobile: the surface becomes a full-screen sheet (like the threads sheet), and tiles
   collapse into a horizontal strip.

---

## Agent-side changes

### 1. Agent runtime (`@devchitchat/agent`, the non-mesh platform repo)

**Joey changes this, not the agent.** The runtime is kept off mesh on purpose (blast radius),
and these changes give the agent a new capability (creating helpers), so they shouldn't be
made by the agent that will use them.

- **`DevchitchatAdapter`**: send and receive the `work.*` and `surface.*` frames. Expose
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

- Add `upsertSurfaceItem({kind, data})`, `workStep({action, summary, refs})` and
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

1. Scoped tokens can only send `work.*` / `surface.*` writes for their own Work's channel. The
   server enforces this at dispatch.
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
| **0** | Move `_autoJoinIfPublic` logic from `messageHandlers.js` into `ChannelService`; add helper-role exclusion in `BotService.createBot` and `addBotsToPublicChannel` | Clean foundation — helper bots can't auto-join before token scoping exists |
| **1** | `works`, `surface_items`, `work_steps`; `work.open/item_upsert/step/close` for **owner only**; surface always visible (read-only when idle) + timeline in client | Persistent surface UX with one agent, no new token types |
| **2** | Gates: `work.gate_request/resolve`, human-only enforcement, agent maps side effects to gates | The safety model |
| **3** | Scoped helper tokens + `work.helper_create`, dispatch scope guard, reaper, helper runtime (screenshots) | Multi-agent Work |
| **4** | Replay (`work.replay {seq}`), mobile sheet | Evidence as a feature |
| **5** | CDP screencast tiles, chatopsjs helpers for other bots, q01 / M4 helpers | Polish + reach |

Phase 0 is a pure refactor — no new features, no schema changes. Phase 1 has value on its
own: the agent's tool stream lands on the surface instead of growing a card, and items
persist between sessions.

---

## Test plan

- `core/work.js` unit tests: Work status transitions, item validation, scope predicates (same
  style as `receipt.js`).
- `WorkService` with in-memory repositories: open Work → upsert items → steps → close Work.
  Items remain after close. Close revokes helper tokens. Reaper closes expired Works.
- Security tests, each must fail:
  - a scoped token sends `msg.send` / `channel.join` / `dm.open`;
  - a scoped token writes to a Work it doesn't belong to;
  - a scoped token calls `work.helper_create`;
  - **any bot token calls `work.gate_resolve`**;
  - an expired or revoked helper token connects.
- Replay: snapshot at seq N equals the projection of steps 1…N.
- Surface persistence: items upserted in Work A are still returned by `surface.get` after Work A closes and before Work B opens.
- Client: Playwright run of the mockup flow against a dev server (open Work → upsert items → gate → approve → close → verify items persist → open new Work → verify items still present).

---

## Open questions

1. **Encryption:** `BotCryptoManager` does ECDH/AES-GCM for bots. Should surface items and
   Work steps be encrypted like messages, or is surface content server-readable (needed for
   server-side replay and search)?
2. **Where do helper screenshots live?** The current uploads store with a retention policy, or
   a channel-scoped store that's purged N days after the channel is archived?
3. **Should a run's evidence be exportable** (zip of steps + screenshots) as the
   "observable evidence" deliverable for clients?
4. **Cost visibility:** should `usageHandlers` / token usage be attributed per run and per
   helper and shown on the surface?
