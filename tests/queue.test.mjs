import { convexTest } from "convex-test";
import { test, expect, vi, afterEach } from "vitest";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import { lagosMidnight } from "../convex/lib/constants";
const modules = import.meta.glob("../convex/**/*.{ts,js}");
const key = () => crypto.randomUUID();
const pointId = "agric";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
async function setup(count = 1) {
  vi.useFakeTimers();
  const secret = "local-test";
  vi.stubEnv("RIDE_SECRET", secret);
  const t = convexTest(schema, modules);
  const auth = (token, device = "anonymous") => ({ secret, token, device });
  const as = (session, subject = "anonymous") =>
    t.withIdentity({ session, subject });
  const read = (session = "d0") => as(session).query(api.driver.dashboard, {});
  const me = (device) => as("", device).query(api.student.getMeRequest, {});
  const join = (device = key(), idempotencyKey = key(), p = pointId) =>
    t.mutation(api.student.createRequest, {
      ...auth("", device),
      pointId: p,
      idempotencyKey,
    });
  const batch = (n) => Promise.all(Array.from({ length: n }, () => join()));
  const act = (op, input = {}, token = "d0") =>
    t.mutation(api.driver[op], {
      ...auth(token),
      idempotencyKey: key(),
      ...input,
    });
  const accept = (token, idempotencyKey = key()) =>
    act("acceptAssignment", { pointId, idempotencyKey }, token);
  const admin = (op, input = {}) =>
    t.mutation(api.admin[op], {
      ...auth("admin"),
      idempotencyKey: key(),
      ...input,
    });
  const rows = (table) => t.run((c) => c.db.query(table).collect());
  const presence = (token, visible = true) =>
    t.mutation(api.recommendations.presence, { ...auth(token), visible });
  await t.mutation(internal.write.bootstrap, {
    email: "admin@test",
    hash: "hash",
  });
  const login = (token) =>
    t.mutation(api.write.login, {
      secret,
      token,
      role: token === "admin" ? "admin" : "driver",
      hash: "hash",
      email: token + "@test",
    });
  await login("admin");
  const ids = [];
  for (let n = 0; n < count; n++) {
    const token = "d" + n;
    ids.push(
      (
        await admin("createDriver", {
          email: token + "@test",
          name: token,
          hash: "hash",
          phone: "1",
        })
      ).id,
    );
    await login(token);
    await presence(token);
  }
  const sweep = () => t.mutation(internal.internal.expireRequests, {});
  const pending = async () =>
    (await rows("recommendationOffers")).filter((o) => o.status === "pending");
  async function reserve() {
    await batch(4);
    return (await accept()).assignment.id;
  }
  return {
    t,
    auth,
    as,
    read,
    me,
    join,
    batch,
    act,
    accept,
    admin,
    rows,
    presence,
    ids,
    sweep,
    pending,
    reserve,
    login,
  };
}
test("B-001 B-002 B-005 B-006 B-023 device isolation and key ownership", async () => {
  const { join, me } = await setup();
  const k = key(),
    r = await join("one", k);
  expect(r.request.status).toBe("waiting");
  expect(await join("one", k)).toEqual(r);
  await expect(join("one", k, "uphill")).rejects.toThrow(/VALIDATION/);
  await expect(join("two", k)).rejects.toThrow(/FORBIDDEN/);
  await expect(join("one")).rejects.toThrow(/ACTIVE_REQUEST_EXISTS/);
  await expect(join("two", key(), "invalid")).rejects.toThrow();
  expect((await me("two")).state).toBe("none");
  expect((await me("one")).request.id).toBe(r.request.id);
});
test("B-003 B-004 B-033 deadline and repeated scheduled calls", async () => {
  const { join, me, t, rows } = await setup();
  const { request } = await join("one");
  expect(Date.parse(request.retryAt) - Date.parse(request.createdAt)).toBe(
    1_200_000,
  );
  expect(Date.parse(request.expiresAt) - Date.parse(request.createdAt)).toBe(
    600_000,
  );
  const expire = () =>
    t.mutation(internal.internal.expireRequest, { requestId: request.id });
  await expire();
  expect((await me("one")).state).toBe("active");
  const deadline = Date.parse(request.expiresAt);
  vi.setSystemTime(deadline - 100);
  expect((await me("one")).state).toBe("active");
  vi.setSystemTime(deadline);
  expect(await me("one")).toMatchObject({
    state: "cooldown",
    retryAt: request.retryAt,
    lastRequest: { status: "expired" },
  });
  await expect(join("one")).rejects.toThrow(/DEVICE_COOLDOWN/);
  expect(
    (await t.query(api.student.getLocationSummaries, {})).summaries.every(
      (x) => x.available === 0,
    ),
  ).toBe(true);
  await Promise.all([expire(), expire()]);
  expect(
    (await rows("events")).filter((e) => e.action === "expired"),
  ).toHaveLength(1);
  vi.setSystemTime(Date.parse(request.retryAt) - 100);
  await expect(join("one")).rejects.toThrow(/DEVICE_COOLDOWN/);
  vi.setSystemTime(Date.parse(request.retryAt));
  await expire();
  expect((await me("one")).state).toBe("none");
  await join("one");
});
test("B-007 B-008 B-009 B-026 capacity, ignore and absence", async () => {
  const { batch, pending, presence, t, auth, read } = await setup(3);
  await batch(3);
  expect(await pending()).toHaveLength(0);
  await batch(1);
  expect(await pending()).toHaveLength(1);
  expect((await read("d1")).recommendation).toBeNull();
  await t.mutation(api.recommendations.ignoreRecommendation, {
    ...auth("d0"),
    idempotencyKey: key(),
    pointId,
  });
  expect((await read()).recommendation).toBeNull();
  await batch(4);
  expect(await pending()).toHaveLength(2);
  await presence("d1", false);
  expect(await pending()).toHaveLength(1);
});
test("B-010 B-011 B-012 B-032 concurrent submissions, FIFO, disjoint assignments, replay", async () => {
  const { batch, join, accept, rows } = await setup(3);
  const duplicates = await Promise.allSettled([join("same"), join("same")]);
  expect(duplicates.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await batch(7);
  const k = key();
  const results = await Promise.allSettled([
    accept("d0", k),
    accept("d1"),
    accept("d2"),
    accept("d0", k),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
  expect(results[0]).toEqual(results[3]);
  const trips = await rows("assignments");
  expect(trips).toHaveLength(2);
  expect(new Set(trips.map((t) => t.driverId)).size).toBe(2);
  const all = trips.flatMap((t) => t.reservedRequestIds);
  expect(new Set(all).size).toBe(8);
  expect(all).toEqual((await rows("requests")).map((r) => r._id));
  await expect(accept("d0")).rejects.toThrow(/ASSIGNMENT_CONFLICT/);
});
test("B-013 B-014 B-015 B-024 B-029 pickup counts and cooldown", async () => {
  const { join, batch, act, accept, me, rows, read } = await setup(2);
  await join("one");
  await batch(3);
  const assignmentId = (await accept()).assignment.id;
  const input = {
    assignmentId,
    expectedReservedCount: 4,
    idempotencyKey: key(),
  };
  await expect(act("completePickup", input)).rejects.toThrow(
    /ASSIGNMENT_STATE_INVALID/,
  );
  await expect(act("markEnRoute", { assignmentId }, "d1")).rejects.toThrow(
    /FORBIDDEN/,
  );
  await act("markEnRoute", { assignmentId });
  expect((await me("one")).request.assignmentStatus).toBe("en_route");
  const [a, b] = await Promise.all([
    act("completePickup", input),
    act("completePickup", input),
  ]);
  expect(a).toEqual(b);
  await expect(join("one")).rejects.toThrow(/DEVICE_COOLDOWN/);
  expect((await read()).assignment).toBeNull();
  expect((await rows("requests")).every((r) => r.status === "picked_up")).toBe(
    true,
  );
});
test.each([1, 2, 4])("B-017 B-018 minimum three with %i expired", async (n) => {
  const { batch, accept, act, sweep, read, presence, rows } = await setup();
  await batch(n);
  vi.setSystemTime(Date.now() + 10000);
  await batch(4 - n);
  const assignmentId = (await accept()).assignment.id;
  await act("markEnRoute", { assignmentId });
  vi.setSystemTime(Date.now() + 591_000);
  await sweep();
  const { assignment } = await read();
  if (n === 4) {
    expect(assignment).toBeNull();
    expect((await rows("assignments"))[0].status).toBe("auto_cancelled");
    return;
  }
  expect(assignment.reservedCount).toBe(4 - n);
  const pick = (expectedReservedCount) =>
    act("completePickup", { assignmentId, expectedReservedCount });
  await expect(pick(4)).rejects.toThrow(/ASSIGNMENT_STATE_INVALID/);
  if (n === 1) expect((await pick(3)).assignment.status).toBe("completed");
  else await expect(pick(2)).rejects.toThrow(/ASSIGNMENT_STATE_INVALID/);
});
test.each(["cancel", "force", "disable"])(
  "B-016 B-019 B-020 B-031 release via %s",
  async (mode) => {
    const { reserve, admin, act, rows, ids, read } = await setup();
    const assignmentId = await reserve(),
      before = await rows("requests");
    if (mode === "cancel") await act("cancelAssignment", { assignmentId });
    if (mode === "force") {
      await expect(
        admin("forceCancelAssignment", { assignmentId, reason: " " }),
      ).rejects.toThrow(/VALIDATION/);
      await admin("forceCancelAssignment", {
        assignmentId,
        reason: "Vehicle unavailable",
      });
    }
    if (mode === "disable") {
      await admin("setDriverActive", { driverId: ids[0], active: false });
      await expect(read()).rejects.toThrow(/UNAUTHORIZED/);
    }
    const after = await rows("requests");
    expect(after.every((r) => r.status === "waiting" && !r.assignmentId)).toBe(
      true,
    );
    expect(after.map((r) => r.expiresAt)).toEqual(
      before.map((r) => r.expiresAt),
    );
  },
);
test("B-021 B-022 B-031 auth boundaries, rate limit and password reset", async () => {
  const { as, t, read, ids, admin } = await setup();
  await expect(read("missing")).rejects.toThrow(/UNAUTHORIZED/);
  await expect(t.query(api.student.getMeRequest, {})).rejects.toThrow(
    /UNAUTHORIZED/,
  );
  await expect(as("d0").query(api.admin.overview, {})).rejects.toThrow(
    /FORBIDDEN/,
  );
  await admin("resetDriverPassword", { driverId: ids[0], hash: "changed" });
  await expect(read()).rejects.toThrow(/UNAUTHORIZED/);
  for (let n = 0; n < 6; n++)
    expect(
      (
        await t.mutation(api.write.login, {
          email: "d0@test",
          token: "bad",
          hash: "wrong",
          role: "driver",
          secret: "local-test",
        })
      ).error,
    ).toBe(n === 5 ? "RATE_LIMITED" : "INVALID_CREDENTIALS");
});
test("B-025 offer expires, moves to another driver, overdue requests cannot be reserved", async () => {
  const { batch, rows, pending, t, presence, accept } = await setup(2);
  await batch(4);
  const [o] = await pending();
  vi.setSystemTime(o.expiresAt + 1);
  await presence("d1");
  await t.mutation(internal.recommendations.expireRecommendation, {
    offerId: o._id,
  });
  expect((await rows("recommendationOffers"))[0].status).toBe("expired");
  expect(await pending()).toHaveLength(1);
  vi.setSystemTime(Date.now() + 600_000);
  await presence("d1");
  await expect(accept("d1")).rejects.toThrow(/NO_ELIGIBLE_PASSENGERS/);
});
test("B-034 ISO dates, Lagos boundary, pagination and safe serializers", async () => {
  const { as, join, ids } = await setup();
  await join();
  const admin = as("admin");
  const overview = await admin.query(api.admin.overview, {});
  expect(overview.stats.waiting).toBe(1);
  expect(overview.summaries).toHaveLength(3);
  const drivers = await admin.query(api.admin.drivers, {
    filters: { status: "active" },
  });
  expect(drivers.items[0].id).toBe(ids[0]);
  expect(drivers.items[0]).not.toHaveProperty("hash");
  const requests = await admin.query(api.admin.requests, {
    filters: { pointId },
  });
  expect(requests.items[0].createdAt).toMatch(/Z$/);
  expect(requests.items[0]).not.toHaveProperty("deviceId");
  expect(requests.nextCursor).toBeNull();
  expect(lagosMidnight(Date.parse("2026-01-01T23:10Z"))).toBe(
    Date.parse("2026-01-01T23:00Z"),
  );
});
test("expiry callback ends early pickup cooldown and preserves history", async () => {
  const { join, batch, accept, act, t, rows, me } = await setup();
  const { request } = await join("first");
  await batch(3);
  const assignmentId = (await accept()).assignment.id;
  await act("markEnRoute", { assignmentId });
  await act("completePickup", { assignmentId, expectedReservedCount: 4 });
  expect((await me("first")).state).toBe("cooldown");
  vi.setSystemTime(Date.parse(request.retryAt) + 1);
  await t.mutation(internal.internal.expireRequest, { requestId: request.id });
  expect((await rows("devices"))[0].lastRequestId).toBeUndefined();
  expect((await rows("requests"))[0].status).toBe("picked_up");
  expect((await me("first")).state).toBe("none");
});
test("B-026 decreasing demand withdraws excess offers and prevents stale acceptance", async () => {
  const { join, batch, presence, pending, sweep, accept } = await setup(2);
  await presence("d0", false);
  await presence("d1", false);
  await join();
  vi.setSystemTime(Date.now() + 20000);
  await batch(7);
  vi.setSystemTime(Date.now() + 575_000);
  await presence("d0");
  await presence("d1");
  expect(await pending()).toHaveLength(2);
  vi.setSystemTime(Date.now() + 6000);
  await sweep();
  expect(await pending()).toHaveLength(1);
  await expect(accept("d1")).rejects.toThrow(/NO_ELIGIBLE_PASSENGERS/);
});
test("migrating legacy admin once preserves credentials and role", async () => {
  const t = convexTest(schema, modules);
  await t.run((c) =>
    c.db.insert("users", {
      email: "pilot@test",
      name: "Pilot",
      role: "admin",
      active: true,
      phone: "",
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
      hash: "legacy-test",
    }),
  );
  await t.mutation(internal.write.migrateAdministrator, {});
  await t.mutation(internal.write.migrateAdministrator, {});
  const profiles = await t.run((c) => c.db.query("userProfiles").collect());
  expect(profiles).toHaveLength(1);
  expect(profiles[0]).toMatchObject({
    hash: "legacy-test",
    role: "admin",
    active: true,
  });
});

test("a longer original deadline does not move a waiting rider behind newer requests", async () => {
  const { t, join, batch, accept, rows } = await setup();
  const { request } = await join("legacy");
  await t.run((c) =>
    c.db.patch(request.id, { expiresAt: Date.parse(request.retryAt) }),
  );
  vi.setSystemTime(Date.now() + 1000);
  await batch(4);
  await accept();
  expect(
    (await rows("requests")).find((r) => r._id === request.id).status,
  ).toBe("reserved");
});

test("scheduled expiry removes demand at 10 minutes and wakes the device at 20", async () => {
  const { t, join, rows, me } = await setup(0);
  const { request } = await join("student");
  await vi.advanceTimersByTimeAsync(
    Date.parse(request.expiresAt) - Date.now() + 10,
  );
  await t.finishInProgressScheduledFunctions();
  expect((await rows("requests"))[0].status).toBe("expired");
  expect((await me("student")).state).toBe("cooldown");
  expect((await rows("devices"))[0].lastRequestId).toBeDefined();
  await vi.advanceTimersByTimeAsync(600_000);
  await t.finishInProgressScheduledFunctions();
  expect((await rows("devices"))[0].lastRequestId).toBeUndefined();
  expect((await me("student")).state).toBe("none");
});

test("gateway retries share one receipt and one scheduled offer pass", async () => {
  const { t, auth, rows, pending, accept } = await setup(3);
  const input = (device) => ({
    ...auth("", device),
    pointId,
    idempotencyKey: key(),
  });
  const first = input("first");
  const enqueue = (args) => t.mutation(api.student.enqueue, args);
  const receipts = await Promise.all(
    [first, first, ...Array.from({ length: 7 }, () => input(key()))].map(
      enqueue,
    ),
  );
  expect(receipts[0]).toEqual(receipts[1]);
  expect(new Set(receipts.map((r) => r.request.id)).size).toBe(8);
  expect((await t.mutation(api.student.createRequest, first)).request).toEqual(
    receipts[0].request,
  );
  expect(await rows("offerWork")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(400);
  await t.finishInProgressScheduledFunctions();
  expect(await rows("offerWork")).toHaveLength(0);
  const offers = await pending();
  expect(offers).toHaveLength(2);
  const trips = await Promise.all([accept("d0"), accept("d1")]);
  expect(trips.map((x) => x.assignment.reservedCount)).toEqual([4, 4]);
  expect(
    new Set((await rows("assignments")).flatMap((x) => x.reservedRequestIds))
      .size,
  ).toBe(8);
});

test("one rolling budget across all lanes, including legacy requests", async () => {
  const { t, auth, rows } = await setup(0);
  const enqueue = () =>
    t.mutation(api.student.enqueue, {
      ...auth("", key()),
      pointId,
      idempotencyKey: key(),
    });
  const first = await enqueue();
  await t.run((c) => c.db.patch(first.request.id, { rateLane: undefined }));
  await Promise.all(Array.from({ length: 99 }, enqueue));
  await expect(enqueue()).rejects.toThrow(/RATE_LIMITED/);
  expect(await rows("requests")).toHaveLength(100);
  vi.setSystemTime(Date.parse(first.request.createdAt) + 10000);
  await enqueue();
  expect(await rows("requests")).toHaveLength(101);
});

test("Lagos daily stats include compacted and new terminal rows exactly once", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-04T22:55:00Z"));
  const { t, as, join } = await setup(0);
  const overview = () => as("admin").query(api.admin.overview, {});
  const close = async (status) => {
    const r = await join();
    await t.run((c) =>
      c.db.patch(r.request.id, { status, closedAt: Date.now() }),
    );
  };
  await close("picked_up");
  const compact = () => t.mutation(internal.internal.compactToday, {});
  await compact();
  await close("expired");
  const counts = { pickupsToday: 1, expiredToday: 1 };
  expect((await overview()).stats).toMatchObject(counts);
  await compact();
  await compact();
  expect((await overview()).stats).toMatchObject(counts);
  vi.setSystemTime(lagosMidnight(Date.now()) + 86400000);
  expect((await overview()).stats).toMatchObject({
    pickupsToday: 0,
    expiredToday: 0,
  });
});

test("new offers rank by demand and keep the fourth driver free until another group exists", async () => {
  const { t, auth, pending } = await setup(4);
  for (const [pointId, n] of [
    ["agric", 3],
    ["downhill", 7],
    ["uphill", 8],
  ]) {
    for (let i = 0; i < n; i++)
      await t.mutation(api.student.enqueue, {
        ...auth("", key()),
        pointId,
        idempotencyKey: key(),
      });
  }
  await t.mutation(internal.internal.expireRecommendations, {});
  expect((await pending()).map((o) => o.pointId)).toEqual([
    "uphill",
    "uphill",
    "downhill",
  ]);
  await t.mutation(api.student.enqueue, {
    ...auth("", key()),
    pointId: "agric",
    idempotencyKey: key(),
  });
  await vi.advanceTimersByTimeAsync(400);
  await t.finishInProgressScheduledFunctions();
  expect((await pending()).map((o) => o.pointId)).toEqual([
    "uphill",
    "uphill",
    "downhill",
    "agric",
  ]);
});

test("overview crosses the former queue and daily count limits", async () => {
  const { t, as } = await setup(0);
  await t.run(async (c) => {
    const now = Date.now();
    await c.db.insert("dailyStats", {
      day: lagosMidnight(now),
      pickups: 4000,
      expired: 1001,
    });
    for (let i = 0; i < 1001; i++) {
      const deviceId = await c.db.insert("devices", {
        tokenHash: key(),
        createdAt: now,
        lastSeenAt: now,
      });
      await c.db.insert("requests", {
        pointId,
        deviceId,
        status: "waiting",
        createdAt: now,
        expiresAt: now + 600000,
        retryAt: now + 1200000,
        idempotencyKey: key(),
      });
    }
  });
  const result = await as("admin").query(api.admin.overview, {});
  expect(result.stats).toMatchObject({
    waiting: 1001,
    pickupsToday: 4000,
    expiredToday: 1001,
  });
});
