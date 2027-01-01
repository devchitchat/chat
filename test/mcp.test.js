/**
 * Integration tests for /mcp — MCP Streamable HTTP Transport
 *
 * Covers:
 *   1. Token re-validation on every POST, GET, and DELETE
 *   2. Session ID alone is insufficient — Bearer token must also be sent and match
 *   3. SSE keep-alive + stream closure on token revocation
 *   4. Notification method namespace (notifications/devchitchat/*)
 *   5. Dynamic channel subscriptions: per-event membership check
 *   6. list_surface_items and poll_gate enforce channel membership
 */
import { test, expect, describe, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { initDb } from '../src/db/initDb.js'
import { runMigrations } from '../src/db/runMigrations.js'
import { createLogger } from '../src/util/logger.js'
import { ChatServer } from '../src/ws/ChatServer.js'
import { createServer } from '@devchitchat/index97'
import { init as initContext } from '../src/context.js'
import { join } from 'node:path'

let server

afterEach(() => { server?.stop(); server = null })

async function startServer() {
  const db = new Database(':memory:')
  initDb(db)
  await runMigrations(db)
  const logger = createLogger()
  const chat = new ChatServer({ db, logger })

  // Set a fixed bootstrap token so tests can create the first admin user
  chat.auth.bootstrapToken = 'test-bootstrap'

  initContext({
    db, logger,
    auth:            chat.auth,
    channelService:  chat.channelService,
    messageService:  chat.messageService,
    deliveryService: chat.deliveryService,
    searchService:   chat.searchService,
    presenceService: chat.presenceService,
    signalingService:chat.signalingService,
    botService:      chat.botService,
    workService:     chat.workService,
    chatServer:      chat,
  })

  server = await createServer({
    pagesDir: join(import.meta.dir, '../pages'),
    port: 0,
    dev: false,
    routes: {
      '/ws': (req, srv) => {
        // Parse session cookie so authenticated users can send WS messages in tests
        const cookie = req.headers.get('cookie') ?? ''
        const match  = cookie.match(/(?:^|;\s*)session=([^;]+)/)
        const session = match ? chat.auth.validateSession(decodeURIComponent(match[1])) : null
        if (srv.upgrade(req, {
          data: session
            ? { userId: session.user.user_id, sessionId: session.session_id, displayName: session.user.display_name }
            : {}
        })) return
        return new Response('upgrade required', { status: 426 })
      }
    },
    websocket: chat.websocket,
  })

  chat.attachServer(server)
  return { server, chat, db }
}

/** POST initialize with a bot token. Returns { res, sessionId }. */
async function mcpInit(port, token) {
  const res = await fetch(`http://localhost:${port}/mcp`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
    body:    JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1' } },
    }),
  })
  return { res, sessionId: res.headers.get('mcp-session-id') }
}

/**
 * POST any method with an existing session.
 * Both Mcp-Session-Id and Authorization: Bearer are required.
 */
async function mcpPost(port, sessionId, token, body) {
  return fetch(`http://localhost:${port}/mcp`, {
    method:  'POST',
    headers: {
      'Content-Type':   'application/json',
      'Mcp-Session-Id': sessionId,
      'Authorization':  `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
}

/** DELETE a session. Both Mcp-Session-Id and Authorization: Bearer are required. */
async function mcpDelete(port, sessionId, token) {
  return fetch(`http://localhost:${port}/mcp`, {
    method:  'DELETE',
    headers: { 'Mcp-Session-Id': sessionId, 'Authorization': `Bearer ${token}` },
  })
}

/** Open GET /mcp SSE stream. Both Mcp-Session-Id and Authorization: Bearer are required. */
function mcpSSE(port, sessionId, token, signal) {
  return fetch(`http://localhost:${port}/mcp`, {
    signal,
    headers: {
      'Accept':         'text/event-stream',
      'Mcp-Session-Id': sessionId,
      'Authorization':  `Bearer ${token}`,
    },
  })
}

// ── Token re-validation ───────────────────────────────────────────────────────

describe('/mcp token re-validation', () => {
  test('POST with valid session and token succeeds', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot1', displayName: 'Bot 1' })
    const { sessionId } = await mcpInit(server.port, token)
    expect(sessionId).toBeTruthy()

    const res = await mcpPost(server.port, sessionId, token, { jsonrpc: '2.0', id: 2, method: 'ping', params: {} })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.result).toEqual({})
  })

  test('POST with session ID but no Bearer token returns 401', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-nb', displayName: 'NoBearer' })
    const { sessionId } = await mcpInit(server.port, token)

    // Send without Authorization header
    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId },
      body:    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }),
    })
    expect(res.status).toBe(401)
  })

  test('POST with session ID and wrong Bearer token returns 401', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-wt', displayName: 'WrongToken' })
    const { token: otherToken } = chat.botService._provisionBot({ handle: 'bot-other', displayName: 'Other' })
    const { sessionId } = await mcpInit(server.port, token)

    // Send the OTHER bot's token — same session but wrong owner
    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      method:  'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sessionId,
        'Authorization': `Bearer ${otherToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }),
    })
    expect(res.status).toBe(401)
  })

  test('POST returns 401 when session token is revoked', async () => {
    const { server, chat } = await startServer()
    const { token, tokenId } = chat.botService._provisionBot({ handle: 'bot2', displayName: 'Bot 2' })
    const { sessionId } = await mcpInit(server.port, token)

    // Revoke the token
    chat.botService.authRepo.revokeBotToken({ tokenId, now: Date.now() })

    const res = await mcpPost(server.port, sessionId, token, { jsonrpc: '2.0', id: 2, method: 'ping', params: {} })
    expect(res.status).toBe(401)
  })

  test('GET SSE with session ID but no Bearer token returns 401', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-sse-nb', displayName: 'SSENoBearer' })
    const { sessionId } = await mcpInit(server.port, token)

    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      headers: { 'Accept': 'text/event-stream', 'Mcp-Session-Id': sessionId },
    })
    expect(res.status).toBe(401)
  })

  test('GET SSE returns 401 when session token is revoked', async () => {
    const { server, chat } = await startServer()
    const { token, tokenId } = chat.botService._provisionBot({ handle: 'bot3', displayName: 'Bot 3' })
    const { sessionId } = await mcpInit(server.port, token)

    // Revoke the token
    chat.botService.authRepo.revokeBotToken({ tokenId, now: Date.now() })

    const res = await mcpSSE(server.port, sessionId, token)
    expect(res.status).toBe(401)
  })

  test('DELETE with session ID but no Bearer token returns 401', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-del-nb', displayName: 'DelNoBearer' })
    const { sessionId } = await mcpInit(server.port, token)

    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId },
    })
    expect(res.status).toBe(401)
  })

  test('DELETE returns 401 when session token is revoked', async () => {
    const { server, chat } = await startServer()
    const { token, tokenId } = chat.botService._provisionBot({ handle: 'bot4', displayName: 'Bot 4' })
    const { sessionId } = await mcpInit(server.port, token)

    chat.botService.authRepo.revokeBotToken({ tokenId, now: Date.now() })

    const res = await mcpDelete(server.port, sessionId, token)
    expect(res.status).toBe(401)
  })

  test('POST without Mcp-Session-Id returns 400', async () => {
    const { server } = await startServer()
    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
    })
    expect(res.status).toBe(400)
  })

  test('GET SSE without Mcp-Session-Id returns 400', async () => {
    const { server } = await startServer()
    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      headers: { 'Accept': 'text/event-stream' },
    })
    expect(res.status).toBe(400)
  })

  test('POST without Bearer token for initialize returns 401', async () => {
    const { server } = await startServer()
    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(res.status).toBe(401)
  })
})

// ── Session lifecycle ─────────────────────────────────────────────────────────

describe('/mcp session lifecycle', () => {
  test('initialize returns a session ID in response header', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-s1', displayName: 'S1' })
    const { res, sessionId } = await mcpInit(server.port, token)
    expect(res.status).toBe(200)
    expect(sessionId).toBeTruthy()
    expect(sessionId).toHaveLength(32)
  })

  test('DELETE removes session; subsequent POST returns 404', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-s2', displayName: 'S2' })
    const { sessionId } = await mcpInit(server.port, token)

    const del = await mcpDelete(server.port, sessionId, token)
    expect(del.status).toBe(200)

    const post = await mcpPost(server.port, sessionId, token, { jsonrpc: '2.0', id: 2, method: 'ping', params: {} })
    expect(post.status).toBe(404)
  })

  test('initialize response contains protocolVersion', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-s3', displayName: 'S3' })
    const { res } = await mcpInit(server.port, token)
    const body = await res.json()
    expect(body.result?.protocolVersion).toBe('2025-03-26')
  })
})

// ── Discovery ─────────────────────────────────────────────────────────────────

describe('/mcp discovery', () => {
  test('GET without Accept SSE returns server metadata JSON', async () => {
    const { server } = await startServer()
    const res = await fetch(`http://localhost:${server.port}/mcp`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    const body = await res.json()
    expect(body.server).toBe('devchitchat')
    expect(body.protocol).toBe('2025-03-26')
    expect(body._links?.oauth_authorization_server).toBeTruthy()
  })

  test('GET without Accept SSE includes Link header', async () => {
    const { server } = await startServer()
    const res = await fetch(`http://localhost:${server.port}/mcp`)
    const link = res.headers.get('link')
    expect(link).toContain('oauth-authorization-server')
    expect(link).toContain('device-authorization')
  })
})

// ── Channel membership guards ─────────────────────────────────────────────────

describe('/mcp channel membership guards', () => {
  test('list_surface_items returns forbidden when bot is not a channel member', async () => {
    const { server, chat } = await startServer()
    const { user } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'owner1', display_name: 'Owner1' },
      password: 'secret',
    })
    // Private channel — bot is NOT added
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'private-surface', visibility: 'private',
      createdByUserId: user.user_id,
    })

    const { token } = chat.botService._provisionBot({ handle: 'surfacebot', displayName: 'SurfaceBot' })
    const { sessionId } = await mcpInit(server.port, token)

    const res = await mcpPost(server.port, sessionId, token, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'list_surface_items', arguments: { channel_id: channel.channel_id } },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    // JSON-RPC errors are still 200 at the HTTP level; check the RPC error
    expect(body.error?.code).toBe(-32001)
    expect(body.error?.message).toContain('Not a member')
  })

  test('poll_gate returns not-found when bot is not a member of the gate channel', async () => {
    const { server, chat } = await startServer()
    const { user: owner } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'owner2', display_name: 'Owner2' },
      password: 'secret',
    })

    // Public channel — owner bot opens work and requests gate
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'gate-channel', visibility: 'public',
      createdByUserId: owner.user_id,
    })
    const { token: ownerToken } = chat.botService._provisionBot({ handle: 'gatebotowner', displayName: 'GateBotOwner' })
    const ownerBotUser = chat.botService.authRepo.findUserByHandle({ handle: 'gatebotowner' })
    // ownerBot auto-joined the public channel via _provisionBot

    const work = chat.workService.openWork({
      channelId: channel.channel_id, ownerUserId: ownerBotUser.user_id, title: 'test work',
    })
    const { gateId } = chat.workService.requestGate({
      workId: work.work_id, ownerUserId: ownerBotUser.user_id, question: 'Proceed?',
    })

    // A different bot that is NOT a member of the channel tries to poll the gate
    const { token: spyToken } = chat.botService._provisionBot({ handle: 'spybot', displayName: 'SpyBot' })
    // Remove spybot from the public channel (it was auto-joined by _provisionBot)
    const spyBotUser = chat.botService.authRepo.findUserByHandle({ handle: 'spybot' })
    chat.channelService.channelRepo.setMemberLeft({
      channelId: channel.channel_id, userId: spyBotUser.user_id, now: Date.now(),
    })

    const { sessionId: spySessionId } = await mcpInit(server.port, spyToken)

    const res = await mcpPost(server.port, spySessionId, spyToken, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'poll_gate', arguments: { gate_id: gateId } },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    // Returns NOT_FOUND (-32602), same as for a made-up gate ID, so the caller
    // cannot tell whether the gate exists at all
    expect(body.error?.code).toBe(-32602)
    expect(body.error?.message).toBe('Gate not found')
  })

  test('list_surface_items succeeds when bot is a member', async () => {
    const { server, chat } = await startServer()
    // Public channel — bot auto-joins
    const { user } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'owner3', display_name: 'Owner3' },
      password: 'secret',
    })
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'public-surface', visibility: 'public',
      createdByUserId: user.user_id,
    })
    const { token } = chat.botService._provisionBot({ handle: 'memberbot', displayName: 'MemberBot' })
    const { sessionId } = await mcpInit(server.port, token)

    const res = await mcpPost(server.port, sessionId, token, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'list_surface_items', arguments: { channel_id: channel.channel_id } },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    // No error — returns "(no surface items)" text
    expect(body.result?.content?.[0]?.text).toContain('no surface items')
  })

  test('open_work returns forbidden when bot is not a channel member', async () => {
    const { server, chat } = await startServer()
    const { user } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'owner4', display_name: 'Owner4' },
      password: 'secret',
    })
    // Private channel — bot is NOT added
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'private-work', visibility: 'private',
      createdByUserId: user.user_id,
    })
    const { token } = chat.botService._provisionBot({ handle: 'nonmemberbot', displayName: 'NonMember' })
    const { sessionId } = await mcpInit(server.port, token)

    const res = await mcpPost(server.port, sessionId, token, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'open_work', arguments: { channel_id: channel.channel_id, title: 'test' } },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.error?.code).toBe(-32001)
    expect(body.error?.message).toContain('Not a member')
  })

  test('post_card returns forbidden when bot is not a channel member', async () => {
    const { server, chat } = await startServer()
    const { user } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'owner5', display_name: 'Owner5' },
      password: 'secret',
    })
    // Public channel — owner bot opens work
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'card-channel', visibility: 'public',
      createdByUserId: user.user_id,
    })
    const { token: ownerToken } = chat.botService._provisionBot({ handle: 'cardowner', displayName: 'CardOwner' })
    const ownerUser = chat.botService.authRepo.findUserByHandle({ handle: 'cardowner' })
    const work = chat.workService.openWork({
      channelId: channel.channel_id, ownerUserId: ownerUser.user_id, title: 'card work',
    })

    // Spy bot: auto-joined the public channel, then removed
    const { token: spyToken } = chat.botService._provisionBot({ handle: 'cardspy', displayName: 'CardSpy' })
    const spyUser = chat.botService.authRepo.findUserByHandle({ handle: 'cardspy' })
    chat.channelService.channelRepo.setMemberLeft({
      channelId: channel.channel_id, userId: spyUser.user_id, now: Date.now(),
    })

    const { sessionId: spySession } = await mcpInit(server.port, spyToken)
    const res = await mcpPost(server.port, spySession, spyToken, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'post_card', arguments: { work_id: work.work_id, kind: 'note', data: { text: 'spy note' } } },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.error?.code).toBe(-32001)
    expect(body.error?.message).toContain('Not a member')
  })
})

// ── SSE stream ────────────────────────────────────────────────────────────────

describe('/mcp SSE stream', () => {
  test('GET SSE opens an event stream', async () => {
    const { server, chat } = await startServer()
    const { token } = chat.botService._provisionBot({ handle: 'bot-sse1', displayName: 'SSE1' })
    const { sessionId } = await mcpInit(server.port, token)

    const ctrl = new AbortController()
    const res = await mcpSSE(server.port, sessionId, token, ctrl.signal)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    ctrl.abort()
  })

  test('SSE delivers notifications/devchitchat/message for new messages', async () => {
    const { server, chat } = await startServer()

    // Create a public channel
    const { user } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'alice', display_name: 'Alice' },
      password: 'secret',
    })
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'general', visibility: 'public',
      createdByUserId: user.user_id,
    })

    // Provision bot (auto-joins public channels)
    const { token } = chat.botService._provisionBot({ handle: 'msgbot', displayName: 'MsgBot' })
    const { sessionId } = await mcpInit(server.port, token)

    // Open SSE stream
    const ctrl = new AbortController()
    const sseRes = await mcpSSE(server.port, sessionId, token, ctrl.signal)
    expect(sseRes.status).toBe(200)

    const reader  = sseRes.body.getReader()
    const decoder = new TextDecoder()

    // Let subscription register before sending the message
    await Bun.sleep(20)

    // Connect bot via WebSocket and send a message to trigger the channel publish
    const wsBot = new WebSocket(`ws://localhost:${server.port}/ws`)
    await new Promise((resolve, reject) => {
      wsBot.addEventListener('open', resolve)
      wsBot.addEventListener('error', reject)
    })

    // Hello with bot token
    const helloReply = new Promise(resolve => wsBot.addEventListener('message', e => resolve(JSON.parse(e.data))))
    wsBot.send(JSON.stringify({ v: 1, t: 'hello', id: 'h1', ts: Date.now(), body: { resume: { bot_token: token } } }))
    const hello = await helloReply
    expect(hello.ok).toBe(true)

    // Send a message via WS (triggers #publishChannel)
    wsBot.send(JSON.stringify({
      v: 1, t: 'msg.send', id: 'm1', ts: Date.now(),
      body: { channel_id: channel.channel_id, text: 'hello from test' },
    }))

    // Read SSE events until we get a data event (with 2s timeout)
    let buffer = ''
    const eventText = await Promise.race([
      (async () => {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value)
          if (buffer.includes('"method"')) return buffer
        }
        return buffer
      })(),
      Bun.sleep(2000).then(() => { throw new Error('SSE event timeout — no event received in 2s') }),
    ])

    ctrl.abort()
    wsBot.close()

    // Parse the SSE data line
    const dataMatch = eventText.match(/^data: (.+)$/m)
    expect(dataMatch).toBeTruthy()
    const notification = JSON.parse(dataMatch[1])
    expect(notification.method).toBe('notifications/devchitchat/message')
    expect(notification.params.channel_id).toBe(channel.channel_id)
  })

  test('SSE delivers notifications/devchitchat/message when bot sends via MCP send_message tool', async () => {
    // The key regression: send_message must call chatServer.deliverMessage so the
    // SSE stream receives msg.event — not just save it to the database.
    const { server, chat } = await startServer()

    const { user } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'alice-mcp', display_name: 'AliceMcp' },
      password: 'secret',
    })
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'mcp-send', visibility: 'public',
      createdByUserId: user.user_id,
    })

    // Provision bot (auto-joins public channels)
    const { token } = chat.botService._provisionBot({ handle: 'sendbot', displayName: 'SendBot' })
    const { sessionId } = await mcpInit(server.port, token)

    // Open SSE stream before sending the message
    const ctrl = new AbortController()
    const sseRes = await mcpSSE(server.port, sessionId, token, ctrl.signal)
    expect(sseRes.status).toBe(200)

    const reader  = sseRes.body.getReader()
    const decoder = new TextDecoder()

    // Let subscription register
    await Bun.sleep(20)

    // Send message via MCP tool (not WS)
    await mcpPost(server.port, sessionId, token, {
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'send_message', arguments: { channel_id: channel.channel_id, text: 'hello via mcp' } },
    })

    // Read SSE events until a data event arrives (2s timeout)
    let buffer = ''
    const eventText = await Promise.race([
      (async () => {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value)
          if (buffer.includes('"method"')) return buffer
        }
        return buffer
      })(),
      Bun.sleep(2000).then(() => { throw new Error('SSE event timeout — MCP send_message did not trigger live delivery') }),
    ])

    ctrl.abort()

    const dataMatch = eventText.match(/^data: (.+)$/m)
    expect(dataMatch).toBeTruthy()
    const notification = JSON.parse(dataMatch[1])
    expect(notification.method).toBe('notifications/devchitchat/message')
    expect(notification.params.channel_id).toBe(channel.channel_id)
    expect(notification.params.text).toBe('hello via mcp')
  })

  test('SSE does not deliver events to bot after it leaves channel', async () => {
    // Per-event membership check: bot leaves a private channel between subscribe and event
    // fire. A human user (alice2) sends the message so the channel event fires, but the
    // SSE callback should drop it because the bot is no longer a member.
    // Public channels auto-rejoin on msg.send, so we use a private channel here.
    const { server, chat } = await startServer()

    // Create alice2 with password so she can authenticate via auth.signin WS message
    const { user: alice } = await chat.auth.redeemInvite({
      inviteToken: 'test-bootstrap',
      profile: { handle: 'alice2', display_name: 'Alice2' },
      password: 'secret2',
    })

    // Private channel — both alice2 and leavebot are members
    const channel = chat.channelService.createChannel({
      kind: 'text', name: 'private-ch', visibility: 'private',
      createdByUserId: alice.user_id,
    })
    const { token } = chat.botService._provisionBot({ handle: 'leavebot', displayName: 'LeaveBot' })
    const leavebotUser = chat.botService.authRepo.findUserByHandle({ handle: 'leavebot' })
    chat.channelService.channelRepo.upsertMembership({
      channelId: channel.channel_id, userId: leavebotUser.user_id, role: 'member', now: Date.now(),
    })

    const { sessionId } = await mcpInit(server.port, token)

    // Open SSE stream — bot is subscribed to the private channel
    const ctrl = new AbortController()
    const sseRes = await mcpSSE(server.port, sessionId, token, ctrl.signal)
    expect(sseRes.status).toBe(200)

    const reader  = sseRes.body.getReader()
    const decoder = new TextDecoder()
    await Bun.sleep(20)

    // Bot leaves the private channel
    chat.channelService.channelRepo.setMemberLeft({
      channelId: channel.channel_id, userId: leavebotUser.user_id, now: Date.now(),
    })

    // Alice2 authenticates over WS via auth.signin (no cookie needed) and sends a message
    // so publishChannel fires — the SSE per-event check should drop it
    const wsAlice = new WebSocket(`ws://localhost:${server.port}/ws`)
    await new Promise(resolve => wsAlice.addEventListener('open', resolve))

    // Sign in as alice2
    const signinReply = new Promise(resolve => wsAlice.addEventListener('message', e => {
      const m = JSON.parse(e.data)
      if (m.t === 'auth.session' || m.t === 'error') resolve(m)
    }))
    wsAlice.send(JSON.stringify({ v: 1, t: 'auth.signin', id: 's1', ts: Date.now(), body: { handle: 'alice2', password: 'secret2' } }))
    const signInResult = await signinReply
    expect(signInResult.ok).toBe(true)

    // Send a message as alice2 → publishChannel fires for the private channel
    wsAlice.send(JSON.stringify({
      v: 1, t: 'msg.send', id: 'm2', ts: Date.now(),
      body: { channel_id: channel.channel_id, text: 'should not arrive to bot' },
    }))

    // Wait 300 ms — if the event were delivered it would arrive well within that window
    await Bun.sleep(300)

    // Read any buffered bytes without blocking
    let buffer = ''
    await Promise.race([
      reader.read().then(({ value }) => { if (value) buffer += decoder.decode(value) }),
      Bun.sleep(50),
    ])

    ctrl.abort()
    wsAlice.close()

    // No data event should have been delivered to the bot's SSE stream
    expect(buffer).not.toContain('"method"')
  })
})
