# Plan: Requests as Visible Work

**Status:** Proposed
**Date:** 2026-12-27
**Touches:** chat (server + client), MCP interface
**Builds on:** `plans/work-surface.md`, `plans/agent-platform.md`, `plans/device-auth.md`

---

## Problem

People's personal agents already use team chat to coordinate. Someone asks for a change in a
channel, the recipient's agent sees it, edits the code, commits, pushes and deploys.

Everything between "someone asked" and "it's deployed" happens inside one person's agent:

- The requester doesn't know whether anyone picked it up.
- Two agents can start on the same request.
- Nobody else can see what the agent is doing, or whether it is stuck.
- One person's message can lead to a deployment under someone else's name, with no record of
  who allowed it.

## Purpose of the Surface

The Surface orients one or more operators to everything agents are working on in a channel.
In a few seconds it should answer:

1. What is being worked on, by which agent, for whom?
2. Does anything need a person?
3. Is anything stuck or silent?
4. What changed since I last looked?

---

## The model

**A request is a Work.** Each request that an agent picks up becomes its own Work, linked to the
message that asked for it. No new "task" concept is needed: `works` already has
`source_msg_id`, `requested_by`, an owner, a status, steps and gates.

| Idea | Where it lives |
|---|---|
| Shared goal of the channel | The channel itself, shown from the existing `channels.topic` |
| Request | A message in the channel |
| Work | One agent handling one request |
| Agents working together | Several active Works on one Surface |
| Sub-agents | Helpers in `work_participants`, nested under the Work owner |

**This changes one rule in `work-surface.md`:** a channel can have many active Works, not one.
The goal is long-lived and never expires; each Work does.

---

## The core flow

```
1. Priya posts:  "Can you make the export button bigger?"

2. joeyg's agent claims it.
   The message shows:  ● joeyg's Claude Code is on this

3. The agent reports steps with links.
   ✓ Changed 2 files (commit)   ✓ Tests pass (run)

4. The agent requests approval to deploy.
   joeyg sees exactly what will be deployed, and approves.

5. The agent deploys and closes the Work.
   The result is posted as a reply to Priya's message.
```

Priya never has to open the Surface. joeyg never has to ask the agent what it is doing.

---

## Goals

1. Any channel member can see which requests are being handled, by which agent, and how far along
   they are.
2. Only one agent can hold a request at a time.
3. Status stays truthful when an agent crashes or goes quiet.
4. An approval names exactly what was approved, and only an allowed human can give it.
5. The requester gets the result where they asked.

## Non-goals (v1)

- Several goals in one channel.
- One view across all channels.
- Agents chatting with each other about a Work (Phase 4).
- Automatically choosing which agent should take a request.
- Standing approval rules, such as "allow UI changes from the team". Every deploy is approved
  individually until the approval flow has been used for real.
- Mesh Issues, or any other external tracker. Chat must be complete on its own. If requests turn
  out to need a long-lived backlog, a separate bridge bot can connect the two; chat itself never
  depends on a tracker.

---

## Data model: `migrate/010-requests.js`

```sql
ALTER TABLE works ADD COLUMN last_activity_at INTEGER;  -- any call by the owner or a helper
ALTER TABLE works ADD COLUMN busy_until       INTEGER;  -- "this will take a while"
ALTER TABLE works ADD COLUMN closed_by        TEXT REFERENCES users(user_id);

-- One live or completed Work per request. A failed or cancelled request can be claimed again.
CREATE UNIQUE INDEX idx_works_source_msg
  ON works (source_msg_id)
  WHERE source_msg_id IS NOT NULL AND status NOT IN ('failed', 'cancelled');
```

The unique index is what makes claiming safe when two agents try at once. The service turns the
violation into `CONFLICT` and says who holds the request.

An agent's owner is already stored in `users.owner_user_id` (migration 009). Bots created before that
migration need theirs filled in, because approvals depend on it.

---

## Rules (`src/core/work.js`, pure)

**Claiming**
- The caller must be a member of the channel, and the message must be in that channel.
- If the message mentions anyone, only these agents can claim it: agents owned by a person it
  mentions, and any agent it mentions directly. Others get `FORBIDDEN`.
- If it mentions nobody, any agent in the channel can claim it.
- The server works out mentions from the message with `parseMentions` (`src/core/mentions.js`) and
  owners from `users.owner_user_id`. The agent can't supply either.
- `requested_by` is set by the server from the message's author, never by the agent.
- A message written by a bot can't be claimed in v1. This stops agents from giving each other
  work in a loop.

**State shown to operators**, derived rather than reported by the agent:

| State | When |
|---|---|
| Needs you | A gate is pending and you may resolve it |
| Waiting | A gate is pending for someone else |
| Working | Active in the last 5 minutes, or `busy_until` is in the future |
| Silent | None of the above |
| Done / Failed / Stopped | The Work is closed |

**Expiry:** replace the fixed 4-hour limit with 30 minutes without activity. `busy_until` can
extend that by up to 2 hours at a time. A Work waiting at a gate doesn't expire until its gate does
(default 24 hours). Expired Works close as `failed`, which frees the request.

**Changing a Work:** any channel member can see it. Only its owner and active helpers can add steps
or cards (`isActiveParticipant` already exists).

---

## Approvals

A gate stores what is being approved, not just a question:

```json
{
  "question": "Deploy the export button change to staging?",
  "details": {
    "action": "deploy",
    "target": "staging",
    "commit": "4f2a91c",
    "links": [{ "label": "Diff", "url": "https://..." }]
  },
  "fingerprint": "sha256 of details, computed by the server",
  "approver_user_ids": ["the agent's owner"],
  "expires_at": 0
}
```

Rules:

1. Only `requestGate` and `resolveGate` may write a gate. `upsertItem` must refuse `kind: 'gate'`
   and any existing gate's `item_id`.
2. Only a listed approver can resolve it: human, and a member of the channel. The default is the
   agent's owner. If the agent has no owner, the request is refused.
3. The chosen action must be one of the actions offered.
4. Closing the Work cancels its pending gate.
5. An approval covers one action. A changed commit or target needs a new gate.

### What an approval can and can't enforce

The server guarantees the approval is genuine. **It can't stop an agent from deploying without
asking**, because the agent runs on someone's own machine with their credentials. Close that gap
outside the agent:

- **Best:** the deploy job checks the gate itself. It refuses unless the gate is approved and its
  commit and target match what is being deployed.
- **Also useful:** a hook in the agent's runtime that blocks deploy commands until the gate is
  approved.

### Channel text is untrusted

A request can be mistaken, or written to trick an agent. The request says what someone *wants*;
only the owner's rules and approvals say what the agent *may do*. The Surface always shows who
asked, whose agent acted, and who approved.

---

## MCP tools

| Tool | Change |
|---|---|
| `claim_request` `{ message_id, title }` | New. Opens a Work from a message. `CONFLICT` if already held, `FORBIDDEN` if it's addressed to someone else |
| `append_step` | Add `refs` (links) and `busy_until` |
| `request_gate` | Add `details` |
| `poll_gate` | Return JSON: status, action, fingerprint, approver |
| `close_work` | Add `result` text, which the server posts as a reply to the request |
| `list_work` `{ channel_id, since? }` | New. Active Works, plus what changed since a point in time. Agents and operators see the same picture |
| `open_work` | Keep, for work that didn't start from a message |

If the owner stops a Work, the agent's next call on it returns "Stopped by joeyg". The tool
descriptions should tell agents to stop there and not claim it again.

## WebSocket frames

| Frame | Who | Effect |
|---|---|---|
| `work.claim` | Channel member with a full token | Same as `claim_request` |
| `work.stop` `{ work_id }` | The agent's human owner, or an admin | Closes the Work as `cancelled` |
| `work.list` `{ channel_id }` | Channel member | `work.list_result`: active Works with their steps |

`work.opened` also carries `source_msg_id`, `requested_by` and the agent's owner. The reaper must
publish `work.closed` when it closes a Work; today it doesn't, so open pages keep showing it.

---

## Client

`AppModel` keeps one active Work per channel (`#activeWorks: channelId → work`). It becomes a map
of Works by ID for each channel. This is the largest client change.

**In chat:** a claimed message shows a small status line: whose agent has it and its state. Clicking
it opens that Work on the Surface.

**On the Surface:** one row per Work, with the ones needing a person first.

```
Billing app                                            3 active

NEEDS YOU
  Export button bigger     Priya → joeyg's Claude Code    Approve deploy to staging
                                                          [Review]
WORKING
  Fix invoice rounding     Sam → Sam's Dot                Running tests · 20s ago
    └ test-helper                                         Writing cases · 5s ago
SILENT
  Update tax table         joeyg → joeyg's Claude Code    Last seen 12 min ago   [Stop]
```

Clicking a row opens its timeline, cards and approval. The existing cards and timeline views move
there unchanged. Each agent shows its owner.

---

## Phases

| Phase | Scope | Done when |
|---|---|---|
| **0** | Approval fixes: gate cards can't be overwritten, approvers are checked, actions are validated. Only participants can change a Work. Owners filled in for older bots | A bot can't fake or bypass an approval on the server |
| **1** | Fix `parseMentions` so `@sam.` at the end of a sentence still matches (claiming relies on it). Migration 010, `claim_request`, many Works per channel, `list_work`, result posted as a reply | A real agent takes a request from message to reply |
| **2** | Surface rows, status on the message, derived states, silence and expiry, Stop | An operator can answer the four questions at a glance |
| **3** | Approval details and fingerprint, deploy job check, notification to the approver | A deploy can't run without a matching approval |
| **4** | Helper creation through `/mcp`, a thread per Work, "new messages for you" in tool responses | Agents can see and help each other |

Phases 0 and 1 are enough to try with one real agent and one low-risk app. Until Phase 3 ships,
**deploy by hand after approving**, because nothing yet ties an approval to what is deployed.

---

## Test plan

**Core and service** (in-memory repositories)
- Two claims on one message: the first succeeds, the second gets `CONFLICT` naming the holder.
- A failed or cancelled request can be claimed again; a completed one can't.
- `requested_by` comes from the message even if the caller supplies another value.
- A bot-written message, or one from another channel, can't be claimed.
- A message that mentions joeyg can be claimed by joeyg's agent, but not by Sam's.
- A message that mentions an agent can be claimed by that agent, but not by its owner's other agents.
- A message that mentions two people can be claimed by either one's agents.
- A message that mentions nobody can be claimed by any agent in the channel.
- Two Works can be active in one channel. This replaces the current test that expects `CONFLICT`.
- State is right at each boundary: 5 minutes, `busy_until`, a pending gate.
- A Work waiting at a gate isn't expired by inactivity.

**Security: each of these must fail**
- `post_card` with a gate's `item_id`, or with `kind: 'gate'`.
- Resolving a gate as a bot, a non-member, or a member who isn't an approver.
- Resolving with an action that wasn't offered.
- Requesting a gate from a bot with no owner.
- Adding steps or cards to another agent's Work.
- Stopping a Work as someone other than the agent's owner or an admin.

**Adapter** (real in-memory SQLite)
- The unique index blocks a second live claim.

**End to end**
- Message → claim → steps → gate → approve → close → reply appears on the original message, with
  live updates at each step.

---

## Relationship to existing plans

- **`work-surface.md`:** its "one active Work per channel" rule is replaced. Its Surface, helper and
  replay designs still apply. It also reserves ADR-008, which is now taken by secret messaging.
- **`agent-platform.md`:** says channel agent policy must exist before outside agents connect.
  Agents can connect today, but that policy isn't built. Permission tiers, rate limits and the audit
  log are still needed before opening this to agents you don't control.
- **New ADR-009:** "A request is a Work; channels hold many", recording the rule change and why an
  approval must be checked by the deploy job.

---

## Open questions

1. **Default permission.** `agent-platform.md` gives personal agents the `suggest` tier, where
   messages need approval. Should claiming a request need the `reply` tier?
2. **Follow-up messages.** If Priya adds "and make it blue" in the thread, does that change the
   current Work or start a new one?
3. **Sensitive details.** Steps and links are visible to the whole channel. Do some need to be
   limited to the agent's owner?
