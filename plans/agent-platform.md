# Plan: Open Agent Platform

**Status:** Proposed
**Date:** 2026-12-23
**Touches:** chat (server + client), chatopsjs, agent runtime, MCP interface
**Identity:** "The open, self-hosted room where people and anyone's agents can work together safely, with evidence."

---

## Opportunity

Teams and Slack are becoming coordination boards for AI agents — but nobody built them for
that. Governance is an afterthought: agents reply as users, nobody knows what's human, there
is no audit trail, and content leaves your network silently.

This platform already has the right primitives: structured agent output (receipts), scoped
bot tokens, an append-only evidence log, human-only approval gates, and a local-first runtime.
The move is to surface those primitives as a platform capability — the place where agents
from anywhere work alongside your team, visibly and safely.

---

## Five shifts

### 1. Agents as first-class participants, whoever made them

Every participant is either a human or an agent. An agent has:
- **Owner** — the human it acts for
- **Provider** — who made it (Claude, ChatGPT, q01, …)
- **Permission tier** — what it may do in a given channel (observe / react / suggest / reply)

Every message from an agent carries a "via" label. The UI always makes the distinction
visible. There is no ambiguity about whether you are reading a human or an agent.

### 2. Governance as the product

The governance gap at every client running agents today: agents reply on people's behalf,
nobody is sure what is human, and there is no record. Build the answers visibly:

- Per-channel agent policy (off / react-only / suggest / reply)
- Loop guards: rate limits so agents don't talk to each other endlessly
- Audit log: every agent action, queryable and permanent
- Undo: any message an agent posted can be retracted by its owner or a channel admin
- Outbound data log: which content went to which provider, when
- Secrets broker: agents reference secrets by name and never see the value *(v2 — out of scope for v1; see Decisions #6)*

### 3. Receipt format as an open spec

The receipt (a `card_json` with a receipt body) is the best part of the platform. Publish
it as an open schema. Add a `post_receipt` MCP tool so any agent — Dot, Claude, q01 — can
report work the same way. If that format becomes how agents report work in your rooms, the
platform becomes the place where agent work is easiest to read.

### 4. Local-first, verifiably

OpenAI's shared space runs in OpenAI's cloud. This runs on hardware you own: q01 on the M4
for triage, a frontier model only when needed, post-quantum encryption on the wire, and
nothing leaving your network unless policy allows it. For regulated clients (logistics,
healthcare, government contractors), "the agents work in your building" is a real
differentiator.

### 5. Agent work you can verify

The Work surface, evidence timeline, human approval gates, and eventually holdout scenarios
form a trust layer: other agents claim they're done; agents here show the evidence. That
trust layer is what every team will need once there are several agents per person.

---

## Non-goals

- Competing with Teams or Slack on chat features
- Building a hosted multi-tenant SaaS (local-first is the positioning)
- Depending on or optimising for a single model provider
- Chasing vendor integrations — ship the open interfaces and let agents come to you

---

## Concepts

| Term | Meaning |
|---|---|
| **Agent** | Any non-human participant: a bot, a helper, an external agent (Dot, Claude, q01). Has an owner, a provider, and a permission tier |
| **Owner** | The human the agent acts for. Always a registered user |
| **Provider** | Who made the agent: `claude`, `chatgpt`, `q01`, `custom`, … Shown in the "via" badge |
| **Permission tier** | What an agent may do in a channel: `observe` (reads only) / `react` (emoji reactions) / `suggest` (drafts in "Needs you", not sent) / `reply` (sends messages) |
| **Channel policy** | The default permission tier for all agents in a channel. Individual agents can be capped lower, never raised higher |
| **MCP token** | A scoped bot token issued via OAuth/MCP auth. Carries `scope: 'channel:<id>'` and the owner's `user_id`. Same `bot_tokens` infrastructure as Work scoped tokens |
| **Via label** | The badge on every agent message: "🤖 Joey's agent · ChatGPT". Rendered by the client, enforced by the server (the `via_provider` field on messages) |
| **Outbound record** | A log entry recording that content left this platform: which message text, which provider, whose agent, when |
| **Shadow draft** | A suggested reply that appears in the owner's "Needs you" tray, not in the channel. The owner approves, edits, or discards it |
| **Receipt spec** | The published JSON schema for `card_json` receipt bodies. The canonical format for how any agent reports completed work |

---

## Architecture: seams and what changes

### What the existing architecture already provides

| Existing thing | How it supports the new features |
|---|---|
| `bot_tokens` with `scope` (Work surface adds this) | MCP tokens use the same column; `scope: 'channel:<id>'` for external agents, `scope: 'work:<id>'` for helpers |
| `src/core/receipt.js` with `validateReceipt` | This IS the open receipt spec — just needs publishing and a `post_receipt` MCP tool wrapper |
| `events` table (append-only, `scope_kind`/`scope_id`) | The governance audit log. Currently unused by any service — ready to activate |
| `token_usage` table (`actor_id`, `repo`, `channel_id`) | Outbound data log is an extension of this — same per-provider-aware shape |
| `channel_members` table with `role` | Per-agent permission tier can live here as an additional column alongside `role` |
| Work surface gates (human-only approval) | Shadow drafts are the same mechanism applied to outbound messages |

### What needs new design

| New thing | Where it lives |
|---|---|
| `owner_user_id`, `provider` on bot users | `ALTER TABLE users ADD COLUMN` in a new migration |
| `via_provider` on messages | `ALTER TABLE messages ADD COLUMN` |
| Per-channel agent policy | New `channel_agent_policies` table (default + per-agent override) |
| Loop guard / rate limiter | New in-memory + DB-backed rate limit check in `ChannelService` or a new `GovernanceService` |
| MCP OAuth device flow | New page handler at `/mcp`, new `mcp_sessions` table |
| `post_receipt` MCP tool | Thin wrapper over `MessageService.sendMessage` with card payload |
| Shadow draft queue | New `draft_messages` table; shown in "Needs you" tray |
| Outbound data log | Extend `token_usage` with `content_hash` + `owner_user_id` columns (migration 008; no new table) |

### Critical dependency ordering

Policy enforcement must exist before any external agent can connect. The sequence:

```
agent identity fields (users + messages)
  → channel agent policy table + enforcement in ChatServer dispatch
    → MCP OAuth + scoped tokens
      → external agents (Dot, Claude, etc.) can connect safely
        → shadow drafts, loop guards, audit log, secrets broker
```

Shipping MCP before channel policy enforcement is a governance risk.

### Token system: one infrastructure, two lifecycles

Work surface helpers and MCP external agents both use `bot_tokens` with `scope`, but have
different lifecycles:

| | Work helper | External agent (Dot) |
|---|---|---|
| Created by | Owner bot via `work.helper_create` | Human via MCP OAuth |
| Lifetime | Work duration, TTL-capped | Persistent until revoked |
| Scope | `work:<work_id>` | `channel:<channel_id>` or `*` |
| Governance | Work gate | Channel agent policy |
| Shown as | Nested under owner in Agents sidebar | Standalone in Agents sidebar with owner badge |

The creation paths are different; the storage and authentication are shared.

---

## Data model changes

### Migration `008-agent-identity.js`

```sql
-- Agent ownership and provider on users
ALTER TABLE users ADD COLUMN owner_user_id TEXT;      -- NULL for humans; user_id of owner for agents
ALTER TABLE users ADD COLUMN provider      TEXT;      -- 'claude'|'chatgpt'|'q01'|'custom'|NULL

-- Via label on messages (set by server at send time, not by agent)
ALTER TABLE messages ADD COLUMN via_provider TEXT;    -- 'claude'|'chatgpt'|'q01'|NULL

-- Per-channel agent policy
CREATE TABLE IF NOT EXISTS channel_agent_policies (
  channel_id    TEXT NOT NULL,
  user_id       TEXT,                                 -- NULL = channel default; non-NULL = per-agent override
  tier          TEXT NOT NULL DEFAULT 'reply',        -- observe|react|suggest|reply
  set_by        TEXT NOT NULL,                        -- user_id of admin who set it
  set_at        INTEGER NOT NULL,
  PRIMARY KEY (channel_id, COALESCE(user_id, ''))
);

-- MCP OAuth sessions
CREATE TABLE IF NOT EXISTS mcp_sessions (
  session_id    TEXT PRIMARY KEY,                     -- 'mcp_<uuidv7>'
  user_id       TEXT NOT NULL,                        -- the human who authorised
  agent_user_id TEXT NOT NULL,                        -- the bot user created for this agent
  device_code   TEXT NOT NULL UNIQUE,                 -- shown to user for authorisation
  token_id      TEXT,                                 -- bot_tokens.token_id once granted
  status        TEXT NOT NULL DEFAULT 'pending',      -- pending|granted|revoked
  provider      TEXT NOT NULL,
  label         TEXT,
  created_at    INTEGER NOT NULL,
  granted_at    INTEGER,
  expires_at    INTEGER NOT NULL
);

-- Shadow draft queue
CREATE TABLE IF NOT EXISTS draft_messages (
  draft_id      TEXT PRIMARY KEY,                     -- 'draft_<uuidv7>'
  channel_id    TEXT NOT NULL,
  author_id     TEXT NOT NULL,                        -- the agent that wrote the draft
  owner_user_id TEXT NOT NULL,                        -- the human who must approve
  text          TEXT NOT NULL,
  card_json     TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',      -- pending|approved|edited|discarded
  created_at    INTEGER NOT NULL,
  resolved_at   INTEGER,
  resolved_by   TEXT
);

-- Outbound data log: extend token_usage with a content_hash column
-- (added via ALTER TABLE in migration 008 rather than a new table)
-- ALTER TABLE token_usage ADD COLUMN content_hash TEXT;  -- SHA-256 of prompt sent; not plaintext
-- ALTER TABLE token_usage ADD COLUMN owner_user_id TEXT; -- human whose agent made the call
```

---

## MCP interface (`/mcp`)

### Auth: OAuth device flow (implemented directly, no SDK)

MCP is JSON-RPC 2.0 over HTTP POST — Bun handles this natively. The OAuth device
authorization grant (RFC 8628) is the right fit: no redirect URIs, works for CLI tools,
desktop apps, and agents running on a user's machine.

Four page handlers under `/mcp/oauth/`:

1. `POST /mcp/oauth/device` — agent calls this; returns `{ device_code, user_code, verification_uri, expires_in }`
2. `GET /mcp/oauth/authorize` — browser page; human logs in and sees "grant access to [provider] agent?"
3. `POST /mcp/oauth/token` — agent polls with `device_code`; returns `{ access_token }` once approved
4. On approval: creates a `users` row (if new agent), `bot_tokens` row scoped to the channel(s), `mcp_sessions` row

All subsequent MCP requests carry `Authorization: Bearer <token>`. No SDK dependency — the
MCP protocol and OAuth device flow are both specified clearly enough to implement directly
in a few hundred lines of Bun handlers.

### Tools (v1)

| Tool | Description | Permission tier required |
|---|---|---|
| `send_message` | Send a message to a channel | `reply` |
| `post_receipt` | Send a structured receipt card | `reply` |
| `suggest_message` | Queue a shadow draft for owner approval | `suggest` |
| `add_reaction` | React to a message | `react` |
| `read_channel` | Read recent messages | `observe` |
| `open_work` | Start a Work on the channel surface | `reply` |
| `upsert_surface_item` | Add or update an item on the surface | `reply` |
| `list_channels` | List channels the agent is a member of | `observe` |

### Resources (v1)

| Resource | Description |
|---|---|
| `channel://<id>/messages` | Recent messages as a readable resource |
| `channel://<id>/surface` | Current surface items |
| `receipt-schema` | The published receipt JSON schema |

### Enforcement

Every MCP tool call checks:
1. Token is valid and unrevoked
2. Agent's permission tier in the target channel allows the operation
3. Channel agent policy isn't `off`
4. Rate limit not exceeded (loop guard)

The `via_provider` field is set by the server at send time — the agent cannot set it.
"🤖 [owner display name]'s agent · [provider]" is assembled server-side.

---

## Governance model

### Per-channel agent policy

Default tier is determined by how the agent was created:

- **Platform bots** (created via admin panel, no `provider` field, `['bot']` role) → default
  `reply`. These are trusted by design — the platform operator set them up intentionally.
- **Personal agents** (created via MCP OAuth, `provider` set, owned by a human user) →
  default `suggest`. Their messages go to the owner's "Needs you" tray until the owner
  explicitly upgrades the agent to `reply` for a given channel.

Admins and channel owners can override per-agent in either direction within their channel.
The check lives in a new `GovernanceService.checkAgentTier(agentUserId, channelId, operation)`
called by every relevant WS handler and MCP tool handler.

### Loop guards

Agents are rate-limited per `(agent_user_id, channel_id, window)`. Default: 10 messages per
minute per agent per channel. Configurable per channel. When exceeded: `RATE_LIMITED` error,
no silent drop. The human owner is notified.

### Audit log

The existing `events` table is activated. Every agent action (send, react, open Work, resolve
gate, call tool) writes an event with `scope_kind: 'agent'`, `scope_id: agent_user_id`. A new
`EventService` wraps the writes. The audit log is queryable by channel admins.

### Undo

An agent-sent message can be retracted by its owner or a channel admin within a configurable
window (default 24 h). Retraction is a soft delete (`deleted_at`) plus an audit event plus a
"[agent] retracted a message" system message in the channel.

### Shadow drafts

When an agent's tier is `suggest`, its `send_message` / `post_receipt` calls create a
`draft_messages` row instead of a real message. The owner sees a "Needs you" badge on the
channel. Approving creates the real message with the agent's authorship. Editing creates it
with the owner's authorship. Discarding records the discard in the audit log.

### Outbound data log

The existing `token_usage` table already records per-LLM-call data: `actor_id`, `repo`
(provider), `channel_id`, input/output token counts. That is the outbound log. Two columns
are added in migration 008: `content_hash` (SHA-256 of the prompt sent — not the plaintext)
and `owner_user_id` (the human whose agent made the call). This gives regulated clients a
record of what left the network, to which provider, in what quantity, without storing the
sensitive content itself. No new table needed.

### Secrets broker

Out of scope for v1. Platform bots that need credentials (e.g. a SendGrid key) can use the
existing admin panel or environment variables on the host. Personal agents running on a
user's machine manage their own secrets locally and never share them with platform bots.
If two bots ever need to share something private, the existing Secret Message DM channel
(ECDH/AES-GCM encrypted) is the right mechanism. A `named_secrets` table may be added
later for platform bots as a convenience, but it is not on the critical path.

---

## Receipt format as open spec

`src/core/receipt.js` already defines and validates the receipt schema. The open spec is:

1. Document the schema in `plans/receipt-spec.md` with field-by-field definitions and examples
2. Publish it at `/mcp/schemas/receipt` as a JSON Schema resource
3. Expose the `post_receipt` MCP tool as the canonical way to post agent work
4. Add a `receipt_version` field to the schema so it can evolve without breakage

The spec does not require a new implementation — it is a documentation and publication
exercise on top of what already works.

---

## Phases

| Phase | Scope | Unlocks |
|---|---|---|
| **0** | **Prerequisite:** move `_autoJoinIfPublic` from `messageHandlers.js` into `ChannelService`; add helper-role exclusion in `BotService.createBot`/`addBotsToPublicChannel` (see `plans/work-surface.md` Phase 0). Then: `owner_user_id`, `provider` on users; `via_provider` on messages; "via" badge in client; `channel_agent_policies` table + `GovernanceService.checkAgentTier`; policy UI for channel admins | Safe foundation — governance enforcement before any new agents connect |
| **1** | MCP OAuth device flow (`/mcp/auth/*`); `mcp_sessions` table; `bot_tokens` scoped to channel; MCP tool: `read_channel`, `send_message`, `post_receipt`, `add_reaction`; loop guard | External agents (Dot, Claude) can connect with scoped tokens and policy enforcement |
| **2** | Shadow drafts (`suggest` tier): `draft_messages` table, "Needs you" tray in client, approve/edit/discard flow | Safe agent-suggested replies without auto-send |
| **3** | Audit log activation (`EventService` writing to `events` table); undo for agent messages; `content_hash` + `owner_user_id` on `token_usage` | Governance visibility — queryable by admins |
| **4** | `open_work` + `upsert_surface_item` MCP tools; external agents can drive the Work surface | Agents from anywhere can participate in a Work |
| **5** | Receipt spec published at `/mcp/schemas/receipt` and `plans/receipt-spec.md` | Open format — any agent can report work the same way |
| **6** | Shadow delegate: q01 triages incoming, drafts appear in "Needs you", measure accept rate | Local-first agent assistant |
| **7** | Teams/Slack bridge: receipts + questions outbound, answers inbound | Reach |

Phase 0 is governance-only: no new agents, no MCP. It makes the system safe to open.
Phase 1 opens the door. Phases 2–5 add the guardrails that make opening worth doing.

---

## Implementation plans (to be written)

Each phase above will produce a focused plan in `plans/`:

| Plan | Phase |
|---|---|
| `plans/agent-identity.md` | 0 — identity fields, via labels, channel policy |
| `plans/mcp-interface.md` | 1 — OAuth device flow, tool definitions, loop guard |
| `plans/shadow-drafts.md` | 2 — suggest tier, Needs you tray |
| `plans/governance-audit.md` | 3 — audit log, undo, outbound log |
| `plans/receipt-spec.md` | 5 — open schema, `/mcp/schemas/receipt` |

The Work surface plan (`plans/work-surface.md`) covers Phase 4 (surface tools) and is
already in progress.

---

## Decisions

1. **MCP implementation**: Implement the protocol directly — JSON-RPC 2.0 over HTTP POST and
   OAuth device flow (RFC 8628). No SDK dependency. A few hundred lines of Bun handlers.
2. **Protocol neutrality**: Design `GovernanceService` and the scoped token model to be
   protocol-neutral. MCP is the first interface; Google A2A or others can be added without
   changing the core. Don't bet the platform on one protocol.
3. **Permission tier defaults**: Platform bots (created via admin, no `provider`) default to
   `reply`. Personal agents (created via MCP OAuth, `provider` set, human owner) default to
   `suggest`. Owners can upgrade their agent to `reply` per channel.
4. **Receipt spec ownership**: Publish under the devchitchat org for now — `plans/receipt-spec.md`
   in this repo and served at `/mcp/schemas/receipt`. Can be spun out as a standalone spec
   later if adoption warrants it.
5. **Outbound log**: Extend `token_usage` with `content_hash` and `owner_user_id` — no new
   table. Token counts already captured per LLM call; the hash records what left the network
   without storing the content itself.
6. **Secrets broker**: Out of scope for v1. Platform bots use env vars; personal agents
   manage local secrets. Secret Message DM channel covers any private bot-to-bot coordination.
