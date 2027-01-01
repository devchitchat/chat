/**
 * Add owner_user_id to users.
 *
 * Bots and helpers record who created them:
 *   - admin-created bots  → the admin who sent admin.bot_create
 *   - device-auth bots    → the human who clicked Approve
 *   - helper users        → null for now (helpers are ephemeral work artifacts)
 *
 * Human users always have owner_user_id = NULL.
 */
export function run(db) {
  db.exec(`
    ALTER TABLE users ADD COLUMN owner_user_id TEXT REFERENCES users(user_id);
  `)
}
