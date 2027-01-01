export class SqliteWorkRepository {
  constructor({ db }) {
    this.db = db
  }

  // ── Works ──────────────────────────────────────────────────────────────────

  insertWork({ workId, channelId, ownerUserId, requestedBy, sourceMsgId, title, status, createdAt, expiresAt }) {
    this.db.prepare(`
      INSERT INTO works (work_id, channel_id, owner_user_id, requested_by, source_msg_id, title, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(workId, channelId, ownerUserId, requestedBy ?? null, sourceMsgId ?? null, title, status, createdAt, expiresAt)
  }

  findWorkById({ workId }) {
    return this.db.prepare(`SELECT * FROM works WHERE work_id = ?`).get(workId) ?? null
  }

  findActiveWorkByChannel({ channelId }) {
    return this.db.prepare(
      `SELECT * FROM works WHERE channel_id = ? AND closed_at IS NULL LIMIT 1`
    ).get(channelId) ?? null
  }

  updateWorkStatus({ workId, status, closedAt = null }) {
    this.db.prepare(
      `UPDATE works SET status = ?, closed_at = ? WHERE work_id = ?`
    ).run(status, closedAt, workId)
  }

  listExpiredActiveWorks({ now }) {
    return this.db.prepare(
      `SELECT * FROM works WHERE closed_at IS NULL AND expires_at <= ?`
    ).all(now)
  }

  // ── Participants ───────────────────────────────────────────────────────────

  insertParticipant({ workId, userId, role, parentId, joinedAt }) {
    this.db.prepare(`
      INSERT INTO work_participants (work_id, user_id, role, parent_id, joined_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(workId, userId, role, parentId ?? null, joinedAt)
  }

  listParticipants({ workId }) {
    return this.db.prepare(`SELECT * FROM work_participants WHERE work_id = ?`).all(workId)
  }

  setParticipantLeft({ workId, userId, leftAt }) {
    this.db.prepare(
      `UPDATE work_participants SET left_at = ? WHERE work_id = ? AND user_id = ?`
    ).run(leftAt, workId, userId)
  }

  tombstoneHelperParticipants({ workId, now }) {
    this.db.prepare(
      `UPDATE work_participants SET left_at = ? WHERE work_id = ? AND role = 'helper' AND left_at IS NULL`
    ).run(now, workId)
  }

  // ── Steps ──────────────────────────────────────────────────────────────────

  insertStep({ workId, seq, actorId, action, summary, refsJson, at }) {
    this.db.prepare(`
      INSERT INTO work_steps (work_id, seq, actor_id, action, summary, refs_json, at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workId, seq, actorId, action, summary, refsJson ?? null, at)
  }

  listSteps({ workId }) {
    return this.db.prepare(
      `SELECT * FROM work_steps WHERE work_id = ? ORDER BY seq ASC`
    ).all(workId)
  }

  nextSeq({ workId }) {
    const row = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM work_steps WHERE work_id = ?`
    ).get(workId)
    return row?.next_seq ?? 1
  }
}
