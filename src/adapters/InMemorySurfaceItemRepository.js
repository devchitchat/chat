export class InMemorySurfaceItemRepository {
  constructor() {
    this._items = new Map()  // item_id → item record
  }

  upsertItem({ itemId, channelId, kind, authorId, lastWorkId, lastActorId, dataJson, version, updatedAt }) {
    this._items.set(itemId, { item_id: itemId, channel_id: channelId, kind, author_id: authorId, last_work_id: lastWorkId ?? null, last_actor_id: lastActorId ?? null, data_json: dataJson, version, updated_at: updatedAt })
  }

  findItem({ itemId }) {
    return this._items.get(itemId) ?? null
  }

  listItemsByChannel({ channelId }) {
    return [...this._items.values()]
      .filter(i => i.channel_id === channelId)
      .sort((a, b) => a.updated_at - b.updated_at)
  }
}
