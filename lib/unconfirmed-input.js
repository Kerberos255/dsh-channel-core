// Shared receipt guard for /new and both rotation paths.
// Live coordinator tails are checked separately so old received rows never mask active work.
export const RECEIVED_GRACE_MS = 10 * 60_000;

export function hasUnconfirmedInput(store, sessionId, now = Date.now()) {
  return !!store.db.prepare(
    "SELECT 1 FROM receipts WHERE session_id=? AND (status IN ('admitting','uncertain') OR (status='received' AND created_at>?)) LIMIT 1"
  ).get(sessionId, now - RECEIVED_GRACE_MS);
}
