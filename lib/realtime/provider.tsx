"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ToastHost } from "@/hooks/use-toast";
import { isLiveBackendConfigured } from "@/lib/api/client";
import type { RealtimeStatus } from "./channels";

import { ConvexClient } from "convex/browser";
import { api } from "@/convex/_generated/api";
import { identity } from "@/lib/api/client";
import { channels } from "./watch";
interface RealtimeContextValue {
  socket: ConvexClient | null;
  client: ReturnType<typeof channels>;
  status: RealtimeStatus;
  isConfigured: boolean;
}
const RealtimeContext = createContext<RealtimeContextValue>({
  socket: null,
  client: channels(null, "unconfigured"),
  status: "unconfigured",
  isConfigured: false,
});
export function ConvexClientProvider({ children }: { children: ReactNode }) {
  const isConfigured = isLiveBackendConfigured();
  const [socket, setSocket] = useState<ConvexClient | null>(null);
  const [status, setStatus] = useState<RealtimeStatus>(
    isConfigured ? "connecting" : "unconfigured",
  );
  const [generation, restart] = useState(0);
  useEffect(() => {
    if (!isConfigured) return;
    let active = true;
    const client = new ConvexClient(process.env.NEXT_PUBLIC_CONVEX_URL!);
    let stop: (() => void) | undefined;
    let authenticated = false;
    function confirm() {
      stop?.();
      stop = client.onUpdate(
        api.student.getLocationSummaries,
        { connection: crypto.randomUUID() },
        () => {
          // Only the reconnect handshake needs a unique subscription.
          // Keep the shared demand query for subsequent updates.
          stop?.();
          stop = undefined;
          if (active && authenticated) setStatus("live");
        },
        () => setStatus("offline"),
      );
    }
    const reconnect = () => {
      setStatus("reconnecting");
      setSocket(null);
      restart((x) => x + 1);
    };
    const offline = () => setStatus("offline");
    window.addEventListener("offline", offline);
    window.addEventListener("online", reconnect);
    window.addEventListener("ride-session", reconnect);
    const disconnect = client.subscribeToConnectionState((state) => {
      if (!active) return;
      if (!state.isWebSocketConnected)
        setStatus(navigator.onLine ? "reconnecting" : "offline");
    });
    const start = client.onUpdate(
      api.student.getLocationSummaries,
      {},
      () => {},
      offline,
    );
    client.setAuth(
      async () => {
        try {
          return await identity();
        } catch {
          if (active) offline();
          return null;
        }
      },
      (ok) => {
        if (!active) return;
        authenticated = ok;
        if (ok) {
          setSocket(client);
          confirm();
        } else {
          setSocket(null);
          offline();
        }
      },
    );
    // Re-establish a snapshot after transport loss even when no row changed.
    let lost = false;
    const monitor = client.subscribeToConnectionState((state) => {
      if (!state.isWebSocketConnected) lost = true;
      else if (lost && authenticated) {
        lost = false;
        confirm();
      }
    });
    return () => {
      active = false;
      start();
      disconnect();
      monitor();
      stop?.();
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("ride-session", reconnect);
      void client.close();
    };
  }, [generation, isConfigured]);
  const value = {
    socket,
    status,
    isConfigured,
    client: channels(socket, status),
  };
  return (
    <RealtimeContext.Provider value={value}>
      {!isConfigured ? <ConnectionBanner /> : null}
      {children}
      <ToastHost />
    </RealtimeContext.Provider>
  );
}

export function useRealtime(): RealtimeContextValue {
  return useContext(RealtimeContext);
}

function ConnectionBanner() {
  return (
    <div className="connection-banner" role="status">
      <span className="connection-banner__dot" aria-hidden="true" />
      <span>
        <strong>Preview mode</strong> — the live service is not connected.
        Screens show their empty default states until{" "}
        <code>NEXT_PUBLIC_CONVEX_URL</code> is configured.
      </span>
    </div>
  );
}
