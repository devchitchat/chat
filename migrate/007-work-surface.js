/**
 * Work Surface schema.
 *
 * Adds the persistent channel workspace (surface items) and Work execution
 * model (works, participants, steps). Also adds nullable scope/token columns
 * to bot_tokens for Phase 3 scoped helper tokens.
 */
export function run(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS works (
      work_id            TEXT    NOT NULL PRIMARY KEY,
      channel_id         TEXT    NOT NULL REFERENCES channels(channel_id),
      owner_user_id      TEXT    NOT NULL REFERENCES users(user_id),
      requested_by       TEXT    REFERENCES users(user_id),
      source_msg_id      TEXT    REFERENCES messages(msg_id),
      title              TEXT    NOT NULL,
      status             TEXT    NOT NULL DEFAULT 'running',
      created_at         INTEGER NOT NULL,
      closed_at          INTEGER,
      expires_at         INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_works_channel_active
      ON works (channel_id) WHERE closed_at IS NULL;

    CREATE TABLE IF NOT EXISTS work_participants (
      work_id    TEXT    NOT NULL REFERENCES works(work_id),
      user_id    TEXT    NOT NULL REFERENCES users(user_id),
      role       TEXT    NOT NULL,
      parent_id  TEXT,
      joined_at  INTEGER NOT NULL,
      left_at    INTEGER,
      PRIMARY KEY (work_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS surface_items (
      item_id       TEXT    NOT NULL PRIMARY KEY,
      channel_id    TEXT    NOT NULL REFERENCES channels(channel_id),
      kind          TEXT    NOT NULL,
      author_id     TEXT    NOT NULL REFERENCES users(user_id),
      last_work_id  TEXT    REFERENCES works(work_id),
      last_actor_id TEXT    REFERENCES users(user_id),
      data_json     TEXT    NOT NULL,
      version       INTEGER NOT NULL DEFAULT 1,
      updated_at    INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_surface_items_channel
      ON surface_items (channel_id);

    CREATE TABLE IF NOT EXISTS work_steps (
      work_id   TEXT    NOT NULL REFERENCES works(work_id),
      seq       INTEGER NOT NULL,
      actor_id  TEXT    NOT NULL REFERENCES users(user_id),
      action    TEXT    NOT NULL,
      summary   TEXT    NOT NULL,
      refs_json TEXT,
      at        INTEGER NOT NULL,
      PRIMARY KEY (work_id, seq)
    );
  `)

  // Phase 3 prep: scoped token columns (nullable — existing tokens unaffected)
  try { db.exec(`ALTER TABLE bot_tokens ADD COLUMN scope           TEXT`) } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE bot_tokens ADD COLUMN parent_token_id TEXT`) } catch { /* already exists */ }
  try { db.exec(`ALTER TABLE bot_tokens ADD COLUMN work_id         TEXT`) } catch { /* already exists */ }
}
