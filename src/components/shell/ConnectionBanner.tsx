"use client";
/** A thin notice while the cloud connection is failing; the circuit breaker in resilientFetch decides the state. */
import { useEffect, useState } from "react";
import { type Health, subscribeHealth } from "@/lib/net/resilientFetch";

export function ConnectionBanner() {
  const [h, setH] = useState<Health>("ok");
  useEffect(() => subscribeHealth(setH), []);
  if (h === "ok") return null;
  return (
    <div role="status" aria-live="polite" className="fixed inset-x-0 top-0 z-[60] bg-warn/90 px-3 py-1 text-center text-xs font-medium text-black">
      {h === "down"
        ? "Connection to BEAST FEAST is interrupted. Your simulator keeps running; saving will retry automatically in a few seconds."
        : "The connection is slow right now — retrying."}
    </div>
  );
}
