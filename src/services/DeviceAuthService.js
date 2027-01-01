/**
 * DeviceAuthService — RFC 8628 Device Authorization Flow.
 *
 * Lets a headless agent (Dot, Claude, etc.) get a bot token by having
 * a signed-in user approve the request in the browser.
 *
 * Flow:
 *   1. Agent calls createRequest()         → gets device_code + user_code + URL
 *   2. Agent opens verification_uri        → user approves in browser
 *   3. Browser calls approveRequest()      → creates bot user + token
 *   4. Agent polls pollToken(device_code)  → receives bot_token on approval
 *
 * Token lifetime note:
 *   The plain token is stored in _pendingTokens (in-memory Map) rather than
 *   on the repo row. SQLite returns a fresh object on every query, so storing
 *   the token on the row object would lose it immediately. The Map bridges the
 *   gap between approveRequest() and pollToken(). The token is deleted from
 *   the Map after the first successful poll (shown once).
 */
import { randomBytes } from 'node:crypto'
import { randomToken } from '../util/crypto.js'
import { ServiceError } from '../util/errors.js'

const DEFAULT_TTL_MS  = 5 * 60 * 1000   // 5 minutes
const DEFAULT_INTERVAL = 5               // seconds between polls

export class DeviceAuthService {
  #pendingTokens = new Map()  // deviceCode → plainToken (cleared after first poll)

  constructor({ deviceAuthRepo, botService, baseUrl, nowFn = () => Date.now(), ttlMs = DEFAULT_TTL_MS }) {
    this.deviceAuthRepo = deviceAuthRepo
    this.botService     = botService
    this.baseUrl        = baseUrl
    this.nowFn          = nowFn
    this.ttlMs          = ttlMs
  }

  /**
   * Initiate a new device auth request.
   * Returns the payload the agent needs to start the flow.
   */
  createRequest({ clientName }) {
    const name = clientName?.trim()
    if (!name) throw new ServiceError('BAD_REQUEST', 'clientName is required')

    const now        = this.nowFn()
    const deviceCode = randomToken(32)
    const userCode   = _generateUserCode()

    this.deviceAuthRepo.insert({
      deviceCode,
      userCode,
      clientName: name,
      createdAt:  now,
      expiresAt:  now + this.ttlMs,
    })

    return {
      device_code:      deviceCode,
      user_code:        userCode,
      verification_uri: `${this.baseUrl}/auth/device`,
      expires_in:       Math.floor(this.ttlMs / 1000),
      interval:         DEFAULT_INTERVAL,
    }
  }

  /**
   * Look up a request by its short user_code.
   * Returns null if not found or expired.
   */
  getByUserCode({ userCode }) {
    const req = this.deviceAuthRepo.findByUserCode({ userCode: userCode?.toUpperCase() })
    if (!req) return null
    if (this.nowFn() > req.expires_at) return null
    return req
  }

  /**
   * Approve a device auth request.
   * Creates a bot user via BotService._provisionBot (which also auto-joins
   * public channels), marks the request approved, and stashes the plain token
   * in the in-memory map for pollToken() to return once.
   */
  approveRequest({ userCode, approvingUserId }) {
    const req    = this._requirePendingByUserCode(userCode)
    const handle = _slugify(req.client_name) + '-' + _shortId()

    const { userId, tokenId, token } = this.botService._provisionBot({
      handle,
      displayName:  req.client_name,
      label:        `device auth — ${req.client_name}`,
      ownerUserId:  approvingUserId,
    })

    this.deviceAuthRepo.approve({
      deviceCode: req.device_code,
      approvedBy: approvingUserId,
      tokenId,
    })

    // Keep plain token in memory — SQLite row objects are ephemeral
    this.#pendingTokens.set(req.device_code, token)

    return { handle, userId, tokenId, token }
  }

  /**
   * Deny a device auth request.
   */
  denyRequest({ userCode }) {
    const req = this._requirePendingByUserCode(userCode)
    this.deviceAuthRepo.deny({ deviceCode: req.device_code })
  }

  /**
   * Poll for the result of a device auth request.
   * Returns { status, bot_token? }.
   * The token is returned exactly once then removed from memory.
   */
  pollToken({ deviceCode }) {
    const req = this.deviceAuthRepo.findByDeviceCode({ deviceCode })

    if (!req) return { status: 'expired' }
    if (this.nowFn() > req.expires_at && !req.token_id) return { status: 'expired' }

    this.deviceAuthRepo.updateLastPollAt({ deviceCode, now: this.nowFn() })

    if (req.denied)   return { status: 'denied' }
    if (req.token_id) {
      const token = this.#pendingTokens.get(deviceCode)
      this.#pendingTokens.delete(deviceCode)
      return { status: 'approved', bot_token: token }
    }
    return { status: 'pending' }
  }

  // ── Internals ────────────────────────────────────────────────────────────────

  _requirePendingByUserCode(userCode) {
    const req = this.getByUserCode({ userCode })
    if (!req)         throw new ServiceError('NOT_FOUND', 'Device auth request not found or expired')
    if (req.denied)   throw new ServiceError('BAD_REQUEST', 'Request has already been denied')
    if (req.token_id) throw new ServiceError('BAD_REQUEST', 'Request has already been approved')
    return req
  }
}

// ── Module-level helpers ───────────────────────────────────────────────────────

/** Generates a user-friendly code like ABCD-1234 */
function _generateUserCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'  // no I, O, 0, 1 (ambiguous)
  const pick = () => Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('')
  return `${pick()}-${pick()}`
}

/** Converts "My Dot Agent" → "my-dot-agent" */
function _slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24)
}

/** 4-char random suffix for uniqueness */
function _shortId() {
  return randomBytes(2).toString('hex')
}
