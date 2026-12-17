import { internal } from "./_generated/api";
import { lagosMidnight } from "./lib/constants";
import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { expireOne } from "./assignments";
import { reconcileRecommendations } from "./recommendations";
export const expireRequest = internalMutation({
  args: { requestId: v.id("requests") },
  handler: async (c, a) => {
    if (await expireOne(c, a.requestId)) await reconcileRecommendations(c);
    // A completed request stays in history. Clear the device pointer at the
    // deadline to wake a cooldown subscription even after an early pickup.
    const r = await c.db.get(a.requestId);
    if (
      r &&
      r.retryAt <= Date.now() &&
      (await c.db.get(r.deviceId))?.lastRequestId === r._id
    )
      await c.db.patch(r.deviceId, { lastRequestId: undefined });
  },
});
export const expireRequests = internalMutation({
  args: {},
  handler: async (c) => {
    for (const status of ["waiting", "reserved"] as const) {
      for (const r of await c.db
        .query("requests")
        .withIndex("by_status_expiry", (q) =>
          q.eq("status", status).lte("expiresAt", Date.now()),
        )
        .take(100))
        await expireOne(c, r._id);
    }
    await reconcileRecommendations(c);
  },
});
export const expireRecommendations = internalMutation({
  args: {},
  handler: async (c) => {
    // Recover an outstanding marker if its scheduled worker failed.
    const work = await c.db.query("offerWork").first();
    await reconcileRecommendations(c);
    if (work) await c.db.delete(work._id);
  },
});
export const endSession = internalMutation({
  args: { sessionId: v.id("sessions") },
  handler: async (c, { sessionId }) => {
    const s = await c.db.get(sessionId);
    if (s && s.until <= Date.now()) {
      await c.db.delete(sessionId);
      await reconcileRecommendations(c);
    }
  },
});
export const pruneIdempotencyKeys = internalMutation({
  args: {},
  handler: async (c) => {
    const keys = await c.db
      .query("idempotencyKeys")
      .withIndex("by_created", (q) => q.lt("createdAt", Date.now() - 86400000))
      .take(500);
    let more = keys.length === 500;
    for (const k of keys) await c.db.delete(k._id);
    for (const table of ["sessions", "attempts"] as const) {
      const rows = await c.db
        .query(table)
        .withIndex("until", (q) => q.lt("until", Date.now()))
        .take(500);
      more ||= rows.length === 500;
      for (const row of rows) await c.db.delete(row._id);
    }
    if (more)
      await c.scheduler.runAfter(
        1000,
        internal.internal.pruneIdempotencyKeys,
        {},
      );
  },
});

// Compact terminal rows asynchronously. The flag and counters commit together,
// so concurrent overview reads see each closure exactly once.
export const compactToday = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (c) => {
    const day = lagosMidnight(Date.now());
    const rows = await c.db
      .query("requests")
      .withIndex("unreported", (q) =>
        q.eq("counted", undefined).gte("closedAt", day),
      )
      .take(250);
    if (!rows.length) return null;
    const prior = await c.db
      .query("dailyStats")
      .withIndex("by_day", (q) => q.eq("day", day))
      .unique();
    let pickups = prior?.pickups ?? 0,
      expired = prior?.expired ?? 0;
    for (const r of rows) {
      if (r.status === "expired") expired++;
      if (r.status === "picked_up") pickups++;
      await c.db.patch(r._id, { counted: true });
    }
    if (prior) await c.db.patch(prior._id, { pickups, expired });
    else await c.db.insert("dailyStats", { day, pickups, expired });
    if (rows.length === 250)
      await c.scheduler.runAfter(500, internal.internal.compactToday, {});
    return null;
  },
});
