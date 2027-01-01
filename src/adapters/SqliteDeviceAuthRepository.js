export class SqliteDeviceAuthRepository {
  constructor({ db }) {
    this.db = db
  }

  insert({ deviceCode, userCode, clientName, createdAt, expiresAt }) {
    this.db.prepare(`
      INSERT INTO device_auth_requests (device_code, user_code, client_name, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(deviceCode, userCode, clientName, createdAt, expiresAt)
  }

  findByDeviceCode({ deviceCode }) {
    return this.db.prepare(
      `SELECT * FROM device_auth_requests WHERE device_code = ?`
    ).get(deviceCode) ?? null
  }

  findByUserCode({ userCode }) {
    return this.db.prepare(
      `SELECT * FROM device_auth_requests WHERE user_code = ?`
    ).get(userCode) ?? null
  }

  approve({ deviceCode, approvedBy, tokenId }) {
    this.db.prepare(
      `UPDATE device_auth_requests SET approved_by = ?, token_id = ? WHERE device_code = ?`
    ).run(approvedBy, tokenId, deviceCode)
  }

  deny({ deviceCode }) {
    this.db.prepare(
      `UPDATE device_auth_requests SET denied = 1 WHERE device_code = ?`
    ).run(deviceCode)
  }

  updateLastPollAt({ deviceCode, now }) {
    this.db.prepare(
      `UPDATE device_auth_requests SET last_poll_at = ? WHERE device_code = ?`
    ).run(now, deviceCode)
  }
}
