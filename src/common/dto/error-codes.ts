/** Stable error codes in the `{ data, errors: [{ message, code }] }` envelope. Add new ones here. */
export const ErrorCodes = {
  // ─── Request ─────────────────────────────────────────────────────────────
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  WRITE_FORBIDDEN: 'WRITE_FORBIDDEN',

  // ─── Sign-in and users ───────────────────────────────────────────────────
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  AUTH_INVALID_CREDENTIALS: 'AUTH_INVALID_CREDENTIALS',
  AUTH_LOCKED: 'AUTH_LOCKED',
  PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  USER_INVALID: 'USER_INVALID',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  LAST_OWNER: 'LAST_OWNER',

  // ─── Personal API tokens (Bearer) ────────────────────────────────────────
  /** One answer for every unusable token (unknown, expired, revoked, wrong scope, user gone). */
  TOKEN_INVALID: 'TOKEN_INVALID',
  /** A Bearer token on a route or method that does not accept one, or over plain HTTP. */
  BEARER_NOT_ALLOWED: 'BEARER_NOT_ALLOWED',
  RATE_LIMITED: 'RATE_LIMITED',
  TOKEN_LIMIT_REACHED: 'TOKEN_LIMIT_REACHED',
  TOKEN_NOT_FOUND: 'TOKEN_NOT_FOUND',

  // ─── Tier 1 records, reviews and decisions ───────────────────────────────
  TIER1_RECORD_NOT_FOUND: 'TIER1_RECORD_NOT_FOUND',
  REVIEW_INVALID: 'REVIEW_INVALID',
  REVIEW_NOT_FOUND: 'REVIEW_NOT_FOUND',

  // ─── Exports ─────────────────────────────────────────────────────────────
  EXPORT_FILE_NOT_FOUND: 'EXPORT_FILE_NOT_FOUND',

  // ─── Forward test ────────────────────────────────────────────────────────
  FORWARD_EVENT_NOT_FOUND: 'FORWARD_EVENT_NOT_FOUND',
  FORWARD_UPDATE_RUN_NOT_FOUND: 'FORWARD_UPDATE_RUN_NOT_FOUND',
  OBSERVATION_NOT_FOUND: 'OBSERVATION_NOT_FOUND',
  /** Backtest Lab: a panel file that is not served, or a vendored file that changed. */
  LAB_FILE_NOT_FOUND: 'LAB_FILE_NOT_FOUND',
  LAB_FILE_CHANGED: 'LAB_FILE_CHANGED',
  OBSERVATION_EXPORT_EMPTY: 'OBSERVATION_EXPORT_EMPTY',
  RESEARCH_CURSOR_INVALID: 'RESEARCH_CURSOR_INVALID',

  // ─── Telegram access ─────────────────────────────────────────────────────
  TELEGRAM_UNKNOWN_RECIPIENT: 'TELEGRAM_UNKNOWN_RECIPIENT',
  TELEGRAM_OWNER_TARGET: 'TELEGRAM_OWNER_TARGET',

  // ─── Claude coin agent ───────────────────────────────────────────────────
  AGENT_UNAVAILABLE: 'AGENT_UNAVAILABLE',
  AGENT_BUSY: 'AGENT_BUSY',
  AGENT_LIMIT_REACHED: 'AGENT_LIMIT_REACHED',

  // ─── Claude chat ─────────────────────────────────────────────────────────
  CHAT_UNAVAILABLE: 'CHAT_UNAVAILABLE',
  CHAT_BUSY: 'CHAT_BUSY',
  CHAT_LIMIT_REACHED: 'CHAT_LIMIT_REACHED',
  CHAT_NOT_FOUND: 'CHAT_NOT_FOUND',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];
