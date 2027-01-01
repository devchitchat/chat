import { runTransaction } from '../db/transaction.js'

export class SqliteAuthRepository {
  constructor({ db }) {
    this.db = db
  }

  // ── Invites ────────────────────────────────────────────────────────────────

  insertInvite({ inviteId, tokenHash, createdByUserId, now, expiresAt, maxUses, note, initialRolesJson }) {
    this.db.prepare(
      `INSERT INTO invites (invite_id, token_hash, created_by_user_id, created_at, expires_at, max_uses, uses, note, initial_roles_json)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(inviteId, tokenHash, createdByUserId, now, expiresAt, maxUses, note, initialRolesJson)
  }

  findInviteByTokenHash({ tokenHash }) {
    return this.db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(tokenHash) ?? null
  }

  listInvites() {
    return this.db.prepare(`
      SELECT i.*, u.handle AS created_by_handle
      FROM invites i
      LEFT JOIN users u ON u.user_id = i.created_by_user_id
      ORDER BY i.created_at DESC
    `).all()
  }

  deleteInvite({ inviteId }) {
    this.db.prepare('DELETE FROM invites WHERE invite_id = ?').run(inviteId)
  }

  /** Atomically: increment invite uses + insert user + insert session */
  registerUser({ inviteId, userId, handle, displayName, rolesJson, passwordHash, now, sessionId, sessionTokenHash, sessionExpiresAt }) {
    runTransaction(this.db, () => {
      this.db.prepare(
        `INSERT INTO users (user_id, handle, display_name, roles_json, password_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(userId, handle, displayName, rolesJson, passwordHash, now)
      this.db.prepare(
        `UPDATE invites SET uses = uses + 1, redeemed_by_user_id = ? WHERE invite_id = ?`
      ).run(userId, inviteId)
      this.db.prepare(
        `INSERT INTO sessions (session_id, user_id, token_hash, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(sessionId, userId, sessionTokenHash, now, sessionExpiresAt, now)
    })
  }

  /** Atomically: insert user + insert session (bootstrap — no invite to redeem) */
  registerBootstrapUser({ userId, handle, displayName, rolesJson, passwordHash, now, sessionId, sessionTokenHash, sessionExpiresAt }) {
    runTransaction(this.db, () => {
      this.db.prepare(
        `INSERT INTO users (user_id, handle, display_name, roles_json, password_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(userId, handle, displayName, rolesJson, passwordHash, now)
      this.db.prepare(
        `INSERT INTO sessions (session_id, user_id, token_hash, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(sessionId, userId, sessionTokenHash, now, sessionExpiresAt, now)
    })
  }

  // ── Users ──────────────────────────────────────────────────────────────────

  findUserByHandle({ handle }) {
    return this.db.prepare(
      'SELECT user_id, handle, display_name, roles_json, password_hash FROM users WHERE handle = ?'
    ).get(handle) ?? null
  }

  findUserById({ userId }) {
    return this.db.prepare(
      'SELECT user_id, handle, display_name, roles_json, avatar_initials, avatar_color, avatar_url, owner_user_id FROM users WHERE user_id = ?'
    ).get(userId) ?? null
  }

  listUsers() {
    return this.db.prepare(
      `SELECT user_id, handle, display_name, roles_json, created_at, avatar_initials, avatar_color, avatar_url FROM users ORDER BY created_at ASC`
    ).all()
  }

  listBotUserIds() {
    return this.db.prepare(
      `SELECT user_id FROM users WHERE roles_json LIKE '%"bot"%' AND roles_json NOT LIKE '%"helper"%'`
    ).all().map(r => r.user_id)
  }

  updateUserRoles({ userId, rolesJson }) {
    this.db.prepare('UPDATE users SET roles_json = ? WHERE user_id = ?').run(rolesJson, userId)
  }

  updateUserPassword({ userId, passwordHash }) {
    this.db.prepare('UPDATE users SET password_hash = ? WHERE user_id = ?').run(passwordHash, userId)
  }

  updateUserDisplayName({ userId, displayName }) {
    this.db.prepare('UPDATE users SET display_name = ? WHERE user_id = ?').run(displayName, userId)
  }

  updateUserAvatar({ userId, initials, color }) {
    this.db.prepare('UPDATE users SET avatar_initials = ?, avatar_color = ? WHERE user_id = ?').run(initials ?? null, color ?? null, userId)
  }

  updateUserAvatarUrl({ userId, avatarUrl }) {
    this.db.prepare('UPDATE users SET avatar_url = ? WHERE user_id = ?').run(avatarUrl ?? null, userId)
  }

  getUserCount() {
    return this.db.prepare('SELECT COUNT(*) AS count FROM users').get()?.count ?? 0
  }

  isHandleTaken({ handle }) {
    return !!this.db.prepare('SELECT 1 FROM users WHERE handle = ?').get(handle)
  }

  // ── Sessions ───────────────────────────────────────────────────────────────

  insertSession({ sessionId, userId, tokenHash, now, expiresAt }) {
    this.db.prepare(
      `INSERT INTO sessions (session_id, user_id, token_hash, created_at, expires_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(sessionId, userId, tokenHash, now, expiresAt, now)
  }

  findSessionWithUser({ tokenHash }) {
    return this.db.prepare(
      `SELECT s.session_id, s.user_id, s.expires_at, s.revoked_at, s.last_seen_at,
              u.handle, u.display_name, u.roles_json, u.avatar_initials, u.avatar_color, u.avatar_url
       FROM sessions s JOIN users u ON u.user_id = s.user_id
       WHERE s.token_hash = ?`
    ).get(tokenHash) ?? null
  }

  touchSession({ sessionId, now }) {
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE session_id = ?').run(now, sessionId)
  }

  revokeSession({ sessionId, now }) {
    this.db.prepare('UPDATE sessions SET revoked_at = ? WHERE session_id = ?').run(now, sessionId)
  }

  revokeAllUserSessions({ userId, now }) {
    this.db.prepare(
      'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
    ).run(now, userId)
  }

  // ── Bot tokens ─────────────────────────────────────────────────────────────

  insertBotUser({ userId, handle, displayName, now, ownerUserId = null }) {
    this.db.prepare(
      `INSERT INTO users (user_id, handle, display_name, roles_json, password_hash, created_at, owner_user_id)
       VALUES (?, ?, ?, '["bot"]', NULL, ?, ?)`
    ).run(userId, handle, displayName, now, ownerUserId)
  }

  insertHelperUser({ userId, handle, displayName, now }) {
    this.db.prepare(
      `INSERT INTO users (user_id, handle, display_name, roles_json, password_hash, created_at)
       VALUES (?, ?, ?, '["bot","helper"]', NULL, ?)`
    ).run(userId, handle, displayName, now)
  }

  insertBotToken({ tokenId, userId, tokenHash, label, now, expiresAt = null, scope = null, parentTokenId = null, workId = null }) {
    this.db.prepare(
      `INSERT INTO bot_tokens (token_id, user_id, token_hash, label, created_at, expires_at, scope, parent_token_id, work_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(tokenId, userId, tokenHash, label ?? null, now, expiresAt, scope, parentTokenId, workId)
  }

  listActiveBotIds({ now }) {
    return this.db.prepare(
      `SELECT DISTINCT u.user_id
       FROM users u
       JOIN bot_tokens bt ON bt.user_id = u.user_id
       WHERE u.roles_json LIKE '%"bot"%'
         AND bt.revoked_at IS NULL
         AND (bt.expires_at IS NULL OR bt.expires_at > ?)`
    ).all(now).map(r => r.user_id)
  }

  listBotTokens({ userId }) {
    return this.db.prepare(
      `SELECT token_id, label, created_at, expires_at, last_used_at, revoked_at
       FROM bot_tokens WHERE user_id = ? ORDER BY created_at DESC`
    ).all(userId)
  }

  revokeBotToken({ tokenId, now }) {
    this.db.prepare('UPDATE bot_tokens SET revoked_at = ? WHERE token_id = ?').run(now, tokenId)
  }

  revokeAllBotTokens({ userId, now }) {
    this.db.prepare(
      'UPDATE bot_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
    ).run(now, userId)
  }

  findBotTokenByHash({ tokenHash, now }) {
    return this.db.prepare(
      `SELECT bt.token_id, bt.user_id, bt.last_used_at, bt.scope, bt.work_id,
              u.handle, u.display_name, u.roles_json, u.owner_user_id
       FROM bot_tokens bt
       JOIN users u ON u.user_id = bt.user_id
       WHERE bt.token_hash = ?
         AND bt.revoked_at IS NULL
         AND (bt.expires_at IS NULL OR bt.expires_at > ?)`
    ).get(tokenHash, now) ?? null
  }

  /** Lightweight token validity check by ID — does not touch last_used_at. */
  findBotTokenById({ tokenId, now }) {
    return this.db.prepare(
      `SELECT bt.token_id
       FROM bot_tokens bt
       WHERE bt.token_id = ?
         AND bt.revoked_at IS NULL
         AND (bt.expires_at IS NULL OR bt.expires_at > ?)`
    ).get(tokenId, now) ?? null
  }

  revokeWorkScopedTokens({ workId, now }) {
    this.db.prepare(
      `UPDATE bot_tokens SET revoked_at = ? WHERE work_id = ? AND revoked_at IS NULL`
    ).run(now, workId)
  }

  touchBotToken({ tokenId, now }) {
    this.db.prepare('UPDATE bot_tokens SET last_used_at = ? WHERE token_id = ?').run(now, tokenId)
  }
}
