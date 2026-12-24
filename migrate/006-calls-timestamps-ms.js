/**
 * Migrate calls and call_participants timestamps from Unix seconds (unixepoch())
 * to milliseconds (Date.now()), consistent with every other table in the schema.
 */
export function run(db) {
  db.exec(`
    UPDATE calls SET started_at = started_at * 1000 WHERE started_at IS NOT NULL;
    UPDATE calls SET ended_at   = ended_at   * 1000 WHERE ended_at   IS NOT NULL;
    UPDATE call_participants SET joined_at = joined_at * 1000 WHERE joined_at IS NOT NULL;
    UPDATE call_participants SET left_at   = left_at   * 1000 WHERE left_at   IS NOT NULL;
  `)
}
