import { cronJobs } from "convex/server";

import { internal } from "./_generated/api.js";

/**
 * Cadence of the retention purge. Convex cron definitions are static per
 * deployment, so the cadence is a module constant; `retentionMs` (set through
 * `sync`) turns the purge on; the purge is off by default.
 */
export const PURGE_INTERVAL = { hours: 24 } as const;

const crons = cronJobs();

crons.interval(
  "tickets:purge",
  PURGE_INTERVAL,
  internal.internal_mutations.purge,
  {},
);

/** The component's cron jobs: one daily `tickets:purge` run. */
export default crons;
