/**
 * Functional core for Work surface domain logic.
 *
 * Pure functions only — no I/O, no imports from services or adapters.
 * Mirrors the style of src/core/receipt.js.
 */

export const ITEM_KINDS = new Set(['plan', 'table', 'list', 'map', 'draft', 'note', 'gate'])

// Status transitions allowed by the state machine.
// open → running is the initial transition (open is set at creation by DB default).
const ALLOWED_TRANSITIONS = new Map([
  ['running',           new Set(['awaiting_approval', 'done', 'failed', 'cancelled'])],
  ['awaiting_approval', new Set(['running', 'done', 'failed', 'cancelled'])],
])

const CLOSING_STATUSES = new Set(['done', 'failed', 'cancelled'])

// Max byte size for data_json payload per item (16 KB)
const ITEM_DATA_MAX_BYTES = 16 * 1024

// Max byte size for step summary
const STEP_SUMMARY_MAX_BYTES = 1024

/**
 * Validate a Work status transition.
 * Returns null if valid, or an error string if not.
 */
export function validateWorkTransition(from, to) {
  const allowed = ALLOWED_TRANSITIONS.get(from)
  if (!allowed) return `cannot transition from '${from}'`
  if (!allowed.has(to)) return `cannot transition from '${from}' to '${to}'`
  return null
}

/** True if the status is a terminal (closing) status. */
export function isClosingStatus(status) {
  return CLOSING_STATUSES.has(status)
}

/** True if the status is valid for opening/closing a Work. */
export function isValidClosingStatus(status) {
  return CLOSING_STATUSES.has(status)
}

/** Validate that an item kind is recognised. */
export function validateItemKind(kind) {
  if (!ITEM_KINDS.has(kind)) return `unknown item kind '${kind}'; must be one of: ${[...ITEM_KINDS].join(', ')}`
  return null
}

/** Validate item data: must be a plain object within size limit. */
export function validateItemData(kind, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'item data must be a plain object'
  const bytes = JSON.stringify(data).length
  if (bytes > ITEM_DATA_MAX_BYTES) return `item data exceeds ${ITEM_DATA_MAX_BYTES} byte limit (${bytes} bytes)`
  return null
}

/** Validate a step summary string. */
export function validateStepSummary(summary) {
  if (!summary || typeof summary !== 'string' || !summary.trim()) return 'step summary is required'
  if (summary.length > STEP_SUMMARY_MAX_BYTES) return `step summary exceeds ${STEP_SUMMARY_MAX_BYTES} character limit`
  return null
}

/**
 * Returns true if userId is the Work owner.
 * `work` must have an `owner_user_id` field.
 */
export function isWorkOwner(work, userId) {
  return work?.owner_user_id === userId
}

/**
 * Returns true if the user is a human (no 'bot' role).
 */
export function isHuman(roles) {
  return !Array.isArray(roles) || !roles.includes('bot')
}

/**
 * Returns true if userId is an active participant in the Work
 * (owner or helper with no left_at).
 * `participants` is an array of work_participants rows.
 */
export function isActiveParticipant(participants, userId) {
  return participants.some(p => p.user_id === userId && !p.left_at)
}

/**
 * Column spans for CSS Grid auto-flow layout.
 * Used by the client to size items; exposed here so server and client share one source.
 */
export const ITEM_COLUMN_SPANS = {
  plan:  1,
  table: 2,
  list:  1,
  map:   1,
  draft: 1,
  note:  1,
  gate:  2,
}
