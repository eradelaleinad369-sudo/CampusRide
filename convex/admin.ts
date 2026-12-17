import * as output from "./lib/validators";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import type {
  AdminDriverRow,
  AdminOverviewResponse,
  AdminRequestRow,
  ActivityEvent,
  AdminAssignmentRow,
  Paginated,
} from "../types/api";
import { v } from "convex/values";
import {
  guard,
  auth,
  requireAdmin,
  requireIdentity,
  iso,
  nullable,
  fail,
  event,
} from "./auth";
import { once } from "./lib/idempotency";
import { bounded, summaries } from "./lib/demand";
import { lagosMidnight } from "./lib/constants";
import { tripView, finish, activeTrip } from "./assignments";
import { reconcileRecommendations } from "./recommendations";
function driverRow(d: Doc<"drivers">): AdminDriverRow {
  return {
    id: d._id,
    name: d.name,
    email: d.email,
    phone: d.phone,
    active: d.active,
    onTrip: !!d.activeAssignmentId,
    createdAt: iso(d.createdAt),
    lastLoginAt: nullable(d.lastLoginAt),
    bankName: d.bankName ?? null,
    accountNumber: d.accountNumber ?? null,
    accountName: d.accountName ?? null,
  };
}
function activityRow(e: Doc<"events">): ActivityEvent {
  return {
    id: e._id,
    actor: e.actor,
    action: e.action,
    message: e.message,
    pointId: e.pointId ?? null,
    at: iso(e.at),
  };
}
function requestRow(r: Doc<"requests">): AdminRequestRow {
  return {
    id: r._id,
    pointId: r.pointId,
    status:
      r.closedAt === undefined && r.expiresAt <= Date.now()
        ? "expired"
        : r.status,
    createdAt: iso(r.createdAt),
    expiresAt: iso(r.expiresAt),
    assignmentId: r.assignmentId ?? null,
  };
}
async function assignmentRow(
  c: QueryCtx,
  t: Doc<"assignments">,
): Promise<AdminAssignmentRow> {
  const d = await c.db.get(t.driverId);
  return {
    ...(await tripView(c, t)),
    driverId: t.driverId,
    driverName: d!.name,
    driverPhone: d!.phone,
  };
}
export async function overviewFor(
  c: QueryCtx,
  token: string,
): Promise<AdminOverviewResponse> {
  await requireAdmin(c, token);
  const rows = await summaries(c);
  const day = lagosMidnight(Date.now());
  const totals = await c.db
    .query("dailyStats")
    .withIndex("by_day", (q) => q.eq("day", day))
    .unique();
  let pickupsToday = totals?.pickups ?? 0,
    expiredToday = totals?.expired ?? 0,
    activeDrivers = 0;
  for await (const row of c.db
    .query("requests")
    .withIndex("unreported", (q) =>
      q.eq("counted", undefined).gte("closedAt", day),
    )) {
    if (row.status === "picked_up") pickupsToday++;
    if (row.status === "expired") expiredToday++;
  }
  for await (const _driver of c.db
    .query("drivers")
    .withIndex("by_active", (q) => q.eq("active", true)))
    activeDrivers++;
  const live = [];
  for await (const trip of c.db
    .query("assignments")
    .withIndex("open", (q) => q.eq("closedAt", undefined)))
    live.push(trip);
  return {
    serverTime: iso(),
    summaries: rows,
    stats: {
      waiting: rows.reduce((n, r) => n + r.available, 0),
      reserved: rows.reduce((n, r) => n + r.reserved, 0),
      enRoute: rows.reduce((n, r) => n + r.enRouteDrivers, 0),
      pickupsToday,
      expiredToday,
      activeDrivers,
    },
    liveAssignments: (
      await Promise.all(live.map((t) => assignmentRow(c, t)))
    ).filter((t) => t.reservedCount > 0),
    recentActivity: (
      await c.db.query("events").withIndex("by_at").order("desc").take(15)
    ).map(activityRow),
  };
}
export const overview = query({
  returns: output.overview,
  args: {},
  handler: async (c) => overviewFor(c, (await requireIdentity(c)).token),
});
type Filters = Record<string, string>;
async function page<T extends { _creationTime: number }, R>(
  rows: AsyncIterable<T>,
  match: (r: T) => boolean,
  serialize: (r: T) => R | Promise<R>,
): Promise<Paginated<R>> {
  const items: R[] = [];
  let scanned = 0;
  for await (const row of rows) {
    if (match(row)) items.push(await serialize(row));
    if (++scanned === 500 || items.length === 50)
      return {
        items,
        nextCursor: String(row._creationTime),
        serverTime: iso(),
      };
  }
  return { items, nextCursor: null, serverTime: iso() };
}
export async function history(
  c: QueryCtx,
  token: string,
  op: string,
  f: Filters,
) {
  await requireAdmin(c, token);
  const cursor = f.cursor ? Number(f.cursor) : Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(cursor)) fail("VALIDATION");
  const search = (s: string) =>
    !f.q || s.toLowerCase().includes(f.q.toLowerCase());
  const date = (n: number) =>
    (!f.from || n >= Date.parse(f.from)) &&
    (!f.to || n <= Date.parse(f.to) + (f.to.length === 10 ? 86399999 : 0));
  switch (op) {
    case "getAdminActivity":
      return page(
        c.db
          .query("events")
          .withIndex("by_creation_time", (q) => q.lt("_creationTime", cursor))
          .order("desc"),
        (e) =>
          (!f.actor || f.actor === e.actor) &&
          (!f.pointId || f.pointId === e.pointId) &&
          date(e.at),
        activityRow,
      );
    case "getAdminDrivers":
      return page(
        c.db
          .query("drivers")
          .withIndex("by_creation_time", (q) => q.lt("_creationTime", cursor))
          .order("desc"),
        (d) =>
          (!f.status || f.status === (d.active ? "active" : "inactive")) &&
          search([d.email, d.name, d.phone].join(" ")),
        driverRow,
      );
    case "getAdminAssignments":
      return page(
        c.db
          .query("assignments")
          .withIndex("by_creation_time", (q) => q.lt("_creationTime", cursor))
          .order("desc"),
        (t) =>
          (!f.driverId || f.driverId === t.driverId) &&
          (!f.status || f.status === t.status) &&
          (!f.pointId || f.pointId === t.pointId),
        (t) => assignmentRow(c, t),
      );
    case "getAdminRequests":
      return page(
        c.db
          .query("requests")
          .withIndex("by_creation_time", (q) => q.lt("_creationTime", cursor))
          .order("desc"),
        (r) =>
          (!f.status || f.status === requestRow(r).status) &&
          (!f.pointId || f.pointId === r.pointId) &&
          search(r._id) &&
          date(r.createdAt),
        requestRow,
      );
    default:
      fail("VALIDATION");
  }
}
function list(op: string) {
  return query({
    returns: output.history,
    args: { filters: v.record(v.string(), v.string()) },
    handler: async (c, { filters }) =>
      history(c, (await requireIdentity(c)).token, op, filters),
  });
}
export const requests = list("getAdminRequests"),
  assignments = list("getAdminAssignments"),
  drivers = list("getAdminDrivers"),
  activity = list("getAdminActivity");
const s = v.string(),
  base = { ...auth, idempotencyKey: s };
export const driverEmail = query({
  args: { secret: s, token: s, id: v.id("drivers") },
  returns: s,
  handler: async (c, a) => {
    guard(a.secret);
    await requireAdmin(c, a.token);
    const d = await c.db.get(a.id);
    if (!d) fail("VALIDATION");
    return d.email;
  },
});
export const createDriver = mutation({
  returns: output.driverCreated,
  args: {
    ...base,
    name: s,
    email: s,
    phone: s,
    hash: s,
    bankName: v.optional(s),
    accountNumber: v.optional(s),
    accountName: v.optional(s),
  },
  handler: async (c, a) => {
    guard(a.secret);
    const admin = await requireAdmin(c, a.token);
    const { name, email, phone, hash } = a;
    const bankName = a.bankName?.trim() || undefined;
    const accountNumber = a.accountNumber?.trim() || undefined;
    const accountName = a.accountName?.trim() || undefined;
    return once(
      c,
      "createDriver",
      admin._id,
      a.idempotencyKey,
      { name, email, phone, hash, bankName, accountNumber, accountName },
      async () => {
        if (
          !name.trim() ||
          !phone.trim() ||
          !email.includes("@") ||
          !hash ||
          (await c.db
            .query("userProfiles")
            .withIndex("by_email", (q) => q.eq("email", email))
            .first())
        )
          fail("VALIDATION");
        const createdAt = Date.now();
        const userId = await c.db.insert("userProfiles", {
          name,
          email,
          hash,
          active: true,
          authSubject: crypto.randomUUID(),
          role: "driver",
          createdAt,
          updatedAt: createdAt,
        });
        const id = await c.db.insert("drivers", {
          name,
          email,
          phone,
          active: true,
          userId,
          createdAt,
          bankName,
          accountNumber,
          accountName,
        });
        await event(
          c,
          "admin",
          "createDriver",
          "Driver account created",
          undefined,
          id,
        );
        return { ...driverRow((await c.db.get(id))!), serverTime: iso() };
      },
    );
  },
});
function updateDriver(op: "setDriverActive" | "resetDriverPassword") {
  return mutation({
    args: {
      ...base,
      driverId: v.id("drivers"),
      active: v.optional(v.boolean()),
      hash: v.optional(s),
    },
    handler: async (c, a) => {
      guard(a.secret);
      const admin = await requireAdmin(c, a.token);
      const { driverId, active, hash } = a;
      return once(
        c,
        op,
        admin._id,
        a.idempotencyKey,
        { driverId, active, hash },
        async () => {
          const d = await c.db.get(driverId);
          if (!d) fail("VALIDATION");
          if (op === "setDriverActive") {
            if (active === undefined) fail("VALIDATION");
            if (!active && d.activeAssignmentId)
              await finish(
                c,
                await activeTrip(c, d.activeAssignmentId),
                "admin",
                undefined,
                "Driver disabled",
              );
            await c.db.patch(d.userId, { active, updatedAt: Date.now() });
            await c.db.patch(driverId, {
              active,
              lastSeenAt: undefined,
              presenceSession: undefined,
            });
          } else {
            if (!hash) fail("VALIDATION");
            await c.db.patch(d.userId, { hash, updatedAt: Date.now() });
          }
          for (const session of await bounded(
            c.db
              .query("sessions")
              .withIndex("user", (q) => q.eq("user", d.userId))
              .take(101),
            100,
          ))
            await c.db.delete(session._id);
          await reconcileRecommendations(c);
          await event(
            c,
            "admin",
            op,
            op === "resetDriverPassword"
              ? "Password reset"
              : active
                ? "Driver enabled"
                : "Driver disabled",
            undefined,
            driverId,
          );
          return { serverTime: iso() };
        },
      );
    },
  });
}
export const setDriverActive = updateDriver("setDriverActive");
export const resetDriverPassword = updateDriver("resetDriverPassword");
export const forceCancelAssignment = mutation({
  args: { ...base, assignmentId: s, reason: s },
  handler: async (c, a) => {
    guard(a.secret);
    const admin = await requireAdmin(c, a.token);
    const { reason, assignmentId } = a;
    return once(
      c,
      "forceCancelAssignment",
      admin._id,
      a.idempotencyKey,
      { reason, assignmentId },
      async () => {
        if (!reason.trim() || reason.length > 300) fail("VALIDATION");
        await finish(
          c,
          await activeTrip(c, assignmentId),
          "admin",
          undefined,
          reason.trim(),
        );
        await reconcileRecommendations(c);
        return { serverTime: iso() };
      },
    );
  },
});
