import { defineSchema, defineTable as table } from "convex/server";
import { v } from "convex/values";
import { PICKUP_POINTS } from "./lib/constants";
const s = v.string(),
  n = v.number(),
  b = v.boolean(),
  opt = v.optional,
  driver = v.id("drivers"),
  trip = v.id("assignments"),
  request = v.id("requests");
export const choices = <T extends string>(...values: T[]) =>
  v.union(...values.map((x) => v.literal(x)));
export const point = choices(...PICKUP_POINTS),
  role = choices("driver", "admin"),
  actor = choices("driver", "admin", "student", "system");
export const requestStatus = choices(
    "waiting",
    "reserved",
    "expired",
    "picked_up",
    "cancelled",
  ),
  assignmentStatus = choices(
    "accepted",
    "en_route",
    "completed",
    "cancelled",
    "auto_cancelled",
  );
export default defineSchema({
  // Read only during the original pilot administrator migration.
  users: table({
    email: s,
    name: s,
    phone: s,
    role,
    hash: s,
    active: b,
    lastLoginAt: v.union(s, v.null()),
    createdAt: s,
  }).index("email", ["email"]),
  userProfiles: table({
    authSubject: s,
    name: s,
    email: s,
    role,
    hash: s,
    active: b,
    createdAt: n,
    updatedAt: n,
  })
    .index("by_auth_subject", ["authSubject"])
    .index("by_email", ["email"])
    .index("by_role", ["role"]),
  drivers: table({
    userId: v.id("userProfiles"),
    name: s,
    email: s,
    phone: s,
    active: b,
    activeAssignmentId: opt(trip),
    lastSeenAt: opt(n),
    lastLoginAt: opt(n),
    createdAt: n,
    presenceSession: opt(v.id("sessions")),
    skipUntil: opt(v.record(s, n)),
    // Driver payout details (nullable/optional for legacy rows).
    bankName: opt(s),
    accountNumber: opt(s),
    accountName: opt(s),
  })
    .index("by_user", ["userId"])
    .index("by_email", ["email"])
    .index("by_active", ["active"])
    .index("presence", ["active", "lastSeenAt"]),
  sessions: table({ token: s, user: v.id("userProfiles"), until: n })
    .index("token", ["token"])
    .index("user", ["user"])
    .index("until", ["until"]),
  attempts: table({ email: s, count: n, until: n })
    .index("email", ["email"])
    .index("until", ["until"]),
  devices: table({
    tokenHash: s,
    createdAt: n,
    lastSeenAt: n,
    lastRequestAt: opt(n),
    lastRequestId: opt(request),
  }).index("by_token", ["tokenHash"]),
  offerWork: table({ createdAt: n }),
  dailyStats: table({ day: n, pickups: n, expired: n }).index("by_day", [
    "day",
  ]),
  requests: table({
    counted: opt(b),
    rateLane: opt(n),
    deviceId: v.id("devices"),
    pointId: point,
    status: requestStatus,
    createdAt: n,
    expiresAt: n,
    retryAt: n,
    assignmentId: opt(trip),
    reservedAt: opt(n),
    closedAt: opt(n),
    idempotencyKey: s,
  })
    .index("by_status_point_created", ["status", "pointId", "createdAt"])
    .index("by_status_point_expiry", ["status", "pointId", "expiresAt"])
    .index("by_status_expiry", ["status", "expiresAt"])
    .index("by_device", ["deviceId"])
    .index("by_assignment", ["assignmentId"])
    .index("by_idempotency", ["idempotencyKey"])
    .index("closed", ["closedAt"])
    .index("unreported", ["counted", "closedAt"])
    .index("rate_lane", ["rateLane", "createdAt"])
    .index("created", ["createdAt"]),
  assignments: table({
    driverId: driver,
    pointId: point,
    status: assignmentStatus,
    initialReservedCount: n,
    reservedRequestIds: v.array(request),
    acceptedAt: n,
    enRouteAt: opt(n),
    closedAt: opt(n),
    cancelReason: opt(s),
    cancelledBy: opt(choices("driver", "admin", "system")),
    idempotencyKey: s,
  })
    .index("by_driver_status", ["driverId", "status"])
    .index("by_status_acceptedAt", ["status", "acceptedAt"])
    .index("by_point_status", ["pointId", "status"])
    .index("by_idempotency", ["idempotencyKey"])
    .index("open", ["closedAt"]),
  recommendationOffers: table({
    driverId: driver,
    pointId: point,
    status: choices("pending", "accepted", "ignored", "expired", "invalidated"),
    createdAt: n,
    expiresAt: n,
    respondedAt: opt(n),
    assignmentId: opt(trip),
  })
    .index("by_driver_status", ["driverId", "status"])
    .index("by_point_status", ["pointId", "status"])
    .index("by_status_expiry", ["status", "expiresAt"]),
  events: table({
    actor,
    action: s,
    message: s,
    pointId: opt(point),
    subjectId: opt(s),
    at: n,
  })
    .index("by_at", ["at"])
    .index("by_actor_at", ["actor", "at"])
    .index("by_point_at", ["pointId", "at"]),
  idempotencyKeys: table({
    scope: s,
    key: s,
    subjectId: s,
    inputHash: s,
    resultJson: s,
    createdAt: n,
  })
    .index("by_scope_key", ["scope", "key"])
    .index("by_created", ["createdAt"]),
});
