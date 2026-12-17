import * as output from "./lib/validators";
import {
  mutation,
  query,
  internalMutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  auth,
  event,
  fail,
  guard,
  iso,
  requireIdentity,
  requireStudentDevice,
} from "./auth";
import { point } from "./schema";
import { v, type Infer } from "convex/values";
import { demand, summaries } from "./lib/demand";
import { once } from "./lib/idempotency";
import { REQUEST_EXPIRY_MS, DEVICE_COOLDOWN_MS } from "./lib/constants";
import { reconcileRecommendations } from "./recommendations";
import type { CreateRequestResponse, MeResponse } from "../types/api";
async function view(
  c: QueryCtx,
  r: Doc<"requests">,
): Promise<CreateRequestResponse> {
  return {
    ...(await receipt(c, r)),
    summary: (await demand(c, r.pointId)).summary,
  };
}
async function receipt(
  c: QueryCtx,
  r: Doc<"requests">,
): Promise<Omit<CreateRequestResponse, "summary">> {
  const status = r.assignmentId
    ? (await c.db.get(r.assignmentId))?.status
    : null;
  return {
    serverTime: iso(),
    request: {
      id: r._id,
      pointId: r.pointId,
      status: r.status,
      createdAt: iso(r.createdAt),
      expiresAt: iso(r.expiresAt),
      retryAt: iso(r.retryAt),
      assignmentStatus:
        status === "accepted" || status === "en_route" ? status : null,
    },
  };
}
export async function me(c: QueryCtx, device: string): Promise<MeResponse> {
  const d = await requireStudentDevice(c, device);
  const r = d?.lastRequestId ? await c.db.get(d.lastRequestId) : null;
  if (!r || r.retryAt <= Date.now())
    return { state: "none", serverTime: iso() };
  if (r.closedAt !== undefined || r.expiresAt <= Date.now())
    return {
      state: "cooldown",
      serverTime: iso(),
      retryAt: iso(r.retryAt),
      lastRequest: {
        pointId: r.pointId,
        status: r.closedAt === undefined ? "expired" : r.status,
        createdAt: iso(r.createdAt),
      },
    };
  return { state: "active", ...(await view(c, r)) };
}
export const getLocationSummaries = query({
  returns: output.locations,
  args: { connection: v.optional(v.string()) },
  handler: async (c) => ({ summaries: await summaries(c), serverTime: iso() }),
});
export const locationSummary = query({
  args: { pointId: point },
  returns: output.summary,
  handler: async (c, { pointId }) => (await demand(c, pointId)).summary,
});
export const getMeRequest = query({
  returns: output.studentState,
  args: {},
  handler: async (c) => me(c, (await requireIdentity(c)).device),
});
// Partition the same rolling 100/10s budget. A read of one lane only
// conflicts with writers in that lane. Probe spare lanes before rejecting.
async function chooseLane(c: MutationCtx, device: string, now: number) {
  const lanes = 20,
    windowMs = 10000;
  const recent = (lane: number | undefined, limit: number) =>
    c.db
      .query("requests")
      .withIndex("rate_lane", (q) =>
        q.eq("rateLane", lane).gt("createdAt", now - windowMs),
      )
      .take(limit);
  // Include requests written immediately before the index rollout.
  const old = await recent(undefined, 100);
  const first = (parseInt(device.slice(0, 6), 16) || 0) % lanes;
  // Use a different probe order per browser to spread contention near capacity.
  const steps = [1, 3, 7, 9, 11, 13, 17, 19];
  const step = steps[(parseInt(device.slice(6, 8), 16) || 0) % steps.length];
  const capacity = (lane: number) =>
    5 - old.filter((_, j) => j % lanes === lane).length;
  const primary = await recent(first, 5);
  if (primary.length < capacity(first)) return first;
  const rest = await Promise.all(
    Array.from({ length: lanes - 1 }, async (_, i) => {
      const lane = (first + (i + 1) * step) % lanes;
      return { lane, rows: await recent(lane, 5) };
    }),
  );
  for (const { lane, rows } of rest)
    if (rows.length < capacity(lane)) return lane;
  const times = [...old, ...primary, ...rest.flatMap((x) => x.rows)].map(
    (r) => r.createdAt,
  );
  return fail("RATE_LIMITED", Math.min(...times) + windowMs);
}

const args = { ...auth, pointId: point, idempotencyKey: v.string() };
type Submission = { [K in keyof typeof args]: Infer<(typeof args)[K]> };
async function submit(
  c: MutationCtx,
  { secret, device, pointId, idempotencyKey }: Submission,
  immediate: boolean,
): Promise<Infer<typeof output.receipt> | CreateRequestResponse> {
  guard(secret);
  const d = await requireStudentDevice(c, device);
  const now = Date.now();
  const deviceId = d
    ? d._id
    : await c.db.insert("devices", {
        tokenHash: device,
        createdAt: now,
        lastSeenAt: now,
      });
  return once(
    c,
    "createRequest",
    deviceId,
    idempotencyKey,
    { pointId },
    async () => {
      const r = d?.lastRequestId ? await c.db.get(d.lastRequestId) : null;
      if (r && r.retryAt > now)
        fail(
          r.closedAt === undefined && r.expiresAt > now
            ? "ACTIVE_REQUEST_EXISTS"
            : "DEVICE_COOLDOWN",
          r.retryAt,
        );
      const rateLane = await chooseLane(c, device, now);
      const expiresAt = now + REQUEST_EXPIRY_MS;
      const retryAt = now + DEVICE_COOLDOWN_MS;
      const requestId = await c.db.insert("requests", {
        deviceId,
        rateLane,
        pointId,
        idempotencyKey,
        createdAt: now,
        status: "waiting",
        expiresAt,
        retryAt,
      });
      await c.db.patch(deviceId, {
        lastSeenAt: now,
        lastRequestAt: now,
        lastRequestId: requestId,
      });
      await c.scheduler.runAt(expiresAt, internal.internal.expireRequest, {
        requestId,
      });
      // Recheck the pointer at 20 minutes so subscribed clients leave cooldown.
      await c.scheduler.runAt(retryAt, internal.internal.expireRequest, {
        requestId,
      });
      await event(
        c,
        "student",
        "createRequest",
        "Student joined queue",
        pointId,
      );
      const row = (await c.db.get(requestId))!;
      if (immediate) {
        await reconcileRecommendations(c);
        return view(c, row);
      }
      // One outstanding wake-up per burst. Concurrent inserts either see
      // this marker or retry when the worker removes it.
      const work = await c.db.query("offerWork").first();
      if (!work || work.createdAt <= now - 5000) {
        if (work) await c.db.delete(work._id);
        const id = await c.db.insert("offerWork", { createdAt: now });
        await c.scheduler.runAfter(350, internal.student.flushOffers, {
          work: id,
        });
      }
      return receipt(c, row);
    },
  );
}

// Existing integrations receive the full snapshot. A receipt may have
// originated on the new path during a rolling deployment.
export const createRequest = mutation({
  args,
  returns: output.created,
  handler: async (c, a): Promise<CreateRequestResponse> => {
    const r = await submit(c, a, true);
    return {
      ...r,
      summary:
        "summary" in r ? r.summary : (await demand(c, a.pointId)).summary,
    };
  },
});

// The gateway reads demand after commit so a changed queue cannot abort a join.
export const enqueue = mutation({
  args,
  returns: output.receipt,
  handler: async (c, a) => {
    const { serverTime, request } = await submit(c, a, false);
    return { serverTime, request };
  },
});

export const flushOffers = internalMutation({
  args: { work: v.id("offerWork") },
  returns: v.null(),
  handler: async (c, { work }) => {
    if (!(await c.db.get(work))) return null;

    await reconcileRecommendations(c);
    await c.db.delete(work);
    return null;
  },
});
