/**
 * Device Authorization Flow schema (RFC 8628).
 *
 * Allows headless agents (Dot, Claude, etc.) to obtain a bot token by
 * having a signed-in user approve the request in the browser.
 *
 *   device_code  — secret returned to the agent only; used for polling
 *   user_code    — short code embedded in the verification URL
 *   client_name  — display name shown on the approval page
 *   approved_by  — user_id of the approving user (audit trail)
 *   token_id     — references the bot_token created on approval
 *   denied       — set to 1 when the user clicks Deny
 */
export function run(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_auth_requests (
      device_code  TEXT    NOT NULL PRIMARY KEY,
      user_code    TEXT    NOT NULL UNIQUE,
      client_name  TEXT    NOT NULL,
      approved_by  TEXT    REFERENCES users(user_id),
      token_id     TEXT    REFERENCES bot_tokens(token_id),
      denied       INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      last_poll_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_device_auth_user_code
      ON device_auth_requests (user_code);
  `)
}
