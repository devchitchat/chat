export class InMemoryWorkRepository {
  constructor() {
    this._works        = new Map()  // work_id → work record
    this._participants = new Map()  // `${work_id}:${user_id}` → participant record
    this._steps        = new Map()  // work_id → step[] (sorted by seq)
  }

  // ── Works ──────────────────────────────────────────────────────────────────

  insertWork({ workId, channelId, ownerUserId, requestedBy, sourceMsgId, title, status, createdAt, expiresAt }) {
    this._works.set(workId, {
      work_id:       workId,
      channel_id:    channelId,
      owner_user_id: ownerUserId,
      requested_by:  requestedBy  ?? null,
      source_msg_id: sourceMsgId  ?? null,
      title,
      status,
      created_at:    createdAt,
      closed_at:     null,
      expires_at:    expiresAt,
    })
  }

  findWorkById({ workId }) {
    return this._works.get(workId) ?? null
  }

  findActiveWorkByChannel({ channelId }) {
    for (const w of this._works.values()) {
      if (w.channel_id === channelId && !w.closed_at) return w
    }
    return null
  }

  updateWorkStatus({ workId, status, closedAt = null }) {
    const w = this._works.get(workId)
    if (!w) return
    w.status    = status
    w.closed_at = closedAt
  }

  listExpiredActiveWorks({ now }) {
    return [...this._works.values()].filter(w => !w.closed_at && w.expires_at <= now)
  }

  // ── Participants ───────────────────────────────────────────────────────────

  insertParticipant({ workId, userId, role, parentId, joinedAt }) {
    this._participants.set(`${workId}:${userId}`, {
      work_id:   workId,
      user_id:   userId,
      role,
      parent_id: parentId ?? null,
      joined_at: joinedAt,
      left_at:   null,
    })
  }

  listParticipants({ workId }) {
    return [...this._participants.values()].filter(p => p.work_id === workId)
  }

  setParticipantLeft({ workId, userId, leftAt }) {
    const p = this._participants.get(`${workId}:${userId}`)
    if (p) p.left_at = leftAt
  }

  tombstoneHelperParticipants({ workId, now }) {
    for (const p of this._participants.values()) {
      if (p.work_id === workId && p.role === 'helper' && !p.left_at) {
        p.left_at = now
      }
    }
  }

  // ── Steps ──────────────────────────────────────────────────────────────────

  insertStep({ workId, seq, actorId, action, summary, refsJson, at }) {
    if (!this._steps.has(workId)) this._steps.set(workId, [])
    this._steps.get(workId).push({ work_id: workId, seq, actor_id: actorId, action, summary, refs_json: refsJson ?? null, at })
  }

  listSteps({ workId }) {
    return this._steps.get(workId) ?? []
  }

  nextSeq({ workId }) {
    const steps = this._steps.get(workId)
    return steps ? steps.length + 1 : 1
  }
}
