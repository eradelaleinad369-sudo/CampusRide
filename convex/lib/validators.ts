import { v } from "convex/values";
import {
  point,
  requestStatus,
  assignmentStatus,
  choices,
  actor,
} from "../schema";
const n = v.number(),
  s = v.string(),
  b = v.boolean(),
  nullable = v.union(v.null(), s);
export const clock = { serverTime: s };
export const summary = v.object({
  pointId: point,
  available: n,
  reserved: n,
  enRouteDrivers: n,
  oldestWaitSeconds: v.union(n, v.null()),
  recommendationEligible: b,
  updatedAt: s,
});
export const locations = v.object({ ...clock, summaries: v.array(summary) });
const last = { pointId: point, status: requestStatus, createdAt: s };
const current = {
  ...clock,
  request: v.object({
    ...last,
    id: s,
    expiresAt: s,
    retryAt: s,
    assignmentStatus: v.union(
      v.null(),
      choices("accepted", "en_route", "completed"),
    ),
  }),
  summary,
};
export const receipt = v.object({ ...clock, request: current.request });
export const created = v.object(current);
export const studentState = v.union(
  v.object({ ...clock, state: v.literal("none") }),
  v.object({
    ...clock,
    state: v.literal("cooldown"),
    retryAt: s,
    lastRequest: v.object(last),
  }),
  v.object({ ...current, state: v.literal("active") }),
);
const trip = {
  id: s,
  pointId: point,
  status: assignmentStatus,
  reservedCount: n,
  initialReservedCount: n,
  acceptedAt: s,
  enRouteAt: nullable,
  closedAt: nullable,
};
export const assignment = v.object({ ...clock, assignment: v.object(trip) });
export const offer = v.union(
  v.null(),
  v.object({ pointId: point, available: n, oldestWaitSeconds: n }),
);
const driverProfile = v.object({
  id: s,
  name: s,
  email: s,
  bankName: v.optional(v.union(v.null(), s)),
  accountNumber: v.optional(v.union(v.null(), s)),
  accountName: v.optional(v.union(v.null(), s)),
});

export const dashboard = v.object({
  ...clock,
  summaries: v.array(summary),
  assignment: v.union(v.object(trip), v.null()),
  recommendation: offer,
  driver: v.optional(v.union(driverProfile, v.null())),
});
const activity = v.object({
  id: s,
  actor,
  action: s,
  message: s,
  pointId: v.union(v.null(), point),
  at: s,
});
const adminTrip = v.object({
  ...trip,
  driverId: s,
  driverName: s,
  driverPhone: s,
});
export const overview = v.object({
  ...clock,
  stats: v.object({
    waiting: n,
    reserved: n,
    enRoute: n,
    pickupsToday: n,
    expiredToday: n,
    activeDrivers: n,
  }),
  summaries: v.array(summary),
  liveAssignments: v.array(adminTrip),
  recentActivity: v.array(activity),
});
const driver = {
  id: s,
  name: s,
  email: s,
  phone: s,
  active: b,
  onTrip: b,
  createdAt: s,
  lastLoginAt: nullable,
  bankName: v.optional(v.union(v.null(), s)),
  accountNumber: v.optional(v.union(v.null(), s)),
  accountName: v.optional(v.union(v.null(), s)),
};
export const driverCreated = v.object({ ...clock, ...driver });
export const history = v.object({
  ...clock,
  items: v.array(
    v.union(
      v.object(driver),
      activity,
      adminTrip,
      v.object({ ...last, id: s, expiresAt: s, assignmentId: nullable }),
    ),
  ),
  nextCursor: nullable,
});
