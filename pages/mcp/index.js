/**
 * /mcp — MCP Streamable HTTP Transport (2025-03-26)
 *
 * GET    /mcp — SSE stream for server→client push (authenticated)
 *               or server metadata + Link headers (unauthenticated / no SSE Accept)
 * POST   /mcp — JSON-RPC 2.0: single request or batch array
 * DELETE /mcp — terminate session
 *
 * Auth:
 *   initialize  → Authorization: Bearer <bot-token>  (creates a session)
 *   all others  → Mcp-Session-Id: <id>               (from initialize response)
 *
 * Session lifecycle:
 *   POST initialize → 200 + Mcp-Session-Id header
 *   subsequent POST/GET/DELETE → Mcp-Session-Id required; 404 if unknown
 *   DELETE /mcp → removes session; 200
 *
 * Token re-validation:
 *   Every POST, GET, and DELETE re-validates that the session's bot token
 *   has not been revoked or expired. A revoked token terminates the session.
 *
 * Live messages:
 *   GET /mcp with Accept: text/event-stream opens a persistent SSE stream.
 *   A keep-alive comment is sent every 15 s; the stream is closed if the
 *   token has been revoked. Channel subscriptions are re-synced on each
 *   keep-alive so the bot picks up newly joined channels automatically.
 *   Channel membership is checked before each event is delivered.
 */
import { randomBytes } from 'node:crypto'
import { auth, botService, channelService, messageService, workService, chatServer } from '../../src/context.js'

const PROTOCOL_VERSION = '2025-03-26'

// Server channel event type → MCP notification method
const EVENT_TO_NOTIFICATION = {
  'msg.event':             'notifications/devchitchat/message',
  'work.gate_requested':   'notifications/devchitchat/gate',
  'work.gate_resolved':    'notifications/devchitchat/gate',
  'surface.item_upserted': 'notifications/devchitchat/surface',
  'work.opened':           'notifications/devchitchat/work',
  'work.closed':           'notifications/devchitchat/work',
  'work.step_recorded':    'notifications/devchitchat/work',
}

const KEEPALIVE_INTERVAL_MS = 15_000

// In-memory session store: sessionId → { bot, tokenId, expiresAt }
// Sessions expire after 24 h of inactivity. Cleared on server restart;
// clients re-initialize when they receive a 404.
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const sessions = new Map()

function _touchSession(sid, bot, tokenId) {
  sessions.set(sid, { bot, tokenId, expiresAt: Date.now() + SESSION_TTL_MS })
}

function _getSession(sid) {
  const entry = sessions.get(sid)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) { sessions.delete(sid); return null }
  entry.expiresAt = Date.now() + SESSION_TTL_MS  // sliding window
  return entry
}

// ── Tool definitions ───────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'whoami',
    description: 'Return the bot\'s own identity and its owner — useful for filtering your own messages out of a channel history.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'list_channels',
    description: 'List channels the bot is a member of.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'send_message',
    description: 'Send a message to a channel.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', description: 'The channel to post in' },
        text:       { type: 'string', description: 'Message text (Markdown supported)' },
      },
      required: ['channel_id', 'text'],
    },
  },
  {
    name: 'read_messages',
    description: 'Read recent messages from a channel. Returns a JSON object with a messages array; each message has msg_id, seq, ts (ISO-8601), text, and a sender object (user_id, handle, display_name, kind, is_owner). Pass after_seq to poll for new messages since your last read. Pass before_seq to page backwards through history.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', description: 'The channel to read from' },
        limit:      { type: 'number', description: 'Max messages to return (default 20, max 50)' },
        after_seq:  { type: 'number', description: 'Return only messages newer than this seq (for polling). Pass the highest seq you have seen.' },
        before_seq: { type: 'number', description: 'Return messages older than this seq (for paging backwards). Use the oldest seq from a previous response.' },
      },
      required: ['channel_id'],
    },
  },
  {
    name: 'open_work',
    description: 'Open a Work session in a channel. Only one Work can be active per channel at a time.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', description: 'The channel to open the Work in' },
        title:      { type: 'string', description: 'Short description of what this Work does' },
      },
      required: ['channel_id', 'title'],
    },
  },
  {
    name: 'append_step',
    description: 'Record an evidence step in an active Work. Use this to log actions you take.',
    inputSchema: {
      type: 'object',
      properties: {
        work_id: { type: 'string', description: 'The Work to append to' },
        action:  { type: 'string', description: 'Short action name, e.g. "search", "read_file"' },
        summary: { type: 'string', description: 'What you did and what you found' },
      },
      required: ['work_id', 'action', 'summary'],
    },
  },
  {
    name: 'close_work',
    description: 'Close an active Work.',
    inputSchema: {
      type: 'object',
      properties: {
        work_id: { type: 'string', description: 'The Work to close' },
        status:  { type: 'string', enum: ['done', 'failed', 'cancelled'], description: 'Closing status' },
        summary: { type: 'string', description: 'Optional closing summary' },
      },
      required: ['work_id', 'status'],
    },
  },
  {
    name: 'request_gate',
    description: 'Pause a Work and ask the human to approve or reject an action before continuing. The Work enters awaiting_approval state; the human answers via the Surface panel.',
    inputSchema: {
      type: 'object',
      properties: {
        work_id:  { type: 'string', description: 'The active Work' },
        question: { type: 'string', description: 'The question to ask the human' },
        actions:  { type: 'array', items: { type: 'string' }, description: 'Available actions (default: ["approve","reject"])' },
      },
      required: ['work_id', 'question'],
    },
  },
  {
    name: 'list_surface_items',
    description: 'Get the current surface items (cards) for a channel.',
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', description: 'The channel to read surface items from' },
      },
      required: ['channel_id'],
    },
  },
  {
    name: 'poll_gate',
    description: 'Check whether a gate you requested has been resolved by the human. Returns the gate status and, if resolved, the action chosen.',
    inputSchema: {
      type: 'object',
      properties: {
        gate_id: { type: 'string', description: 'The gate_id returned by request_gate' },
      },
      required: ['gate_id'],
    },
  },
  {
    name: 'post_card',
    description: 'Upsert a structured card onto the Surface of an active Work. Use this to show plans, tables, lists, notes, drafts, or maps to the human alongside the chat.',
    inputSchema: {
      type: 'object',
      properties: {
        work_id:      { type: 'string', description: 'The active Work to attach the card to' },
        kind:         { type: 'string', enum: ['plan', 'table', 'list', 'map', 'draft', 'note'], description: 'Card type' },
        data:         { type: 'object', description: 'Card content — any JSON object (max 16 KB)' },
        item_id:      { type: 'string', description: 'Existing item ID to update. Omit to create a new card.' },
        base_version: { type: 'number', description: 'Expected current version for optimistic concurrency (required when updating an existing card).' },
      },
      required: ['work_id', 'kind', 'data'],
    },
  },
]

// ── GET /mcp ───────────────────────────────────────────────────────────────────

/**
 * Without SSE Accept: returns server metadata + Link headers for discovery.
 * With Accept: text/event-stream: opens a persistent SSE push stream.
 *   Requires Mcp-Session-Id. The token is re-validated on open and every 15 s.
 *   New channels are picked up automatically. Channel membership is checked
 *   before each event is delivered.
 */
export async function GET(req) {
  const accept = req.headers.get('accept') ?? ''

  if (!accept.includes('text/event-stream')) {
    // Unauthenticated discovery endpoint
    const origin = _origin(req)
    return Response.json(
      {
        server: 'devchitchat',
        version: '2.0.0',
        protocol: PROTOCOL_VERSION,
        mcp_endpoint: `${origin}/mcp`,
        _links: {
          oauth_authorization_server: { href: `${origin}/.well-known/oauth-authorization-server` },
          device_authorization:       { href: `${origin}/api/device` },
          token:                      { href: `${origin}/api/device/token` },
          approve:                    { href: `${origin}/auth/device` },
        },
      },
      {
        headers: {
          'Link': [
            `<${origin}/.well-known/oauth-authorization-server>; rel="oauth-authorization-server"`,
            `<${origin}/api/device>; rel="device-authorization"`,
            `<${origin}/api/device/token>; rel="token"`,
          ].join(', '),
          'Access-Control-Allow-Origin': '*',
        },
      }
    )
  }

  // SSE subscription — requires session with token re-validation
  const entry = _sessionEntry(req)
  if (entry instanceof Response) return entry
  const { bot, tokenId } = entry

  const enc = new TextEncoder()
  let eventSeq = 0
  let ctrl
  // channelId → unsubscribe function
  const subscribedChannels = new Map()

  function syncSubscriptions() {
    const channels = channelService.listChannels(bot.user_id, bot.roles)
    const liveIds = new Set(channels.map(c => c.channel_id))

    // Add newly joined channels
    for (const ch of channels) {
      if (subscribedChannels.has(ch.channel_id)) continue
      const unsubscribe = chatServer.subscribeChannelEvents(ch.channel_id, event => {
        if (!event.ok) return
        const method = EVENT_TO_NOTIFICATION[event.t]
        if (!method) return
        // Per-event membership check: skip if bot has left since the subscription was added
        if (!channelService.isMember(ch.channel_id, bot.user_id)) return

        const params = { channel_id: ch.channel_id, event: event.t, ...event.body }
        // Add structured sender to message events so live delivery matches read_messages
        if (event.t === 'msg.event' && event.body?.user_id) {
          params.sender = _buildSender(event.body.user_id, bot)
        }

        const id   = ++eventSeq
        const data = JSON.stringify({ jsonrpc: '2.0', method, params })
        try { ctrl.enqueue(enc.encode(`event: message\nid: ${id}\ndata: ${data}\n\n`)) }
        catch { /* stream already closed */ }
      })
      subscribedChannels.set(ch.channel_id, unsubscribe)
    }

    // Remove channels the bot has left
    for (const [channelId, unsubscribe] of subscribedChannels) {
      if (!liveIds.has(channelId)) {
        unsubscribe()
        subscribedChannels.delete(channelId)
      }
    }
  }

  function teardown() {
    clearInterval(keepAliveTimer)
    subscribedChannels.forEach(fn => fn())
    subscribedChannels.clear()
  }

  const stream = new ReadableStream({
    start(c) {
      ctrl = c
      syncSubscriptions()
    },
    cancel() { teardown() },
  })

  const keepAliveTimer = setInterval(() => {
    // Close stream if the token has been revoked or expired
    if (!botService.verifyToken({ tokenId })) {
      teardown()
      try { ctrl.close() } catch {}
      return
    }
    // Pick up new channels
    syncSubscriptions()
    // SSE comment keeps the connection alive through proxies
    try { ctrl.enqueue(enc.encode(': keepalive\n\n')) }
    catch { teardown() }
  }, KEEPALIVE_INTERVAL_MS)

  return new Response(stream, {
    headers: {
      'Content-Type':                'text/event-stream',
      'Cache-Control':               'no-cache',
      'Connection':                  'keep-alive',
      'Access-Control-Allow-Origin': '*',
    },
  })
}

// ── POST /mcp ──────────────────────────────────────────────────────────────────

export async function POST(req) {
  let body
  try { body = await req.json() }
  catch { return Response.json(_rpcError(null, -32700, 'Parse error'), { status: 400 }) }

  // Normalize to array for uniform handling; remember whether it was a batch
  const isBatch = Array.isArray(body)
  const rpcs    = isBatch ? body : [body]

  // Determine if this batch contains an initialize call
  const hasInit = rpcs.some(r => r?.method === 'initialize')

  // Auth: initialize uses Bearer token; everything else uses session
  let bot, tokenId
  if (hasInit) {
    const authResult = await _authBot(req)
    if (!authResult) return _unauthorized(req)
    ;({ bot, tokenId } = authResult)
  } else {
    const entry = _sessionEntry(req)
    if (entry instanceof Response) return entry
    ;({ bot, tokenId } = entry)
  }

  // Pure-notification batches (no id on any message) → 202, no body
  if (!rpcs.some(r => r?.id != null)) {
    return new Response(null, { status: 202 })
  }

  // Dispatch each request (skip bare notifications that have no id)
  const results = await Promise.all(
    rpcs.map(async rpc => {
      if (!rpc || rpc.jsonrpc !== '2.0' || !rpc.method) {
        return _rpcError(rpc?.id ?? null, -32600, 'Invalid Request')
      }
      // Notifications (method with no id) don't get a response
      if (rpc.id == null && rpc.method.startsWith('notifications/')) return null

      try {
        const result = await _dispatch(rpc.method, rpc.params ?? {}, bot)
        return { jsonrpc: '2.0', id: rpc.id ?? null, result }
      } catch (err) {
        const code = err.code === 'NOT_FOUND'                             ? -32602
                   : err.code === 'FORBIDDEN'                             ? -32001
                   : err.code === 'BAD_REQUEST' || err.code === 'INVALID' ? -32602
                   : -32603
        return _rpcError(rpc.id ?? null, code, err.message)
      }
    })
  )

  const responses = results.filter(Boolean)
  const responseBody = isBatch ? responses : responses[0]

  // Build response headers
  const headers = { 'Access-Control-Allow-Origin': '*' }
  if (hasInit) {
    // Create a session so the client can drop the Bearer token for future calls
    const sessionId = randomBytes(16).toString('hex')
    _touchSession(sessionId, bot, tokenId)
    headers['Mcp-Session-Id'] = sessionId
  } else {
    const sid = req.headers.get('mcp-session-id')
    if (sid) headers['Mcp-Session-Id'] = sid
  }

  return Response.json(responseBody, { headers })
}

// ── DELETE /mcp ────────────────────────────────────────────────────────────────

export async function DELETE(req) {
  const entry = _sessionEntry(req)
  if (entry instanceof Response) return entry
  const sid = req.headers.get('mcp-session-id')
  sessions.delete(sid)
  return new Response(null, { status: 200 })
}

// ── Dispatcher ─────────────────────────────────────────────────────────────────

async function _dispatch(method, params, bot) {
  switch (method) {
    case 'ping':
      return {}

    case 'initialize':
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities:    { tools: {}, logging: {} },
        serverInfo:      { name: 'devchitchat', version: '2.0.0' },
      }

    case 'notifications/initialized':
      return null

    case 'tools/list':
      return { tools: TOOLS }

    case 'tools/call':
      return _callTool(params.name, params.arguments ?? {}, bot)

    default:
      throw Object.assign(new Error(`Method not found: ${method}`), { code: 'NOT_FOUND' })
  }
}

// ── Tool implementations ───────────────────────────────────────────────────────

function _callTool(name, args, bot) {
  switch (name) {
    case 'whoami':             return _whoami(bot)
    case 'list_channels':      return _listChannels(bot)
    case 'send_message':       return _sendMessage(args, bot)
    case 'read_messages':      return _readMessages(args, bot)
    case 'open_work':          return _openWork(args, bot)
    case 'append_step':        return _appendStep(args, bot)
    case 'close_work':         return _closeWork(args, bot)
    case 'request_gate':       return _requestGate(args, bot)
    case 'list_surface_items': return _listSurfaceItems(args, bot)
    case 'poll_gate':          return _pollGate(args, bot)
    case 'post_card':          return _postCard(args, bot)
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: 'NOT_FOUND' })
  }
}

function _listChannels(bot) {
  const channels = channelService.listChannels(bot.user_id, bot.roles)
  return _text(channels.map(c => `${c.channel_id}  #${c.name}  (${c.kind})`).join('\n') || '(no channels)')
}

function _sendMessage(args, bot) {
  const { channel_id, text } = args
  if (!channel_id || !text?.trim()) throw Object.assign(new Error('channel_id and text are required'), { code: 'INVALID' })
  const trimmed = text.trim()
  const result = messageService.sendMessage({ channelId: channel_id, userId: bot.user_id, text: trimmed })
  chatServer.deliverMessage({ channelId: channel_id, userId: bot.user_id, displayName: bot.display_name, result, text: trimmed })
  return _text(`Message sent (msg_id: ${result.msg_id})`)
}

function _readMessages(args, bot) {
  const { channel_id, limit = 20, after_seq, before_seq } = args
  if (!channel_id) throw Object.assign(new Error('channel_id is required'), { code: 'INVALID' })
  const cap = Math.min(limit, 50)

  let messages, has_more
  if (after_seq != null) {
    ;({ messages } = messageService.listMessages({ channelId: channel_id, userId: bot.user_id, afterSeq: after_seq, limit: cap }))
    has_more = messages.length === cap
  } else if (before_seq != null) {
    ;({ messages, has_more } = messageService.listMessagesBefore({ channelId: channel_id, userId: bot.user_id, beforeSeq: before_seq, limit: cap }))
  } else {
    ;({ messages } = messageService.listLatestMessages({ channelId: channel_id, userId: bot.user_id, limit: cap }))
    has_more = messages.length === cap
  }

  const oldest_seq = messages.length ? messages[0].seq                      : null
  const newest_seq = messages.length ? messages[messages.length - 1].seq    : null

  const result = {
    messages: messages.map(m => ({
      msg_id: m.msg_id,
      seq:    m.seq,
      ts:     new Date(m.ts).toISOString(),
      text:   m.text,
      sender: _buildSender(m.user_id, bot),
      ...(m.parent_msg_id               ? { parent_msg_id: m.parent_msg_id }   : {}),
      ...(m.attachments?.length         ? { attachments:   m.attachments }     : {}),
      ...(m.reactions?.length           ? { reactions:     m.reactions }       : {}),
      ...(m.card                        ? { card:          m.card }            : {}),
    })),
    has_more:    has_more ?? false,
    oldest_seq,
    newest_seq,
  }

  return _text(JSON.stringify(result, null, 2))
}

function _openWork(args, bot) {
  const { channel_id, title } = args
  if (!channel_id || !title?.trim()) throw Object.assign(new Error('channel_id and title are required'), { code: 'INVALID' })
  if (!channelService.isMember(channel_id, bot.user_id)) {
    throw Object.assign(new Error('Not a member of channel'), { code: 'FORBIDDEN' })
  }
  const work = workService.openWork({ channelId: channel_id, ownerUserId: bot.user_id, title: title.trim() })
  chatServer.publishChannelEvent(channel_id, {
    t: 'work.opened', ok: true,
    body: { work_id: work.work_id, channel_id, title: work.title, owner_user_id: work.owner_user_id, status: work.status, created_at: work.created_at },
  })
  return _text(`Work opened (work_id: ${work.work_id}, title: "${work.title}")`)
}

function _appendStep(args, bot) {
  const { work_id, action, summary } = args
  if (!work_id || !summary?.trim()) throw Object.assign(new Error('work_id and summary are required'), { code: 'INVALID' })
  const work = workService.getWork({ workId: work_id })  // throws NOT_FOUND if absent
  if (!channelService.isMember(work.channel_id, bot.user_id)) {
    throw Object.assign(new Error('Not a member of channel'), { code: 'FORBIDDEN' })
  }
  const step = workService.appendStep({ workId: work_id, actorId: bot.user_id, action: action ?? 'action', summary: summary.trim() })
  chatServer.publishChannelEvent(work.channel_id, {
    t: 'work.step_recorded', ok: true,
    body: { work_id, seq: step.seq, actor_id: step.actor_id, action: step.action, summary: step.summary, refs: step.refs, at: step.at },
  })
  return _text(`Step recorded (seq: ${step.seq})`)
}

function _closeWork(args, bot) {
  const { work_id, status, summary } = args
  if (!work_id || !status) throw Object.assign(new Error('work_id and status are required'), { code: 'INVALID' })
  const closed = workService.closeWork({ workId: work_id, closingUserId: bot.user_id, status, summary: summary ?? null })
  chatServer.publishChannelEvent(closed.channel_id, {
    t: 'work.closed', ok: true,
    body: { work_id, channel_id: closed.channel_id, status: closed.status, closed_at: closed.closed_at },
  })
  return _text(`Work closed (status: ${closed.status})`)
}

function _requestGate(args, bot) {
  const { work_id, question, actions } = args
  if (!work_id || !question?.trim()) throw Object.assign(new Error('work_id and question are required'), { code: 'INVALID' })
  const resolvedActions = actions ?? ['approve', 'reject']
  const { gateId, work } = workService.requestGate({ workId: work_id, ownerUserId: bot.user_id, question: question.trim(), actions: resolvedActions })
  chatServer.publishChannelEvent(work.channel_id, {
    t: 'work.gate_requested', ok: true,
    body: { work_id, channel_id: work.channel_id, gate_id: gateId, question: question.trim(), actions: resolvedActions },
  })
  const gateItem = workService.getSurface({ channelId: work.channel_id }).find(i => i.item_id === gateId)
  if (gateItem) {
    chatServer.publishChannelEvent(work.channel_id, {
      t: 'surface.item_upserted', ok: true,
      body: { item_id: gateId, channel_id: work.channel_id, work_id, kind: 'gate', data: gateItem.data, version: gateItem.version, updated_at: gateItem.updated_at, actor_id: bot.user_id },
    })
  }
  return _text(`Gate requested (gate_id: ${gateId}). Waiting for human approval in the Surface panel.`)
}

function _listSurfaceItems(args, bot) {
  const { channel_id } = args
  if (!channel_id) throw Object.assign(new Error('channel_id is required'), { code: 'INVALID' })
  if (!channelService.isMember(channel_id, bot.user_id)) {
    throw Object.assign(new Error('Not a member of channel'), { code: 'FORBIDDEN' })
  }
  const items = workService.getSurface({ channelId: channel_id })
  if (!items.length) return _text('(no surface items)')
  return _text(items.map(i => `${i.item_id}  kind=${i.kind}  v${i.version}\n${JSON.stringify(i.data, null, 2)}`).join('\n\n'))
}

function _pollGate(args, bot) {
  const { gate_id } = args
  if (!gate_id) throw Object.assign(new Error('gate_id is required'), { code: 'INVALID' })

  const item = workService.getItem({ itemId: gate_id })
  if (!item || item.kind !== 'gate') throw Object.assign(new Error('Gate not found'), { code: 'NOT_FOUND' })

  // Return NOT_FOUND for non-members: same response as for a missing gate,
  // so callers cannot infer whether a gate exists from the error alone.
  if (!channelService.isMember(item.channel_id, bot.user_id)) {
    throw Object.assign(new Error('Gate not found'), { code: 'NOT_FOUND' })
  }

  const d = item.data
  if (d.status === 'pending') {
    return _text(`Gate ${gate_id}: pending — the human has not yet responded.\nQuestion: ${d.question}\nAvailable actions: ${d.actions.join(', ')}`)
  }
  return _text(`Gate ${gate_id}: resolved\nAction chosen: ${d.resolved_action}\nResolved by: ${d.resolved_by}\nResolved at: ${new Date(d.resolved_at).toISOString()}`)
}

function _postCard(args, bot) {
  const { work_id, kind, data, item_id = null, base_version = null } = args
  if (!work_id || !kind || !data) throw Object.assign(new Error('work_id, kind, and data are required'), { code: 'INVALID' })

  // Resolve the work to get its channel, then verify membership
  const work = workService.getWork({ workId: work_id })  // throws NOT_FOUND if absent
  if (!channelService.isMember(work.channel_id, bot.user_id)) {
    throw Object.assign(new Error('Not a member of channel'), { code: 'FORBIDDEN' })
  }

  const item = workService.upsertItem({
    workId:      work_id,
    itemId:      item_id,
    kind,
    data,
    baseVersion: base_version,
    actorId:     bot.user_id,
  })

  chatServer.publishChannelEvent(work.channel_id, {
    t: 'surface.item_upserted', ok: true,
    body: { item_id: item.item_id, channel_id: item.channel_id, work_id, kind: item.kind, data: JSON.parse(item.data_json), version: item.version, updated_at: item.updated_at, actor_id: bot.user_id },
  })

  return _text(`Card posted (item_id: ${item.item_id}, kind: ${item.kind}, version: ${item.version})`)
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Resolve session from Mcp-Session-Id header and verify the Bearer token.
 *
 * Both credentials are required on every POST, GET SSE, and DELETE:
 *   - Mcp-Session-Id  → identifies the session
 *   - Authorization: Bearer <token>  → proves ownership of the session
 *
 * The Bearer token must hash to the same tokenId that was used to create
 * the session. This means a session ID alone (e.g. from a log) cannot be
 * used to impersonate the bot.
 *
 * Returns the session entry { bot, tokenId } or a Response error.
 */
function _sessionEntry(req) {
  const sid = req.headers.get('mcp-session-id')
  if (!sid) return Response.json(_rpcError(null, -32000, 'Missing Mcp-Session-Id'), { status: 400 })

  const entry = _getSession(sid)
  if (!entry) return Response.json(_rpcError(null, -32000, 'Unknown or expired session — send initialize to start a new session'), { status: 404 })

  // Require the Bearer token on every request (not just initialize)
  const header = req.headers.get('authorization') ?? ''
  const match  = header.match(/^Bearer\s+(.+)$/i)
  if (!match) return _unauthorized(req)

  // The token must hash to the tokenId that was used to create this session.
  // tokenIdFromPlainToken also checks revoked_at / expires_at, so a revoked
  // token returns null here and is refused on every subsequent request.
  // We do NOT delete the session on mismatch: a caller with only a session ID
  // could otherwise disconnect the bot by sending a wrong token, even though
  // they cannot act as it.
  const liveTokenId = botService.tokenIdFromPlainToken(match[1])
  if (!liveTokenId || liveTokenId !== entry.tokenId) {
    return Response.json(_rpcError(null, -32000, 'Token invalid or does not match session'), { status: 401 })
  }

  return entry
}

/** Extract bot + tokenId from Bearer token. Returns { bot, tokenId } or null. */
async function _authBot(req) {
  const header = req.headers.get('authorization') ?? ''
  const match  = header.match(/^Bearer\s+(.+)$/i)
  if (!match) return null
  try {
    const b = await botService.authenticateToken(match[1])
    if (!b) return null
    return {
      bot:     { user_id: b.userId, handle: b.handle, display_name: b.displayName, roles: b.roles, owner_user_id: b.ownerUserId ?? null },
      tokenId: b.tokenId,
    }
  } catch {
    return null
  }
}

function _unauthorized(req) {
  const origin = _origin(req)
  return Response.json(
    _rpcError(null, -32000, 'Unauthorized'),
    {
      status: 401,
      headers: {
        'WWW-Authenticate': `Bearer realm="${origin}", resource_metadata="${origin}/.well-known/oauth-authorization-server"`,
      },
    }
  )
}

function _whoami(bot) {
  const ownerUser = bot.owner_user_id ? auth.getUser(bot.owner_user_id) : null
  const result = {
    user_id:      bot.user_id,
    handle:       bot.handle,
    display_name: bot.display_name,
    kind:         _senderKind(bot.roles),
    owner: ownerUser
      ? { user_id: ownerUser.user_id, handle: ownerUser.handle, display_name: ownerUser.display_name }
      : null,
  }
  return _text(JSON.stringify(result, null, 2))
}

/**
 * Build a structured sender object for a given user_id.
 * is_owner is true when the sender is the human who owns the calling bot.
 */
function _buildSender(userId, bot) {
  const user = auth.getUser(userId)
  if (!user) return { user_id: userId, handle: null, display_name: null, kind: 'human', is_owner: false }
  return {
    user_id:      user.user_id,
    handle:       user.handle,
    display_name: user.display_name,
    kind:         _senderKind(user.roles),
    is_owner:     !!bot.owner_user_id && user.user_id === bot.owner_user_id,
  }
}

function _senderKind(roles = []) {
  if (roles.includes('helper')) return 'helper'
  if (roles.includes('bot'))    return 'bot'
  return 'human'
}

function _text(text) {
  return { content: [{ type: 'text', text: String(text) }] }
}

function _rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function _origin(req) {
  if (process.env.BASE_URL) return process.env.BASE_URL
  const u = new URL(req.url)
  return `${u.protocol}//${u.host}`
}
