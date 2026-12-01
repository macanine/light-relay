"use client";

import { useEffect, useRef, useState } from "react";
import { adminPath } from "./api";
import type { RouteEvent } from "./types";

// About 10 events per request, so this keeps roughly the last 60 requests on screen.
const retainedEvents = 600;
// Events can arrive hundreds per second under load; commit them to React at most this often.
const flushIntervalMs = 150;

async function readStream(body: ReadableStream<Uint8Array>, receive: (event: RouteEvent) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let lines: string[] = [];
  let name = "";
  let id = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      for (let index = 0; index < buffer.length; index++) {
        const char = buffer[index];
        if (char !== "\r" && char !== "\n") continue;
        if (char === "\r" && index === buffer.length - 1) break;
        const line = buffer.slice(start, index);
        if (char === "\r" && buffer[index + 1] === "\n") index++;
        start = index + 1;
        if (!line) {
          const data = lines.join("\n");
          if (data) {
            let parsed: Partial<RouteEvent> | null;
            try { parsed = JSON.parse(data); }
            catch { parsed = null; }
            if (parsed && typeof parsed.request_id === "string" && typeof parsed.at === "number") {
              const stage = parsed.stage ?? (name !== "message" ? name : "");
              const seq = parsed.seq ?? Number(id);
              if (typeof stage === "string" && stage && Number.isSafeInteger(seq) && seq > 0) {
                receive({ ...parsed, seq, stage, request_id: parsed.request_id, at: parsed.at, detail: parsed.detail });
              }
            }
          }
          name = "";
          lines = [];
          continue;
        }
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let text = colon === -1 ? "" : line.slice(colon + 1);
        if (text.startsWith(" ")) text = text.slice(1);
        if (field === "data") lines.push(text);
        if (field === "event") name = text;
        if (field === "id" && !text.includes("\0")) id = text;
      }
      buffer = buffer.slice(start);
    }
  } finally {
    reader.releaseLock();
  }
}

export function useRoutingStream(active: boolean, onSessionExpired: () => void) {
  const [events, setEvents] = useState<RouteEvent[]>([]);
  const [connection, setConnection] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const cursor = useRef(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let pending: RouteEvent[] = [];
    let retryMs = 1000;
    function flush() {
      flushTimer = undefined;
      const batch = pending;
      pending = [];
      if (batch.length) setEvents((previous) => [...previous, ...batch].slice(-retainedEvents));
    }
    async function connect() {
      try {
        const headers = new Headers({ Accept: "text/event-stream" });
        if (cursor.current) headers.set("Last-Event-ID", String(cursor.current));
        const response = await fetch(adminPath + "/routing/events", {
          headers, credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) { onSessionExpired(); return; }
        if (!response.ok || !response.body || !response.headers.get("Content-Type")?.startsWith("text/event-stream")) {
          await response.body?.cancel();
          throw new Error("The gateway returned an invalid event stream");
        }
        setConnection("live");
        retryMs = 1000;
        await readStream(response.body, (event) => {
          if (controller.signal.aborted || event.seq <= cursor.current) return;
          cursor.current = event.seq;
          pending.push(event);
          flushTimer ??= setTimeout(flush, flushIntervalMs);
        });
      } catch {
        if (controller.signal.aborted) return;
      }
      if (controller.signal.aborted) return;
      setConnection("reconnecting");
      timer = setTimeout(() => void connect(), retryMs);
      retryMs = Math.min(15000, retryMs * 2);
    }
    void connect();
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(flushTimer); };
  }, [active, onSessionExpired]);
  return { events, connection: active ? connection : "paused" as const };
}
