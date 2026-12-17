import type { QueryCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { iso } from "../auth";
import {
  PASSENGER_CAPACITY,
  PICKUP_POINTS,
  type PickupPointId,
} from "./constants";
export function queue(
  c: QueryCtx,
  p: PickupPointId,
  status: "waiting" | "reserved" = "waiting",
) {
  // FIFO for reservation. Summaries use the expiry index to skip overdue rows.
  return c.db
    .query("requests")
    .withIndex("by_status_point_created", (q) =>
      q.eq("status", status).eq("pointId", p),
    )
    .filter((q) => q.gt(q.field("expiresAt"), Date.now()));
}
export async function liveRiders(c: QueryCtx, t: Doc<"assignments">) {
  const rows = await Promise.all(
    t.reservedRequestIds.map((id) => c.db.get(id)),
  );
  return rows.filter(
    (r): r is Doc<"requests"> =>
      !!r &&
      r.assignmentId === t._id &&
      r.status === "reserved" &&
      r.expiresAt > Date.now(),
  );
}
export async function bounded<T>(rows: Promise<T[]>, max = 1000) {
  const result = await rows;
  if (result.length > max) throw new Error("Pilot capacity exceeded");
  return result;
}
export async function demand(c: QueryCtx, pointId: PickupPointId) {
  // At 100 joins per ten seconds and a ten-minute lifetime there can
  // be at most 6000 live requests across all stops. Never truncate a count.
  const active = (status: "waiting" | "reserved") =>
    c.db
      .query("requests")
      .withIndex("by_status_point_expiry", (q) =>
        q
          .eq("status", status)
          .eq("pointId", pointId)
          .gt("expiresAt", Date.now()),
      );
  let available = 0,
    reserved = 0,
    oldest: number | undefined,
    enRouteDrivers = 0;
  for await (const row of active("waiting")) {
    available++;
    oldest = Math.min(oldest ?? row.createdAt, row.createdAt);
  }
  const live = new Set<Id<"assignments">>();
  for await (const row of active("reserved")) {
    reserved++;
    if (row.assignmentId) live.add(row.assignmentId);
  }
  if (live.size)
    for await (const trip of c.db
      .query("assignments")
      .withIndex("by_point_status", (q) =>
        q.eq("pointId", pointId).eq("status", "en_route"),
      )) {
      if (live.has(trip._id)) enRouteDrivers++;
    }
  return {
    oldest,
    summary: {
      pointId,
      available,
      reserved,
      enRouteDrivers,
      oldestWaitSeconds:
        oldest === undefined ? null : Math.floor((Date.now() - oldest) / 1000),
      recommendationEligible: available >= PASSENGER_CAPACITY,
      updatedAt: iso(),
    },
  };
}
export const summaries = (c: QueryCtx) =>
  Promise.all(PICKUP_POINTS.map(async (p) => (await demand(c, p)).summary));
