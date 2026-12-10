import { useEffect, useSyncExternalStore } from "react";

import { api } from "@/state/api";

import { parseWebPanels, type WebPanel } from "./web-panels";

export const WEB_PANELS_KEY = "omb-web-panels";

// Same shape as thread-preferences: a renderer preference that survives
// blocked storage for this session and follows other windows' edits.
let sessionPanels: WebPanel[] | undefined;
let cachedRaw: string | null | undefined;
let cachedPanels: WebPanel[] = [];
let writeFailed = false;
const listeners = new Set<() => void>();
const NONE: WebPanel[] = [];

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function readPanels(): WebPanel[] {
  if (sessionPanels !== undefined) return sessionPanels;
  let raw: string | null = null;
  try {
    raw = storage()?.getItem(WEB_PANELS_KEY) ?? null;
  } catch {
    return NONE;
  }
  // useSyncExternalStore needs a stable snapshot for an unchanged value.
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedPanels = parseWebPanels(raw);
  }
  return cachedPanels;
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== WEB_PANELS_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionPanels = undefined;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

function writeLocal(panels: readonly WebPanel[]): void {
  const raw = JSON.stringify(panels);
  sessionPanels = parseWebPanels(raw);
  try {
    storage()?.setItem(WEB_PANELS_KEY, raw);
    writeFailed = false;
  } catch {
    // Kept for this session when storage is full or blocked.
    writeFailed = true;
  }
  notify();
}

/** Pin, unpin, reorder or rename: this browser's copy changes at once and the list is saved on the server, which tells
 * every other open window. */
export function setWebPanels(panels: readonly WebPanel[]): void {
  writeLocal(panels);
  pushShared(readPanels());
}

// In-house (10 Dec 2026): the list lives in the server's config so the same pages show in every browser and on every
// computer that opens this app. This browser's storage is its copy, used until the server's answer arrives.
let pushing = 0;
let offered = false;

function pushShared(panels: readonly WebPanel[]): void {
  pushing += 1;
  void api("/api/config", { method: "PUT", body: JSON.stringify({ webPanels: panels }) })
    .catch(() => {}) // an older server, or a phone (it may change only keys): this browser keeps its own list
    .finally(() => { pushing -= 1; });
}

/** `shared`: the server's list from its config. undefined: a server that doesn't keep one. null: none saved there yet,
 * so this browser's list (if any) becomes the shared one. While this window's own save is on its way, an answer from
 * before it is not taken. */
export function adoptSharedWebPanels(shared: unknown): void {
  if (shared === undefined) return;
  if (shared === null || !Array.isArray(shared)) {
    if (offered) return;
    offered = true;
    const mine = latestWebPanels();
    if (mine.length) pushShared(mine);
    return;
  }
  offered = true;
  if (pushing > 0) return;
  const next = parseWebPanels(JSON.stringify(shared));
  if (JSON.stringify(next) !== JSON.stringify(latestWebPanels())) writeLocal(next);
}

export function useSharedWebPanels(shared: unknown): void {
  const key = shared === undefined ? "absent" : JSON.stringify(shared);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the list's content, not its identity
  useEffect(() => adoptSharedWebPanels(shared), [key]);
}

/** For tests: forget this window's sharing state. */
export function resetSharedWebPanelsForTests(): void {
  pushing = 0;
  offered = false;
}

/** The stored list as it is now, including another window's edit whose storage event hasn't arrived yet: base an edit on this, not on a rendered snapshot. */
export function latestWebPanels(): readonly WebPanel[] {
  if (!writeFailed) {
    try {
      const store = storage();
      if (store) return parseWebPanels(store.getItem(WEB_PANELS_KEY));
    } catch {
      // Blocked storage: fall back to this session's list.
    }
  }
  return readPanels();
}

export function useWebPanels(): WebPanel[] {
  return useSyncExternalStore(subscribe, readPanels, () => NONE);
}
