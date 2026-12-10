import { useEffect, useRef } from "react";

/** What the server streams while the brain page is open: a bot read or wrote pages, a person changed pages, or a sync landed. */
export type BrainEvent = { kind: "read" | "write" | "page"; by: string; paths: string[] } | { kind: "sync"; state: string; pulled: boolean };

/** Listens only while the window is visible, so a hidden tab holds no stream and draws nothing. */
export function useBrainEvents(on: (event: BrainEvent) => void, enabled: boolean): void {
  const latest = useRef(on);
  latest.current = on;
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;
    let source: EventSource | null = null;
    const open = () => {
      if (source || document.visibilityState !== "visible") return;
      source = new EventSource("/api/brain/events");
      source.onmessage = (message) => {
        let event: BrainEvent;
        try { event = JSON.parse(message.data) as BrainEvent; } catch { return; }
        latest.current(event);
      };
    };
    const close = () => { source?.close(); source = null; };
    const visibility = () => (document.visibilityState === "visible" ? open() : close());
    open();
    document.addEventListener("visibilitychange", visibility);
    return () => { document.removeEventListener("visibilitychange", visibility); close(); };
  }, [enabled]);
}
