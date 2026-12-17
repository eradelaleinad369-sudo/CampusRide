import { ConvexClient } from "convex/browser";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
const site = "http://127.0.0.1:3020";
const stats = (a) =>
  [0.5, 0.95, 1].map((p) =>
    Math.round(a.sort((a, b) => a - b)[Math.ceil(a.length * p) - 1]),
  );
async function batch(n, parallel, fn) {
  const accepted = [],
    times = [],
    counts = {};
  let i = 0,
    start = performance.now();
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (i < n) {
        const j = i++,
          s = performance.now();
        let code;
        try {
          code = await fn(j);
        } catch (e) {
          code = e.name;
        }
        const elapsed = performance.now() - s;
        times.push(elapsed);
        if (code === "ok") accepted.push(elapsed);
        counts[code] = (counts[code] || 0) + 1;
      }
    }),
  );
  console.log({
    n,
    parallel,
    counts,
    ms: Math.round(performance.now() - start),
    p50_p95_max: stats(times),
    success_p95: accepted.length ? stats(accepted)[1] : undefined,
  });
  return counts;
}
async function api(op, input = {}, cookie = "") {
  const r = await fetch(site + "/api/ride", {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      "x-campusride": "1",
      origin: site,
      cookie,
    },
    body: JSON.stringify({ op, input }),
    signal: AbortSignal.timeout(20000),
  });
  return {
    data: await r.json(),
    cookie: r.headers.get("set-cookie")?.split(";")[0],
  };
}
// Refuse to write if the local Next server points to a hosted deployment.
const probe = await api("identity");
const issuer = JSON.parse(
  Buffer.from(probe.data.jwt.split(".")[1], "base64url"),
).iss;
if (issuer !== "http://127.0.0.1:3230") throw Error("Local simulation only");
const cookies = [],
  ids = new Set(),
  clients = [],
  latest = [],
  seen = [];
await batch(200, 20, async (i) => {
  let r = await fetch(
    site + ["/", "/admin/login", "/driver/login", "/help"][i % 4],
  );
  await r.text();
  return r.status;
});
await batch(180, 20, async (i) => {
  const r = await api("identity");
  cookies[i] = r.cookie;
  return r.cookie && r.data.jwt ? "ok" : "bad";
});
if (new Set(cookies).size !== 180) throw Error("identity");
try {
  for (let i = 0; i < 50; i++) {
    let c = new ConvexClient("http://127.0.0.1:3230");
    clients.push(c);
    c.onUpdate(
      "student:getLocationSummaries",
      {},
      (d) => {
        latest[i] = d.summaries.reduce((s, x) => s + x.available, 0);
        seen[i] = performance.now();
      },
      console.error,
    );
  }
  for (let i = 0; i < 100 && seen.filter(Boolean).length < 50; i++)
    await sleep(50);
  if (seen.filter(Boolean).length !== 50) throw Error("Listeners unavailable");
  const base = latest[0];
  console.log("listeners", seen.filter(Boolean).length, "base", base);
  async function submit(i) {
    const { data: d } = await api(
      "createRequest",
      {
        pointId: ["uphill", "downhill", "agric"][i % 3],
        idempotencyKey: randomUUID(),
      },
      cookies[i],
    );
    if (d.error) return d.error.code;
    const r = d.request;
    ids.add(r.id);
    return Date.parse(r.retryAt) - Date.parse(r.createdAt) === 1200000 &&
      Date.parse(r.expiresAt) - Date.parse(r.createdAt) === 600000
      ? "ok"
      : "wrong timers";
  }
  for (const [n, c, offset] of [
    [20, 2, 0],
    [160, 40, 20],
  ]) {
    if (offset) await sleep(10500);
    const result = await batch(n, c, (i) => submit(i + offset));
    let end = performance.now();
    for (
      let i = 0;
      i < 100 && latest.filter((x) => x === base + ids.size).length < 50;
      i++
    )
      await sleep(50);
    console.log(
      "unique",
      ids.size,
      "synced",
      latest.filter((x) => x === base + ids.size).length,
      "last update ms after batch",
      Math.max(0, Math.round(Math.max(...seen) - end)),
    );
    if (
      result.ok !== Math.min(n, 100) ||
      (result.RATE_LIMITED ?? 0) !== Math.max(n - 100, 0) ||
      latest.filter((x) => x === base + ids.size).length !== 50
    )
      throw Error("Unexpected submission totals or stale subscribers");
  }
  if ((await batch(10, 10, submit)).ACTIVE_REQUEST_EXISTS !== 10)
    throw Error("Duplicate admission");
} finally {
  await Promise.all(clients.map((c) => c.close()));
}
