import { NextRequest, NextResponse } from "next/server";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import { digest, passwordHash, issueToken } from "@/lib/auth/crypto";
import { SESSION_COOKIE, SESSION_HINT_COOKIE } from "@/lib/auth/session";
import { randomBytes } from "node:crypto";

// Smooth local bursts without relying on process memory for correctness.
// Each server instance has its own bounded FIFO. Convex enforces all limits.
const waiting: Array<() => void> = [];
let running = 0;
async function admit<T>(write: () => Promise<T>): Promise<T> {
  if (running < 6) running++;
  else {
    if (waiting.length >= 128)
      throw new ConvexError({
        code: "RATE_LIMITED",
        message: "Busy. Try again shortly.",
      });
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  try {
    return await write();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

// A failed write or a lost response can safely replay the same device/key.
// Domain errors (including rate limits) must reach the caller immediately.
async function retrySubmission<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ConvexError || attempt >= 2) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, (40 + Math.random() * 80) * 2 ** attempt),
      );
    }
  }
}

export async function POST(req: NextRequest) {
  const secret = process.env.RIDE_SECRET,
    url = process.env.NEXT_PUBLIC_CONVEX_URL;
  const error = (code: string) => NextResponse.json({ error: { code } });
  if (!secret || !url) return error("NOT_CONFIGURED");
  if (
    req.headers.get("content-type") !== "application/json" ||
    req.headers.get("x-campusride") !== "1"
  )
    return error("FORBIDDEN");
  const origin = req.headers.get("origin");
  if (
    req.headers.get("sec-fetch-site") === "cross-site" ||
    (origin &&
      origin !==
        (process.env.RIDE_ORIGIN ||
          req.nextUrl.protocol + "//" + req.headers.get("host")))
  )
    return error("FORBIDDEN");
  const client = new ConvexHttpClient(url);
  const options = {
    httpOnly: true,
    secure:
      process.env.NODE_ENV === "production" ||
      req.nextUrl.protocol === "https:",
    sameSite: "lax" as const,
    path: "/",
  };
  const deviceCookie = "campusride.device";
  const raw =
    req.cookies.get(deviceCookie)?.value || randomBytes(32).toString("hex");
  const device = digest("device", raw);
  const token = digest("session", req.cookies.get(SESSION_COOKIE)?.value ?? "");
  function clear(response: NextResponse) {
    response.cookies.delete(SESSION_COOKIE);
    response.cookies.delete(SESSION_HINT_COOKIE);
    return response;
  }
  try {
    const body = await req.text();
    if (body.length > 8192) return error("VALIDATION");
    const { op, input } = JSON.parse(body);
    if (typeof op !== "string" || !input || typeof input !== "object")
      return error("VALIDATION");
    if (op === "identity") {
      const response = NextResponse.json(
        {
          jwt: issueToken(device, token),
          serverTime: new Date().toISOString(),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
      if (!req.cookies.get(deviceCookie)?.value)
        response.cookies.set(deviceCookie, raw, {
          ...options,
          maxAge: 31536000,
        });
      return response;
    }
    const email =
      typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
    if (op === "adminLogin" || op === "driverLogin") {
      if (!email.includes("@") || typeof input.password !== "string")
        return error("INVALID_CREDENTIALS");
      const session = randomBytes(32).toString("hex");
      const result = await client.mutation(api.write.login, {
        secret,
        email,
        role: op === "adminLogin" ? "admin" : "driver",
        token: digest("session", session),
        hash: await passwordHash(email, input.password),
      });
      if (result.error) return error(result.error);
      const response = NextResponse.json(result);
      response.cookies.set(SESSION_COOKIE, session, {
        ...options,
        maxAge: 28800,
      });
      return response;
    }
    if (op === "endAdminSession" || op === "endDriverSession")
      return clear(
        NextResponse.json(
          await client.mutation(api.write.logout, { secret, token }),
        ),
      );
    const auth = { secret, token, device };
    let result;
    if (op.startsWith("get")) {
      result = await client.query(api.read.snapshot, {
        ...auth,
        op,
        filters: input,
        now: Date.now(),
      });
    } else {
      const {
        idempotencyKey: key,
        temporaryPassword,
        hash: ignored,
        ...fields
      } = input;
      let password;
      if (op === "createDriver") {
        if (
          !email.includes("@") ||
          typeof temporaryPassword !== "string" ||
          temporaryPassword.length < 6
        )
          return error("VALIDATION");
        fields.email = email;
        fields.hash = await passwordHash(email, temporaryPassword);
      }
      if (op === "resetDriverPassword") {
        const address = await client.query(api.admin.driverEmail, {
          secret,
          token,
          id: fields.driverId,
        });
        password = digest("reset", fields.driverId + ":" + key).slice(0, 20);
        fields.hash = await passwordHash(address, password);
      }
      const commands = {
        createRequest: api.student.enqueue,
        acceptAssignment: api.driver.acceptAssignment,
        markEnRoute: api.driver.markEnRoute,
        cancelAssignment: api.driver.cancelAssignment,
        completePickup: api.driver.completePickup,
        ignoreRecommendation: api.recommendations.ignoreRecommendation,
        presence: api.recommendations.presence,
        createDriver: api.admin.createDriver,
        resetDriverPassword: api.admin.resetDriverPassword,
        setDriverActive: api.admin.setDriverActive,
        forceCancelAssignment: api.admin.forceCancelAssignment,
      };
      if (!Object.hasOwn(commands, op)) return error("VALIDATION");
      if (
        ["createRequest", "acceptAssignment", "ignoreRecommendation"].includes(
          op,
        ) &&
        !["uphill", "downhill", "agric"].includes(fields.pointId)
      )
        return error("VALIDATION");
      if (op !== "presence" && typeof key !== "string")
        return error("VALIDATION");
      if (op === "createRequest" && !req.cookies.has(deviceCookie))
        return error("UNAUTHORIZED");
      // Never let a caller override a server-derived credential.
      if (op === "createRequest") {
        const receipt = await admit(() =>
          retrySubmission(() =>
            client.mutation(api.student.enqueue, {
              ...auth,
              pointId: fields.pointId,
              idempotencyKey: key,
            }),
          ),
        );
        const summary = await retrySubmission(() =>
          client.query(api.student.locationSummary, {
            pointId: receipt.request.pointId,
          }),
        );

        return NextResponse.json({ ...receipt, summary });
      }
      result = await client.mutation(commands[op as keyof typeof commands], {
        ...fields,
        ...(op === "presence" ? {} : { idempotencyKey: key }),
        ...auth,
      });
      if (password) result = { ...result, temporaryPassword: password };
    }
    const response = NextResponse.json(result);
    if (
      (op === "getMeRequest" || op === "createRequest") &&
      !req.cookies.has(deviceCookie)
    )
      response.cookies.set(deviceCookie, raw, { ...options, maxAge: 31536000 });
    return response;
  } catch (e) {
    if (e instanceof ConvexError && e.data?.code) {
      const response = NextResponse.json({ error: e.data });
      return e.data.code === "UNAUTHORIZED" ? clear(response) : response;
    }
    return error(
      e instanceof SyntaxError ||
        (e instanceof Error && e.message.includes("ArgumentValidationError"))
        ? "VALIDATION"
        : e instanceof TypeError
          ? "NETWORK"
          : "SERVER",
    );
  }
}
