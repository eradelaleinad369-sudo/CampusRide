import * as output from "./lib/validators";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  auth,
  event,
  fail,
  guard,
  iso,
  requireDriver,
  requireIdentity,
} from "./auth";
import { v } from "convex/values";
import { point } from "./schema";
import { demand } from "./lib/demand";
import {
  PICKUP_POINTS,
  PASSENGER_CAPACITY,
  offerMs,
  presenceMs,
} from "./lib/constants";
import { once } from "./lib/idempotency";
import type { Recommendation } from "../types/api";
export const pending = (c: QueryCtx, id: Id<"drivers">) =>
  c.db
    .query("recommendationOffers")
    .withIndex("by_driver_status", (q) =>
      q.eq("driverId", id).eq("status", "pending"),
    )
    .unique();
export async function eligible(c: QueryCtx, d: Doc<"drivers">) {
  if (
    !d.active ||
    d.activeAssignmentId ||
    !d.presenceSession ||
    !d.lastSeenAt ||
    d.lastSeenAt + presenceMs <= Date.now()
  )
    return false;
  const session = await c.db.get(d.presenceSession);
  return !!session && session.user === d.userId && session.until > Date.now();
}
async function release(
  c: MutationCtx,
  o: Doc<"recommendationOffers">,
  status: "ignored" | "expired" | "invalidated",
) {
  await c.db.patch(o._id, { status, respondedAt: Date.now() });
  if (status !== "invalidated") {
    const d = await c.db.get(o.driverId);
    await c.db.patch(o.driverId, {
      skipUntil: { ...d?.skipUntil, [o.pointId]: Date.now() + 120000 },
    });
  }
}
export async function reconcileRecommendations(c: MutationCtx): Promise<void> {
  const now = Date.now();
  const ranked = (
    await Promise.all(PICKUP_POINTS.map((p) => demand(c, p)))
  ).sort(
    (a, b) =>
      b.summary.available - a.summary.available ||
      (a.oldest ?? 0) - (b.oldest ?? 0) ||
      a.summary.pointId.localeCompare(b.summary.pointId),
  );
  const slots = new Map(
    ranked.map(({ summary: r }) => [
      r.pointId,
      Math.floor(r.available / PASSENGER_CAPACITY),
    ]),
  );
  const occupied = new Set<string>();
  for await (const o of c.db
    .query("recommendationOffers")
    .withIndex("by_status_expiry", (q) => q.eq("status", "pending"))) {
    const d = await c.db.get(o.driverId);
    const remaining = slots.get(o.pointId)!;
    if (o.expiresAt <= now) await release(c, o, "expired");
    else if (
      !remaining ||
      !d ||
      occupied.has(o.driverId) ||
      !(await eligible(c, d))
    )
      await release(c, o, "invalidated");
    else {
      slots.set(o.pointId, remaining - 1);
      occupied.add(o.driverId);
    }
  }
  if (![...slots.values()].some(Boolean)) return;
  const drivers = c.db
    .query("drivers")
    .withIndex("presence", (q) =>
      q.eq("active", true).gt("lastSeenAt", now - presenceMs),
    );
  for await (const d of drivers) {
    if (![...slots.values()].some(Boolean)) break;
    if (occupied.has(d._id) || !(await eligible(c, d))) continue;
    const pointId = ranked
      .map((x) => x.summary.pointId)
      .find((p) => slots.get(p)! > 0 && (d.skipUntil?.[p] ?? 0) <= now);
    if (!pointId) continue;
    const expiresAt = now + offerMs();
    const offerId = await c.db.insert("recommendationOffers", {
      driverId: d._id,
      pointId,
      status: "pending",
      createdAt: now,
      expiresAt,
    });
    await c.scheduler.runAt(
      expiresAt,
      internal.recommendations.expireRecommendation,
      { offerId },
    );
    slots.set(pointId, slots.get(pointId)! - 1);
  }
}
export async function recommendation(
  c: QueryCtx,
  d: Doc<"drivers">,
): Promise<Recommendation | null> {
  const o = await pending(c, d._id);
  if (!o || o.expiresAt <= Date.now() || !(await eligible(c, d))) return null;
  const { summary: r } = await demand(c, o.pointId);
  return r.recommendationEligible
    ? {
        pointId: r.pointId,
        available: r.available,
        oldestWaitSeconds: r.oldestWaitSeconds!,
      }
    : null;
}
export const getMyRecommendation = query({
  returns: output.offer,
  args: {},
  handler: async (c) =>
    recommendation(
      c,
      (await requireDriver(c, (await requireIdentity(c)).token)).driver,
    ),
});
export const generateRecommendations = internalMutation({
  args: {},
  handler: reconcileRecommendations,
});
export const expireRecommendation = internalMutation({
  args: { offerId: v.id("recommendationOffers") },
  handler: async (c, { offerId }) => {
    const o = await c.db.get(offerId);
    if (o?.status === "pending" && o.expiresAt <= Date.now())
      await reconcileRecommendations(c);
  },
});
export const presence = mutation({
  args: { ...auth, visible: v.boolean() },
  handler: async (c, a) => {
    guard(a.secret);
    const { driver, session } = await requireDriver(c, a.token);
    if (a.visible || driver.presenceSession === session._id) {
      await c.db.patch(driver._id, {
        lastSeenAt: a.visible ? Date.now() : undefined,
        presenceSession: a.visible ? session._id : undefined,
      });
      if (a.visible)
        await c.scheduler.runAfter(
          presenceMs,
          internal.recommendations.generateRecommendations,
          {},
        );
      await reconcileRecommendations(c);
    }
    return { serverTime: iso() };
  },
});
export const ignoreRecommendation = mutation({
  args: { ...auth, pointId: point, idempotencyKey: v.string() },
  handler: async (c, a) => {
    guard(a.secret);
    const { driver } = await requireDriver(c, a.token);
    return once(
      c,
      "ignoreRecommendation",
      driver._id,
      a.idempotencyKey,
      { pointId: a.pointId },
      async () => {
        const o = await pending(c, driver._id);
        if (!o || o.pointId !== a.pointId || o.expiresAt <= Date.now())
          fail("NO_ELIGIBLE_PASSENGERS");
        await release(c, o, "ignored");
        await event(
          c,
          "driver",
          "ignored",
          "Driver declined offer",
          o.pointId,
          driver._id,
        );
        await reconcileRecommendations(c);
        return { serverTime: iso() };
      },
    );
  },
});
