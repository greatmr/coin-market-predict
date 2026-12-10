/**
 * Dashboard roles and what each may see and do. Pure data: the HTTP guard, the dashboard and the
 * tests all read this one table, so a permission never means two different things.
 *
 *  - owner     everything, including user management, the Telegram audience (personal chat ids),
 *              recovering failed or missed pipeline runs, the Claude coin agent, the Claude chat and
 *              personal API tokens
 *  - analyzer  every data page, run health, exports and the Backtest Lab; operates the screen
 *              (reprocess a batch, refresh the LBank list) but records no human decisions
 *  - reviewer  the market pages and coin details; records reviews and LBank decisions, nothing
 *              operational, no bulk exports, no run health
 */
export const USER_ROLES = ['owner', 'analyzer', 'reviewer'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const PERMISSIONS = [
  /** Overview, the Review Queue, coin details, snapshots, coin search, the LBank list status. */
  'data:read',
  /** Crawl batches, pipeline runs, source health, open mapping tasks. */
  'health:read',
  /** Download the CSV exports (bulk data). */
  'exports:read',
  /** Save review revisions and LBank venue decisions (append-only human records). */
  'review:write',
  /** Reprocess the latest batch and refresh the LBank Spot list (no crawling of new hours). */
  'scan:operate',
  /** Telegram members, pending requests, missed reports and re-sends. */
  'telegram:manage',
  /** Create, change, reset and delete dashboard users. */
  'users:manage',
  /** Recover a failed or missed hourly pipeline run (re-crawl, reprocess or catch up). */
  'pipeline:recover',
  /** Run the Claude coin agent and read its analyses (rate-limited; uses the owner's subscription). */
  'agent:use',
  /** Chat with the Claude analyst desk (owner only; limited messages per conversation). */
  'chat:use',
  /** Create, list and revoke your own read-only API tokens for external research clients. */
  'tokens:manage',
  /**
   * The Backtest Lab tab (docs/backtest-lab.md): the Lab's saved backtests and the forward paper
   * test of its frozen strategies (A, B, C, S, E). Paper only; read-only.
   */
  'lab:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * The Claude chat is switched off (2026-12-08, operator request) until the operator's report is ready.
 * Off, no role holds `chat:use`: every `/api/chat` route answers 403 and the dashboard has no chat page.
 * Stored conversations are kept. Set to `true` and deploy to turn it back on.
 */
export const CLAUDE_CHAT_ENABLED: boolean = false;

export const ROLE_PERMISSIONS: Readonly<Record<UserRole, readonly Permission[]>> = {
  owner: PERMISSIONS.filter((p) => CLAUDE_CHAT_ENABLED || p !== 'chat:use'),
  analyzer: ['data:read', 'health:read', 'exports:read', 'scan:operate', 'lab:read'],
  reviewer: ['data:read', 'review:write'],
};

export const can = (role: UserRole, permission: Permission): boolean =>
  ROLE_PERMISSIONS[role].includes(permission);

export const ROLE_LABELS: Readonly<Record<UserRole, string>> = {
  owner: 'Owner',
  analyzer: 'Analyzer',
  reviewer: 'Reviewer',
};
