import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
const jobs = cronJobs();
jobs.interval("expiry", { minutes: 1 }, internal.internal.expireRequests);
jobs.interval(
  "retention",
  { hours: 1 },
  internal.internal.pruneIdempotencyKeys,
);
jobs.interval(
  "offers",
  { minutes: 1 },
  internal.internal.expireRecommendations,
);
jobs.interval(
  "daily statistics",
  { minutes: 1 },
  internal.internal.compactToday,
);
export default jobs;
