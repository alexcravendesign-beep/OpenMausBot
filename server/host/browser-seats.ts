// A bot's browser has one page and one set of refs, so one conversation drives it at a time. Another conversation's call
// waits for it in plain sight instead of being refused, and a holder that has stopped browsing gives it up to a waiter.
import { settledWithin } from "../auto-vm-claims.ts";
import type { ComputerHolder } from "../computer-wait.ts";
import { serverLine } from "../server-lines.ts";
import type { TurnOwner, TurnResources } from "../turn-resources.ts";

/** Longer than a model usually thinks between two browser calls. A holder quiet for this long, while another conversation
 * waits, gives the browser up; its next call is refused once, so nothing lands on a page it did not open. */
export const BROWSER_IDLE_HANDOVER_MS = 60_000;
const POLL_MS = 250;

export const browserResource = (session: string) => `browser:${session}`;

/** A Chrome already running on the server (a profile's cdpUrl) has one set of tabs every bot attached to it shares, so
 * one bot drives it at a time. A quiet holder keeps it longer than a bot's own browser: a Flow render runs for minutes. */
export const SHARED_CHROME_IDLE_HANDOVER_MS = 10 * 60_000;

/** One key for every way of writing a server Chrome's DevTools address: a bare port, host:port, or an http(s)/ws(s) URL. */
export const sharedChromeFor = (cdpUrl: string | undefined): string | undefined => (cdpUrl ? sharedChromeKey(cdpUrl) : undefined);
export function sharedChromeKey(cdpUrl: string): string {
  const trimmed = cdpUrl.trim();
  if (/^\d+$/.test(trimmed)) return `127.0.0.1:${trimmed}`;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const port = url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80");
    return `${host === "localhost" || host === "::1" || host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
  } catch { return trimmed; }
}

export const browserBusyText = (waitMs: number) =>
  "Another conversation of this bot is using this browser. This call was NOT performed. This turn gets the browser as soon as it is free: "
  + `to keep waiting, make a browser call again (each waits up to ${Math.round(waitMs / 1000)} seconds). Do not end your turn over this, and carry on with anything that does not need the browser.`;
export const sharedChromeBusyText = (waitMs: number) =>
  "Another bot is using this shared Chrome. This call was NOT performed. This turn gets it as soon as it is free: "
  + `to keep waiting, make a browser call again (each waits up to ${Math.round(waitMs / 1000)} seconds). Do not end your turn over this, and carry on with anything that does not need the browser.`;
export const BROWSER_WAITED =
  "This browser is free now, but this call had to wait for it, so it was NOT performed. Call again: the next call goes through at once. "
  + "Another conversation had the browser, so look at the page before you act on it.";
export const BROWSER_HANDED_OVER =
  "Another conversation used this browser while this turn was not using it, so this call was NOT performed and the page may have changed. "
  + "Open the page you need again, take a fresh snapshot, then continue.";

export interface BrowserSeatDeps {
  resources: Pick<TurnResources, "blocker" | "owns" | "releaseOne" | "startWaiting" | "stopWaiting">;
  claim(owner: TurnOwner, resource: string): boolean;
  active(owner: TurnOwner): boolean;
  /** A bot call, or a person's hands, in this browser right now. */
  working(session: string): boolean;
  holderOf(owner: TurnOwner): { holder?: ComputerHolder; threadRef?: { botId: string; threadId: string; title: string } };
  row(threadId: string, name: string, threadRef?: { botId: string; threadId: string; title: string }): void;
  language(threadId: string): string | undefined;
  /** Why the watchdog does not read a long wait as a stall. */
  waitStarted(threadId: string, resource: string, position: number, holder?: ComputerHolder): void;
  waitEnded(threadId: string, resource: string, outcome: "acquired" | "stopped", waitedMs: number, holder?: ComputerHolder): void;
  callWaitMs: number;
  actWithinMs: number;
  idleHandoverMs?: number;
  pollMs?: number;
  now?: () => number;
}

export function createBrowserSeats(deps: BrowserSeatDeps) {
  const now = deps.now ?? Date.now, idleMs = deps.idleHandoverMs ?? BROWSER_IDLE_HANDOVER_MS, pollMs = deps.pollMs ?? POLL_MS;
  const waits = new Map<string, Promise<void>>();
  const lastUse = new Map<string, { generation: string; at: number; session: string }>();
  const handedOver = new Map<string, TurnOwner>();

  const handOverIfQuiet = (resource: string, session: string, waiter: TurnOwner, quietMs: number) => {
    const holder = deps.resources.blocker(resource, waiter);
    if (!holder) return;
    const seen = lastUse.get(resource);
    if (seen?.generation !== holder.generation) { lastUse.set(resource, { generation: holder.generation, at: now(), session: resource === browserResource(session) ? session : "" }); return; }
    if (now() - seen.at < quietMs || deps.working(seen.session)) return;
    deps.resources.releaseOne(resource, holder);
    for (const [generation, owner] of handedOver) if (!deps.active(owner)) handedOver.delete(generation);
    handedOver.set(holder.generation, holder);
  };

  const wait = (owner: TurnOwner, resource: string, session: string, quietMs: number): Promise<void> => {
    const key = `${owner.generation}\n${resource}`, running = waits.get(key);
    if (running) return running;
    const work = (async () => {
      const position = deps.resources.startWaiting(resource, owner);
      const blocker = deps.resources.blocker(resource, owner);
      const { holder, threadRef } = blocker ? deps.holderOf(blocker) : { holder: undefined, threadRef: undefined };
      const language = deps.language(owner.threadId);
      deps.row(owner.threadId, holder?.task
        ? serverLine(language, "server.browser.waitingTask", { name: holder.name, task: holder.task })
        : serverLine(language, "server.browser.waiting"), threadRef);
      deps.waitStarted(owner.threadId, resource, position, holder);
      const since = now();
      let acquired = false;
      try {
        while (deps.active(owner)) {
          handOverIfQuiet(resource, session, owner, quietMs);
          if (deps.claim(owner, resource)) { acquired = true; break; }
          await new Promise<void>((resolve) => { setTimeout(resolve, pollMs).unref?.(); });
        }
      } finally {
        deps.resources.stopWaiting(resource, owner);
        waits.delete(key);
        deps.row(owner.threadId, serverLine(language, acquired ? "server.browser.free" : "server.browser.stoppedWaiting"));
        deps.waitEnded(owner.threadId, resource, acquired ? "acquired" : "stopped", now() - since, holder);
      }
    })();
    waits.set(key, work);
    return work;
  };

  /** The bot's own browser first, then the server Chrome it attaches to: whoever drives that Chrome holds the bot's browser
   * too, and keeps both for the same quiet time, so neither is handed over without the other. */
  const seatsFor = (session: string, sharedChrome?: string) => {
    const sharedQuietMs = Math.max(idleMs, SHARED_CHROME_IDLE_HANDOVER_MS);
    return [
      { resource: browserResource(session), quietMs: sharedChrome ? sharedQuietMs : idleMs, busy: browserBusyText },
      ...(sharedChrome ? [{ resource: `chrome:${sharedChrome}`, quietMs: sharedQuietMs, busy: sharedChromeBusyText }] : []),
    ];
  };

  return {
    /** Null when this call may go ahead; otherwise what the engine reads instead of the call's result.
     * `sharedChrome`: the server Chrome the session attaches to, which every bot attached to it waits for in turn. */
    async take(owner: TurnOwner, session: string, signal?: AbortSignal, sharedChrome?: string): Promise<string | null> {
      const askedAt = now();
      for (const { resource, quietMs, busy } of seatsFor(session, sharedChrome)) {
        if (!deps.claim(owner, resource)) {
          await settledWithin(wait(owner, resource, session, quietMs), deps.callWaitMs, signal);
          if (!deps.resources.owns(resource, owner)) return busy(deps.callWaitMs);
        }
        lastUse.set(resource, { generation: owner.generation, at: now(), session });
      }
      if (handedOver.delete(owner.generation)) return BROWSER_HANDED_OVER;
      return now() - askedAt > deps.actWithinMs ? BROWSER_WAITED : null;
    },
    /** The call just answered: the quiet time a holder is allowed starts now. */
    used(owner: TurnOwner, session: string, sharedChrome?: string): void {
      for (const { resource } of seatsFor(session, sharedChrome)) lastUse.set(resource, { generation: owner.generation, at: now(), session });
    },
  };
}
