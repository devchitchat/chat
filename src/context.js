/**
 * Service context singleton.
 *
 * index97 imports page handlers dynamically. ES modules are singletons,
 * so any handler that imports from this file gets the same live references
 * that were wired up in index.js at startup.
 *
 * Usage in a page handler:
 *   import { auth, channelService, messageService } from '../../src/context.js'
 */

export let auth = null
export let channelService = null
export let messageService = null
export let deliveryService = null
export let searchService = null
export let presenceService = null
export let signalingService = null
export let userSettingsService = null
export let botService = null
export let uploadService = null
export let reactionService = null
export let tokenUsageService = null
export let secretModeService = null
export let workService = null
export let deviceAuthService = null
export let chatServer = null
export let logger = null

export function init(services) {
  auth = services.auth
  channelService = services.channelService
  messageService = services.messageService
  deliveryService = services.deliveryService
  searchService = services.searchService
  presenceService = services.presenceService
  signalingService = services.signalingService
  userSettingsService = services.userSettingsService
  botService = services.botService
  uploadService = services.uploadService
  reactionService = services.reactionService
  tokenUsageService = services.tokenUsageService ?? null
  secretModeService = services.secretModeService ?? null
  workService       = services.workService       ?? null
  deviceAuthService = services.deviceAuthService ?? null
  chatServer = services.chatServer ?? null
  logger = services.logger
}

/**
 * Parse session token from a request's cookie header.
 * Returns { session, user } or null if unauthenticated.
 */
export function sessionFromRequest(req) {
  const cookie = req.headers.get('cookie') || ''
  const match = cookie.match(/(?:^|;\s*)session=([^;]+)/)
  if (!match) return null
  return auth.validateSession(decodeURIComponent(match[1]))
}

/**
 * Authenticate a bot via an Authorization: Bearer <token> header.
 * Returns { user_id, handle, displayName, roles } or null if not authenticated.
 */
export async function botUserFromRequest(req) {
  const authHeader = req.headers.get('authorization') ?? ''
  const match = authHeader.match(/^Bearer\s+(.+)$/i)
  if (!match) return null
  try {
    const bot = await botService.authenticateToken(match[1])
    if (!bot) return null
    // Normalize to the same shape as session.user so callers use user_id consistently.
    return { user_id: bot.userId, handle: bot.handle, displayName: bot.displayName, roles: bot.roles }
  } catch {
    return null
  }
}

/**
 * Build a Set-Cookie header string for a session token.
 */
export function sessionCookie(token, { maxAgeSec = 30 * 24 * 60 * 60, clear = false } = {}) {
  if (clear) return 'session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'
  return `session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`
}
