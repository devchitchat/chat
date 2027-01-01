export class InMemoryDeviceAuthRepository {
  constructor() {
    this._requests = new Map()  // device_code → request record
  }

  insert({ deviceCode, userCode, clientName, createdAt, expiresAt }) {
    this._requests.set(deviceCode, {
      device_code:  deviceCode,
      user_code:    userCode,
      client_name:  clientName,
      approved_by:  null,
      token_id:     null,
      denied:       0,
      created_at:   createdAt,
      expires_at:   expiresAt,
      last_poll_at: null,
    })
  }

  findByDeviceCode({ deviceCode }) {
    return this._requests.get(deviceCode) ?? null
  }

  findByUserCode({ userCode }) {
    for (const r of this._requests.values()) {
      if (r.user_code === userCode) return r
    }
    return null
  }

  approve({ deviceCode, approvedBy, tokenId }) {
    const r = this._requests.get(deviceCode)
    if (!r) return
    r.approved_by = approvedBy
    r.token_id    = tokenId
  }

  deny({ deviceCode }) {
    const r = this._requests.get(deviceCode)
    if (!r) return
    r.denied = 1
  }

  updateLastPollAt({ deviceCode, now }) {
    const r = this._requests.get(deviceCode)
    if (!r) return
    r.last_poll_at = now
  }
}
