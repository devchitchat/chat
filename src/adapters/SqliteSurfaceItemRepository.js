export class SqliteSurfaceItemRepository {
  constructor({ db }) {
    this.db = db
  }

  upsertItem({ itemId, channelId, kind, authorId, lastWorkId, lastActorId, dataJson, version, updatedAt }) {
    this.db.prepare(`
      INSERT INTO surface_items (item_id, channel_id, kind, author_id, last_work_id, last_actor_id, data_json, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        last_work_id  = excluded.last_work_id,
        last_actor_id = excluded.last_actor_id,
        data_json     = excluded.data_json,
        version       = excluded.version,
        updated_at    = excluded.updated_at
    `).run(itemId, channelId, kind, authorId, lastWorkId ?? null, lastActorId ?? null, dataJson, version, updatedAt)
  }

  findItem({ itemId }) {
    return this.db.prepare(`SELECT * FROM surface_items WHERE item_id = ?`).get(itemId) ?? null
  }

  listItemsByChannel({ channelId }) {
    return this.db.prepare(
      `SELECT * FROM surface_items WHERE channel_id = ? ORDER BY updated_at ASC`
    ).all(channelId)
  }
}
