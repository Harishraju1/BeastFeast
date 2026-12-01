"use client";
/**
 * Simulator health for the admin EVENT CAPACITY report. The simulation itself stays entirely in the browser;
 * this only sends one small heartbeat a minute while the arena is open (frame rate, errors, memory), and a final
 * one when it closes. Nothing per frame ever leaves the browser.
 */
import { useEffect, useRef } from "react";
import { getBackend } from "@/lib/data";

const BEAT_MS = 60_000;

export function useSimTelemetry(run: string, mode: string) {
  const runRef = useRef(run);
  const modeRef = useRef(mode);
  const errors = useRef(0);
  const prevRun = useRef(run);
  useEffect(() => {
    runRef.current = run;
    modeRef.current = mode;
    if (run === "error" && prevRun.current !== "error") errors.current++;
    prevRun.current = run;
  }, [run, mode]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const id = crypto.randomUUID();
    let frames = 0;
    let windowStart = performance.now();
    let fpsSum = 0;
    let fpsN = 0;
    let fpsMin = Infinity;
    let ranSinceBeat = false;
    let raf = 0;
    const onFrame = (t: number) => {
      if (runRef.current === "running") {
        ranSinceBeat = true;
        frames++;
        if (t - windowStart >= 1000) {
          const fps = (frames * 1000) / (t - windowStart);
          // hidden tabs throttle animation frames; those seconds say nothing about the student's device
          if (document.visibilityState === "visible") {
            fpsSum += fps;
            fpsN++;
            fpsMin = Math.min(fpsMin, fps);
          }
          frames = 0;
          windowStart = t;
        }
      } else {
        frames = 0;
        windowStart = t;
      }
      raf = requestAnimationFrame(onFrame);
    };
    raf = requestAnimationFrame(onFrame);
    const onError = () => {
      if (runRef.current === "running") errors.current++;
    };
    window.addEventListener("error", onError);

    const beat = (ended: boolean) => {
      if (!ranSinceBeat && !ended) return;
      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      const payload = {
        id, mode: modeRef.current, ended,
        fpsAvg: fpsN ? Math.round((fpsSum / fpsN) * 10) / 10 : null,
        fpsMin: Number.isFinite(fpsMin) ? Math.round(fpsMin * 10) / 10 : null,
        errors: errors.current,
        heapMb: mem ? Math.round(mem.usedJSHeapSize / 1048576) : null,
      };
      fpsSum = 0;
      fpsN = 0;
      fpsMin = Infinity;
      ranSinceBeat = false;
      void getBackend().then((b) => b.simHeartbeat?.(payload)).catch(() => {});
    };
    const timer = setInterval(() => beat(false), BEAT_MS);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(timer);
      window.removeEventListener("error", onError);
      beat(true);
    };
  }, []);
}
