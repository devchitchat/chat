import { ServiceError } from '../util/errors.js'
import { newId } from '../util/ids.js'
import { randomToken } from '../util/crypto.js'
import { renderMarkdown } from '../markdown.js'
import { AuthService } from '../services/AuthService.js'
import { ChannelService } from '../services/ChannelService.js'
import { MessageService } from '../services/MessageService.js'
import { DeliveryService } from '../services/DeliveryService.js'
import { NotificationService } from '../services/NotificationService.js'
import { SearchService } from '../services/SearchService.js'
import { PresenceService } from '../services/PresenceService.js'
import { SignalingService } from '../services/SignalingService.js'
import { BotService } from '../services/BotService.js'
import { parseMentions } from '../core/mentions.js'
import { SqliteAuthRepository } from '../adapters/SqliteAuthRepository.js'
import { SqliteChannelRepository } from '../adapters/SqliteChannelRepository.js'
import { SqliteMessageRepository } from '../adapters/SqliteMessageRepository.js'
import { SqliteDeliveryRepository } from '../adapters/SqliteDeliveryRepository.js'
import { SqliteSearchRepository } from '../adapters/SqliteSearchRepository.js'
import { SqliteSignalingRepository } from '../adapters/SqliteSignalingRepository.js'
import { handleHello, handleInviteRedeem, handleSignIn, handleSignOut, handleAdminInviteCreate, handleAdminInviteList, handleAdminInviteRevoke, handleAdminUserList, handleAdminUserSetRoles, handleAdminUserSetPassword, handleAdminUserSetDisplayName, handleAdminBotCreate, handleAdminBotList, handleAdminBotTokenCreate, handleAdminBotTokenRevoke, handleAdminBotSetChannels } from './handlers/authHandlers.js'
import { handleChannelList, handleChannelCreate, handleChannelUpdate, handleChannelDelete, handleChannelJoin, handleChannelLeave, handleChannelReorder, handleChannelAddMember, handleChannelRemoveMember, handleChannelListMembers, handleUserList, handleBotList, handleDmOpen, handleDmList, handleSessionEnd, handleUserAvatarSet } from './handlers/channelHandlers.js'
import { handleMsgSend, handleMsgList, handleMsgEdit, handleMsgDelete, handleThreadList, handleThreadChannelList, handleSearchQuery, handleSearchGlobal, handlePresenceSubscribe } from './handlers/messageHandlers.js'
import { handleDmSetSecretMode, handleDmSecret, handleUserPublicKeySet } from './handlers/secretHandlers.js'
import { handleRtcCallCreate, handleRtcJoin, handleRtcOffer, handleRtcAnswer, handleRtcIce, handleRtcStreamPublish, handleRtcStreamRemoved, handleRtcLeave, handleRtcEndCall } from './handlers/rtcHandlers.js'
import { handlePushSubscribe, handlePushUnsubscribe } from './handlers/pushHandlers.js'
import { handleReactionAdd, handleReactionRemove } from './handlers/reactionHandlers.js'
import { handleUsageReport } from './handlers/usageHandlers.js'
import { handleWorkOpen, handleWorkHelperCreate, handleWorkItemUpsert, handleWorkStep, handleWorkClose, handleSurfaceGet, handleWorkGet, handleWorkGateRequest, handleWorkGateResolve, handleWorkReplay } from './handlers/workHandlers.js'
import { WebPushService } from '../services/WebPushService.js'
import { SqlitePushRepository } from '../adapters/SqlitePushRepository.js'
import { SqliteReactionRepository } from '../adapters/SqliteReactionRepository.js'
import { ReactionService } from '../services/ReactionService.js'
import { SqliteTokenUsageRepository } from '../adapters/SqliteTokenUsageRepository.js'
import { TokenUsageService } from '../services/TokenUsageService.js'
import { SecretModeService } from '../services/SecretModeService.js'
import { SqlitePublicKeyRepository } from '../adapters/SqlitePublicKeyRepository.js'
import { WorkService } from '../services/WorkService.js'
import { SqliteWorkRepository } from '../adapters/SqliteWorkRepository.js'
import { SqliteSurfaceItemRepository } from '../adapters/SqliteSurfaceItemRepository.js'

/**
 * ChatServer — Bun native WebSocket implementation.
 *
 * Responsibilities:
 *   1. Composition root — instantiate repos and services
 *   2. WebSocket lifecycle — open, message, close
 *   3. Message routing — delegate to domain handler modules
 *   4. Shared helpers — sendWs, publish*, broadcast*, subscribeUserToChannel,
 *      sendDigest, dispatchMentions, getIceServers, attachUser
 *
 * Connection state lives in ws.data (set during upgrade):
 *   { connectionId, userId, sessionId, displayName, peerId, callId }
 *
 * Broadcasting uses Bun's topic pub/sub:
 *   ws.subscribe('channel:<id>')  — channel message delivery
 *   ws.subscribe('call:<id>')     — RTC signaling delivery
 *   ws.subscribe('user:<id>')     — direct user delivery
 *
 * The `websocket` property is passed directly to Bun.serve({ websocket }).
 */
export class ChatServer {
  #channelListeners = new Map()  // channelId → Set<callback>

  constructor({ db, logger }) {
    this.db = db
    this.logger = logger

    // ── Repositories ───────────────────────────────────────────────────────────
    const authRepo      = new SqliteAuthRepository({ db })
    const channelRepo   = new SqliteChannelRepository({ db })
    const searchRepo    = new SqliteSearchRepository({ db })
    const messageRepo   = new SqliteMessageRepository({ db })
    const deliveryRepo  = new SqliteDeliveryRepository({ db })
    const pushRepo      = new SqlitePushRepository({ db })
    const reactionRepo  = new SqliteReactionRepository({ db })

    // ── Services ───────────────────────────────────────────────────────────────
    this.auth             = new AuthService({ authRepo, sessionTtlMs: Number(process.env.SESSION_TTL_MS ?? 30 * 24 * 60 * 60 * 1000) })
    this.channelService   = new ChannelService({ channelRepo })
    this.searchService    = new SearchService({ searchRepo })
    this.reactionService  = new ReactionService({ reactionRepo, channelService: this.channelService })
    this.messageService   = new MessageService({ messageRepo, channelService: this.channelService, searchService: this.searchService, reactionService: this.reactionService })
    this.deliveryService  = new DeliveryService({ deliveryRepo })
    this.notificationService = new NotificationService({ deliveryService: this.deliveryService, authService: this.auth })
    this.presenceService  = new PresenceService()
    this.signalingService = new SignalingService({ signalingRepo: new SqliteSignalingRepository({ db }) })
    this.botService          = new BotService({ authService: this.auth, authRepo, channelRepo })
    this.tokenUsageService   = new TokenUsageService({ tokenUsageRepo: new SqliteTokenUsageRepository({ db }) })
    this.secretModeService   = new SecretModeService({
      channelRepo,
      messageRepo,
      publicKeyRepo: new SqlitePublicKeyRepository({ db }),
    })
    this.workService = new WorkService({
      workRepo:        new SqliteWorkRepository({ db }),
      surfaceItemRepo: new SqliteSurfaceItemRepository({ db }),
      messageService:  null,  // set below after messageService is wired
    })
    // Give WorkService access to MessageService for milestone chat messages
    this.workService.messageService = this.messageService
    // Give WorkService access to BotService for helper creation and token revocation
    this.workService.botService = this.botService
    this.pushService      = new WebPushService({
      vapidPublicKey:  process.env.VAPID_PUBLIC_KEY  ?? null,
      vapidPrivateKey: process.env.VAPID_PRIVATE_KEY ?? null,
      vapidSubject:    process.env.VAPID_SUBJECT     ?? null,
      pushRepo,
    })
    this.pushRepo = pushRepo

    // ── Connection state ───────────────────────────────────────────────────────
    this.connections    = new Map()  // connectionId → ws
    this.peerConnections = new Map() // peerId → connectionId

    this.signalingService.onEvent(event => this.#handleSignalingEvent(event))

    // Reaper: close Works that have passed their expires_at every 60 seconds
    this._reaperInterval = setInterval(() => this.workService.reapExpiredWorks(), 60_000)

    this.#ensureBootstrap()

    // Expose as a plain object for Bun.serve({ websocket })
    this.websocket = {
      open:    (ws)       => this.#open(ws),
      message: (ws, data) => this.#message(ws, data),
      close:   (ws)       => this.#close(ws),
    }
  }

  /** Public API — send a payload to every authenticated connected client */
  broadcastToAll(payload) {
    this.#broadcastToAll(payload)
  }

  /**
   * Publish a just-sent message to channel subscribers, notify sidebar,
   * advance delivery tracking, and dispatch any @mentions.
   * Called by both the WS msg.send handler and the MCP send_message tool
   * so that live delivery happens regardless of which transport sent the message.
   */
  deliverMessage({ channelId, userId, displayName, result, text }) {
    const channel = this.channelService.getChannel(channelId)
    const renderedText = text?.trim() ? renderMarkdown(text).html : ''
    const eventBody = {
      msg_id:            result.msg_id,
      channel_id:        channelId,
      channel_kind:      channel?.kind ?? null,
      seq:               result.seq,
      user_id:           userId,
      user_display_name: displayName,
      ts:                result.ts,
      text,
      rendered_text:     renderedText,
      priority:          result.priority,
      attachments:       result.attachments ?? [],
      parent_msg_id:     result.parent_msg_id ?? null,
      ...(result.card ? { card: result.card } : {}),
    }

    this.#publishChannel(channelId, { t: 'msg.event', ok: true, body: eventBody })

    if (!result.parent_msg_id) {
      this.notifyChannelActivity({ channelId, senderId: userId, msgId: result.msg_id, seq: result.seq, ts: result.ts })
    }

    if (result.parent_msg_id) {
      this.#publishChannel(channelId, {
        t: 'thread.reply_event', ok: true,
        body: { parent_msg_id: result.parent_msg_id, channel_id: channelId, reply: eventBody },
      })
    }

    this.deliveryService.advance({ channelId, userId, afterSeq: result.seq })
    this.#dispatchMentions({ channelId, senderId: userId, text, msgId: result.msg_id, seq: result.seq, priority: result.priority })
  }

  /** Publish an event payload to a channel's subscribers (WS clients + MCP SSE streams). */
  publishChannelEvent(channelId, payload) {
    this.#publishChannel(channelId, payload)
  }

  /**
   * A new top-level message was posted: send a content-free `channel.activity` notice
   * to every active member except the sender, on their `user:<id>` topic, so any of
   * their open clients can mark the channel unread in the sidebar.
   */
  notifyChannelActivity({ channelId, senderId, msgId, seq, ts }) {
    const body = { channel_id: channelId, msg_id: msgId, seq, user_id: senderId, ts }
    const payload = JSON.stringify({ v: 1, server_ts: Date.now(), t: 'channel.activity', ok: true, body })
    for (const m of this.channelService.listChannelMembers(channelId)) {
      if (m.user_id === senderId) continue
      this.server?.publish(`user:${m.user_id}`, payload)
    }
  }

  // ── Bun WebSocket lifecycle ────────────────────────────────────────────────

  #open(ws) {
    const connectionId = newId('conn')
    const userId       = ws.data?.userId      ?? null
    const sessionId    = ws.data?.sessionId   ?? null
    const displayName  = ws.data?.displayName ?? null
    ws.data = { connectionId, userId, sessionId, displayName, peerId: null, callId: null, roles: [], tokenScope: null, tokenWorkId: null }
    if (userId) {
      ws.subscribe(`user:${userId}`)
      this.presenceService.addConnection(connectionId, userId)
    }
    this.connections.set(connectionId, ws)
  }

  async #message(ws, data) {
    let msg
    try {
      msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data))
    } catch {
      this.#sendWs(ws, { t: 'error', ok: false, body: { code: 'BAD_REQUEST', message: 'Invalid JSON' } })
      return
    }

    if (!this.#isValidEnvelope(msg)) {
      this.#sendWs(ws, { t: 'error', ok: false, reply_to: msg?.id, body: { code: 'BAD_REQUEST', message: 'Invalid message envelope' } })
      return
    }

    const isAuthed = !!ws.data.userId
    if (!isAuthed && !['hello', 'auth.invite_redeem', 'auth.signin'].includes(msg.t)) {
      this.#sendWs(ws, { t: 'error', ok: false, reply_to: msg.id, body: { code: 'AUTH_REQUIRED', message: 'Authenticate first' } })
      return
    }

    // Scope guard: scoped helper tokens may only send work-surface frames
    if (ws.data.tokenScope) {
      const SCOPED_ALLOWED = new Set(['hello', 'work.item_upsert', 'work.step', 'work.close', 'work.get', 'surface.get'])
      if (!SCOPED_ALLOWED.has(msg.t)) {
        this.#sendWs(ws, { t: 'error', ok: false, reply_to: msg.id, body: { code: 'FORBIDDEN', message: 'Scoped tokens may only send work surface frames' } })
        return
      }
    }

    try {
      await this.#route(ws, msg)
    } catch (err) {
      if (err instanceof ServiceError) {
        this.#sendWs(ws, { t: 'error', ok: false, reply_to: msg.id, body: { code: err.code, message: err.message } })
      } else {
        this.logger.error('ws.handle_error', { error: err?.message })
        this.#sendWs(ws, { t: 'error', ok: false, reply_to: msg.id, body: { code: 'INTERNAL', message: 'Internal error' } })
      }
    }
  }

  #close(ws) {
    const { connectionId, userId, peerId, callId } = ws.data
    if (peerId && callId) {
      this.peerConnections.delete(peerId)
      const result = this.signalingService.leaveCall({ callId, peerId })
      if (result.removed) {
        this.#publishCall(callId, { t: 'rtc.peer_event', ok: true, body: { call_id: callId, kind: 'leave', peer: { peer_id: peerId, user_id: userId } } })
      }
      if (result.ended && result.room_id) {
        this.#publishChannel(result.room_id, { t: 'rtc.call_end', ok: true, body: { call_id: callId, channel_id: result.room_id } })
        this.#publishCallState(result.room_id, null, [])
      } else if (result.removed && result.room_id) {
        const call = this.signalingService.getCall(callId)
        this.#publishCallState(result.room_id, callId, call ? Array.from(call.peers.values()) : [])
      }
    }
    if (userId) this.presenceService.removeConnection(connectionId, userId)
    this.connections.delete(connectionId)
  }

  // ── Message router ─────────────────────────────────────────────────────────

  async #route(ws, msg) {
    const ctx = this.#ctx()
    switch (msg.t) {
      // Auth
      case 'hello':                      return handleHello(ws, msg, ctx)
      case 'auth.invite_redeem':         return handleInviteRedeem(ws, msg, ctx)
      case 'auth.signin':                return handleSignIn(ws, msg, ctx)
      case 'auth.signout':               return handleSignOut(ws, msg, ctx)
      // Admin — invites
      case 'admin.invite_create':        return handleAdminInviteCreate(ws, msg, ctx)
      case 'admin.invite_list':          return handleAdminInviteList(ws, msg, ctx)
      case 'admin.invite_revoke':        return handleAdminInviteRevoke(ws, msg, ctx)
      // Admin — users
      case 'admin.user_list':            return handleAdminUserList(ws, msg, ctx)
      case 'admin.user_set_roles':       return handleAdminUserSetRoles(ws, msg, ctx)
      case 'admin.user_set_password':    return handleAdminUserSetPassword(ws, msg, ctx)
      case 'admin.user_set_display_name': return handleAdminUserSetDisplayName(ws, msg, ctx)
      // Admin — bots
      case 'admin.bot_create':           return handleAdminBotCreate(ws, msg, ctx)
      case 'admin.bot_list':             return handleAdminBotList(ws, msg, ctx)
      case 'admin.bot_token_create':     return handleAdminBotTokenCreate(ws, msg, ctx)
      case 'admin.bot_token_revoke':     return handleAdminBotTokenRevoke(ws, msg, ctx)
      case 'admin.bot_set_channels':     return handleAdminBotSetChannels(ws, msg, ctx)
      // Channels
      case 'channel.list':               return handleChannelList(ws, msg, ctx)
      case 'channel.create':             return handleChannelCreate(ws, msg, ctx)
      case 'channel.update':             return handleChannelUpdate(ws, msg, ctx)
      case 'channel.delete':             return handleChannelDelete(ws, msg, ctx)
      case 'channel.reorder':            return handleChannelReorder(ws, msg, ctx)
      case 'channel.join':               return handleChannelJoin(ws, msg, ctx)
      case 'channel.leave':              return handleChannelLeave(ws, msg, ctx)
      case 'channel.add_member':         return handleChannelAddMember(ws, msg, ctx)
      case 'channel.remove_member':      return handleChannelRemoveMember(ws, msg, ctx)
      case 'channel.list_members':       return handleChannelListMembers(ws, msg, ctx)
      case 'session.end':                return handleSessionEnd(ws, msg, ctx)
      // Users & DMs
      case 'user.list':                  return handleUserList(ws, msg, ctx)
      case 'bot.list':                   return handleBotList(ws, msg, ctx)
      case 'user.avatar.set':            return handleUserAvatarSet(ws, msg, ctx)
      case 'dm.open':                    return handleDmOpen(ws, msg, ctx)
      case 'dm.list':                    return handleDmList(ws, msg, ctx)
      case 'dm.set_secret_mode':         return handleDmSetSecretMode(ws, msg, ctx)
      case 'dm.secret':                  return handleDmSecret(ws, msg, ctx)
      case 'user.public_key_set':        return handleUserPublicKeySet(ws, msg, ctx)
      // Messages
      case 'msg.send':                   return handleMsgSend(ws, msg, ctx)
      case 'msg.edit':                   return handleMsgEdit(ws, msg, ctx)
      case 'msg.delete':                 return handleMsgDelete(ws, msg, ctx)
      case 'msg.list':                   return handleMsgList(ws, msg, ctx)
      case 'thread.list':                return handleThreadList(ws, msg, ctx)
      case 'thread.channel_list':        return handleThreadChannelList(ws, msg, ctx)
      case 'search.query':               return handleSearchQuery(ws, msg, ctx)
      case 'search.global_query':        return handleSearchGlobal(ws, msg, ctx)
      case 'presence.subscribe':         return handlePresenceSubscribe(ws, msg, ctx)
      // RTC
      case 'rtc.call_create':            return handleRtcCallCreate(ws, msg, ctx)
      case 'rtc.join':                   return handleRtcJoin(ws, msg, ctx)
      case 'rtc.offer':                  return handleRtcOffer(ws, msg, ctx)
      case 'rtc.answer':                 return handleRtcAnswer(ws, msg, ctx)
      case 'rtc.ice':                    return handleRtcIce(ws, msg, ctx)
      case 'rtc.stream_publish':         return handleRtcStreamPublish(ws, msg, ctx)
      case 'rtc.stream_removed':         return handleRtcStreamRemoved(ws, msg, ctx)
      case 'rtc.leave':                  return handleRtcLeave(ws, msg, ctx)
      case 'rtc.end_call':               return handleRtcEndCall(ws, msg, ctx)
      // Web Push
      case 'push.subscribe':             return handlePushSubscribe(ws, msg, ctx)
      case 'push.unsubscribe':           return handlePushUnsubscribe(ws, msg, ctx)
      // Reactions
      case 'reaction.add':               return handleReactionAdd(ws, msg, ctx)
      case 'reaction.remove':            return handleReactionRemove(ws, msg, ctx)
      // Usage reporting
      case 'usage.report':               return handleUsageReport(ws, msg, ctx)
      // Work surface
      case 'work.open':                  return handleWorkOpen(ws, msg, ctx)
      case 'work.helper_create':         return handleWorkHelperCreate(ws, msg, ctx)
      case 'work.item_upsert':           return handleWorkItemUpsert(ws, msg, ctx)
      case 'work.step':                  return handleWorkStep(ws, msg, ctx)
      case 'work.close':                 return handleWorkClose(ws, msg, ctx)
      case 'surface.get':                return handleSurfaceGet(ws, msg, ctx)
      case 'work.get':                   return handleWorkGet(ws, msg, ctx)
      case 'work.gate_request':          return handleWorkGateRequest(ws, msg, ctx)
      case 'work.gate_resolve':          return handleWorkGateResolve(ws, msg, ctx)
      case 'work.replay':                return handleWorkReplay(ws, msg, ctx)
      default:
        this.#sendWs(ws, { t: 'error', ok: false, reply_to: msg.id, body: { code: 'BAD_REQUEST', message: 'Unknown message type' } })
    }
  }

  // ── Shared context passed to all handlers ──────────────────────────────────

  #ctx() {
    const self = this
    return {
      // Services
      auth:                this.auth,
      channelService:      this.channelService,
      messageService:      this.messageService,
      deliveryService:     this.deliveryService,
      searchService:       this.searchService,
      presenceService:     this.presenceService,
      signalingService:    this.signalingService,
      notificationService: this.notificationService,
      botService:          this.botService,
      pushService:         this.pushService,
      pushRepo:            this.pushRepo,
      reactionService:     this.reactionService,
      tokenUsageService:   this.tokenUsageService,
      secretModeService:   this.secretModeService,
      workService:         this.workService,
      // Connection state (mutable references)
      connections:         this.connections,
      peerConnections:     this.peerConnections,
      get server()         { return self.server },
      // Bound helpers
      sendWs:                    (ws, p)            => this.#sendWs(ws, p),
      publishChannel:            (channelId, p)     => this.#publishChannel(channelId, p),
      publishCall:               (callId, p)        => this.#publishCall(callId, p),
      publishCallState:          (chId, callId, ps) => this.#publishCallState(chId, callId, ps),
      broadcastToAll:            (p)                 => this.broadcastToAll(p),
      broadcastToChannelAudience:(chId, p, ex)      => this.#broadcastToChannelAudience(chId, p, ex),
      collectChannelAudience:    (chId, ex)         => this.#collectChannelAudience(chId, ex),
      subscribeUserToChannel:    (userId, chId)     => this.#subscribeUserToChannel(userId, chId),
      unsubscribeUserFromChannel:(userId, chId)     => this.#unsubscribeUserFromChannel(userId, chId),
      sendDigest:                (ws, uid, ts)      => this.#sendDigest(ws, uid, ts),
      dispatchMentions:          (args)             => this.#dispatchMentions(args),
      notifyChannelActivity:     (args)             => this.notifyChannelActivity(args),
      deliverMessage:            (args)             => this.deliverMessage(args),
      publishChannelEvent:       (chId, p)          => this.publishChannelEvent(chId, p),
      getIceServers:             ()                 => this.#getIceServers(),
      attachUser:                (ws, user, sid)    => this.#attachUser(ws, user, sid),
    }
  }

  // ── Signaling event (SignalingService emitter → specific peer) ─────────────

  #handleSignalingEvent(event) {
    const toPeerId = event.body?.to_peer_id
    if (!toPeerId) return
    const connectionId = this.peerConnections.get(toPeerId)
    if (!connectionId) return
    const ws = this.connections.get(connectionId)
    if (ws) this.#sendWs(ws, event)
  }

  // ── Notification helpers ───────────────────────────────────────────────────

  #sendDigest(ws, userId, lastSeenAt) {
    try {
      const digest = this.notificationService.buildDigest(userId, lastSeenAt)
      if (digest.channels.length > 0 || digest.dms.length > 0) {
        this.#sendWs(ws, { t: 'notification.digest', ok: true, body: digest })
      }
    } catch { /* digest is best-effort */ }
  }

  #dispatchMentions({ channelId, senderId, text, msgId, seq, priority = 'normal' }) {
    // For public channels any user on the instance is mentionable (they can see the channel).
    // For private channels only explicit members can be mentioned.
    const channel = this.channelService.getChannel(channelId)
    let candidates
    if (channel?.visibility === 'private' || channel?.kind === 'dm') {
      const rawMembers = this.channelService.listChannelMembers(channelId)
      candidates = rawMembers
        .filter(m => m.user_id !== senderId)
        .map(m => {
          const u = this.auth.getUser(m.user_id)
          return u ? { user_id: u.user_id, handle: u.handle } : null
        })
        .filter(Boolean)
    } else {
      const memberIds = new Set(
        this.channelService.listChannelMembers(channelId).map(m => m.user_id)
      )
      candidates = this.auth.listUsersBasic()
        .filter(u => u.user_id !== senderId)
        .filter(u => !u.roles.includes('bot') || memberIds.has(u.user_id))
        .map(u => ({ user_id: u.user_id, handle: u.handle }))
    }

    const sender = this.auth.getUser(senderId)
    const mentioned = parseMentions(text, candidates)
    for (const { user_id } of mentioned) {
      this.deliveryService.advanceMention({ channelId, userId: user_id, mentionSeq: seq, priority })
      const ts = Date.now()
      this.server?.publish(`user:${user_id}`, JSON.stringify({
        v: 1, server_ts: ts, t: 'notification.mention', ok: true,
        body: {
          channel_id: channelId,
          channel_name: channel?.name ?? channelId,
          msg_id: msgId,
          seq,
          from_user_id: senderId,
          from_user: sender ? { user_id: sender.user_id, handle: sender.handle, display_name: sender.display_name } : null,
          ts,
          priority,
        }
      }))
      if (this.pushService.isConfigured()) {
        this.pushService.sendToUser({
          userId:    user_id,
          title:     `@${sender?.handle ?? 'someone'} mentioned you`,
          body:      text.slice(0, 120),
          url:       `/channels/${channelId}`,
          channelId,
        }).catch(err => this.logger.error('push.send_error', { error: err?.message }))
      }
    }
  }

  // ── Broadcasting helpers ───────────────────────────────────────────────────

  /**
   * Subscribe to channel events (e.g. from MCP SSE connections).
   * Returns an unsubscribe function.
   */
  subscribeChannelEvents(channelId, callback) {
    if (!this.#channelListeners.has(channelId)) {
      this.#channelListeners.set(channelId, new Set())
    }
    this.#channelListeners.get(channelId).add(callback)
    return () => this.#channelListeners.get(channelId)?.delete(callback)
  }

  #publishChannel(channelId, payload) {
    this.server?.publish(`channel:${channelId}`, JSON.stringify(payload))
    this.#channelListeners.get(channelId)?.forEach(cb => cb(payload))
  }

  #publishCall(callId, payload) {
    this.server?.publish(`call:${callId}`, JSON.stringify(payload))
  }

  #publishCallState(channelId, callId, peers) {
    this.#publishChannel(channelId, {
      t: 'rtc.call_state', ok: true,
      body: { channel_id: channelId, call_id: callId, count: peers.length, users: peers.map(p => ({ user_id: p.user_id })) }
    })
  }

  #collectChannelAudience(channelId, excludeWs = null) {
    const audience = []
    const rolesCache = new Map()
    for (const [, ws] of this.connections) {
      if (!ws.data.userId || ws === excludeWs) continue
      if (!rolesCache.has(ws.data.userId)) {
        rolesCache.set(ws.data.userId, this.auth.getUser(ws.data.userId)?.roles || [])
      }
      if (this.channelService.canAccessChannel(channelId, ws.data.userId, rolesCache.get(ws.data.userId))) {
        audience.push(ws)
      }
    }
    return audience
  }

  #broadcastToAll(payload) {
    for (const [, ws] of this.connections) {
      if (ws.data.userId) this.#sendWs(ws, payload)
    }
  }

  #broadcastToChannelAudience(channelId, payload, excludeWs = null) {
    const rolesCache = new Map()
    for (const [, ws] of this.connections) {
      if (!ws.data.userId || ws === excludeWs) continue
      if (!rolesCache.has(ws.data.userId)) {
        rolesCache.set(ws.data.userId, this.auth.getUser(ws.data.userId)?.roles || [])
      }
      if (this.channelService.canAccessChannel(channelId, ws.data.userId, rolesCache.get(ws.data.userId))) {
        this.#sendWs(ws, payload)
      }
    }
  }

  #subscribeUserToChannel(userId, channelId) {
    const topic = `channel:${channelId}`
    for (const [, conn] of this.connections) {
      if (conn.data.userId === userId) conn.subscribe(topic)
    }
  }

  #unsubscribeUserFromChannel(userId, channelId) {
    const topic = `channel:${channelId}`
    for (const [, conn] of this.connections) {
      if (conn.data.userId === userId) conn.unsubscribe(topic)
    }
  }

  // ── Utilities ──────────────────────────────────────────────────────────────

  #sendWs(ws, payload) {
    try {
      ws.send(JSON.stringify({ v: 1, server_ts: Date.now(), ...payload }))
    } catch { /* ws may be closing */ }
  }

  #attachUser(ws, user, sessionId) {
    const alreadyAttached = ws.data.userId === user.user_id
    ws.data.userId      = user.user_id
    ws.data.sessionId   = sessionId
    ws.data.displayName = user.display_name
    ws.data.roles       = user.roles ?? []
    if (!alreadyAttached) {
      ws.subscribe(`user:${user.user_id}`)
      this.presenceService.addConnection(ws.data.connectionId, user.user_id)
    }
  }

  #isValidEnvelope(msg) {
    return msg && msg.v === 1 && typeof msg.t === 'string' && typeof msg.id === 'string' && typeof msg.ts === 'number' && typeof msg.body === 'object'
  }

  #getIceServers() {
    const servers = [{ urls: process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302' }]
    if (process.env.TURN_URLS) {
      servers.push({ urls: process.env.TURN_URLS, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL })
    }
    return servers
  }

  #ensureBootstrap() {
    if (this.auth.getUserCount() > 0) return
    const token = process.env.BOOTSTRAP_TOKEN || randomToken(18)
    this.auth.bootstrapToken = token
    this.logger.info('auth.bootstrap_ready', { bootstrap_code: token })
  }

  /** Called by index.js after Bun.serve() returns, so publish works */
  attachServer(server) {
    this.server = server
  }
}
