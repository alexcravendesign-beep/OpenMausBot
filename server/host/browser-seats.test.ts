import { afterEach, describe, expect, it, vi } from "vitest";

import { TurnResources, type TurnOwner } from "../turn-resources.ts";
import { BROWSER_HANDED_OVER, BROWSER_WAITED, SHARED_CHROME_IDLE_HANDOVER_MS, browserBusyText, browserResource, createBrowserSeats, sharedChromeBusyText, sharedChromeKey } from "./browser-seats.ts";

const A: TurnOwner = { threadId: "a", generation: "g-a" }, B: TurnOwner = { threadId: "b", generation: "g-b" }, C: TurnOwner = { threadId: "c", generation: "g-c" };
const SESSION = "bot-1", RESOURCE = browserResource(SESSION);

function seats(options: { working?: boolean; idleHandoverMs?: number; callWaitMs?: number } = {}) {
  const resources = new TurnResources(), rows: Array<{ threadId: string; name: string }> = [], events: string[] = [];
  const ended = new Set<string>();
  const state = { working: options.working ?? false, busySession: "", clock: 1_000 };
  const seat = createBrowserSeats({
    resources, claim: (owner, resource) => resources.claim(resource, owner), active: (owner) => !ended.has(owner.generation), working: (session) => state.working || session === state.busySession,
    holderOf: (owner) => ({ holder: { name: "Scout", task: `job ${owner.threadId}` } }), language: () => undefined,
    row: (threadId, name) => { rows.push({ threadId, name }); },
    waitStarted: (threadId, resource, position) => { events.push(`started ${threadId} ${resource} ${position}`); },
    waitEnded: (threadId, _resource, outcome) => { events.push(`${outcome} ${threadId}`); },
    callWaitMs: options.callWaitMs ?? 20, actWithinMs: 1_000_000, idleHandoverMs: options.idleHandoverMs ?? 1_000_000, pollMs: 2, now: () => state.clock,
  });
  const end = (owner: TurnOwner) => { ended.add(owner.generation); resources.release(owner); };
  return { seat, resources, rows, events, state, end };
}
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 2_000, interval: 2 });

describe("one bot's browser between its conversations", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("lets the same turn keep calling, and answers another turn's call with why, naming the wait in its chat", async () => {
    const { seat, resources, rows, events, end } = seats();
    expect(await seat.take(A, SESSION)).toBeNull();
    expect(await seat.take(A, SESSION)).toBeNull();
    expect(await seat.take(B, SESSION)).toBe(browserBusyText(20));
    expect(rows).toEqual([{ threadId: "b", name: "Waiting for the browser: Scout is using it for job a. This continues by itself when it is free." }]);
    expect(events).toEqual([`started b ${RESOURCE} 1`]);
    expect(await seat.take(B, SESSION), "a second call joins the wait already under way").toBe(browserBusyText(20));
    expect(rows).toHaveLength(1);
    end(A);
    await until(() => resources.owns(RESOURCE, B));
    expect(rows.at(-1)).toEqual({ threadId: "b", name: "The browser is free. Continuing." });
    expect(await seat.take(B, SESSION)).toBeNull();
    end(B);
  });

  it("makes two bots attached to one server Chrome take turns, and keeps it for a quiet holder longer than a bot's own browser", async () => {
    const { seat, resources, state, end } = seats({ idleHandoverMs: 60_000 });
    expect(await seat.take(A, "video-bot", undefined, "127.0.0.1:9333")).toBeNull();
    expect(await seat.take(B, "designer-bot"), "its own browser is not the shared Chrome").toBeNull();
    expect(await seat.take(B, "designer-bot", undefined, "127.0.0.1:9333")).toBe(sharedChromeBusyText(20));
    state.clock += 120_000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resources.owns("chrome:127.0.0.1:9333", B), "a Flow render's wait is not a quiet browser").toBe(false);
    state.clock += SHARED_CHROME_IDLE_HANDOVER_MS;
    await until(() => resources.owns("chrome:127.0.0.1:9333", B));
    expect(await seat.take(A, "video-bot", undefined, "127.0.0.1:9333")).toBe(sharedChromeBusyText(20));
    end(A);
    end(B);
  });

  it("keeps the shared Chrome with a quiet holder while its own browser is busy, whatever the waiting bot's browser is doing", async () => {
    const { seat, resources, state, end } = seats({ idleHandoverMs: 60_000 });
    expect(await seat.take(A, "video-bot", undefined, "127.0.0.1:9333")).toBeNull();
    expect(await seat.take(B, "designer-bot", undefined, "127.0.0.1:9333")).toBe(sharedChromeBusyText(20));
    state.busySession = "video-bot";
    state.clock += SHARED_CHROME_IDLE_HANDOVER_MS + 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resources.owns("chrome:127.0.0.1:9333", B), "a person or a call in the holder's browser keeps it").toBe(false);
    state.busySession = "designer-bot";
    await until(() => resources.owns("chrome:127.0.0.1:9333", B));
    end(A);
    end(B);
  });

  it("hands a bot's own browser on with the shared Chrome, so another conversation of that bot can drive it", async () => {
    const { seat, resources, state, end } = seats({ idleHandoverMs: 60_000 });
    expect(await seat.take(A, "video-bot", undefined, "127.0.0.1:9333")).toBeNull();
    expect(await seat.take(C, "video-bot", undefined, "127.0.0.1:9333")).toBe(browserBusyText(20));
    state.clock += 120_000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resources.owns(browserResource("video-bot"), C), "a Flow render keeps the bot's browser with the Chrome").toBe(false);
    state.clock += SHARED_CHROME_IDLE_HANDOVER_MS;
    await until(() => resources.owns(browserResource("video-bot"), C));
    await seat.take(C, "video-bot", undefined, "127.0.0.1:9333");
    await until(() => resources.owns("chrome:127.0.0.1:9333", C));
    expect(await seat.take(C, "video-bot", undefined, "127.0.0.1:9333")).toBeNull();
    expect(resources.owns(browserResource("video-bot"), C)).toBe(true);
    end(A);
    end(C);
  });

  it("reads every way of writing one server Chrome's address as the same Chrome", () => {
    for (const address of ["9333", "127.0.0.1:9333", "localhost:9333", "http://127.0.0.1:9333", "http://localhost:9333/", "ws://127.0.0.1:9333/devtools/browser/abc", "[::1]:9333"]) {
      expect(sharedChromeKey(address), address).toBe("127.0.0.1:9333");
    }
    expect(sharedChromeKey("https://chrome.example")).toBe("chrome.example:443");
  });

  it("serves waiters in the order they came", async () => {
    const { seat, resources, end } = seats();
    await seat.take(A, SESSION);
    await seat.take(B, SESSION);
    await seat.take(C, SESSION);
    end(A);
    await until(() => resources.owns(RESOURCE, B));
    expect(resources.owns(RESOURCE, C)).toBe(false);
    end(B);
    await until(() => resources.owns(RESOURCE, C));
    end(C);
  });

  it("stops a wait when its turn ends, and says so", async () => {
    const { seat, rows, events, end } = seats();
    await seat.take(A, SESSION);
    await seat.take(B, SESSION);
    end(B);
    await until(() => events.includes("stopped b"));
    expect(rows.at(-1)).toEqual({ threadId: "b", name: "Stopped waiting for the browser." });
    end(A);
  });

  it("does not perform a call that waited longer than the engine may still be waiting for it", async () => {
    const resources = new TurnResources();
    let clock = 0;
    const seat = createBrowserSeats({
      resources, claim: (owner, resource) => resources.claim(resource, owner), active: () => true, working: () => false, holderOf: () => ({}), language: () => undefined, row: () => {},
      waitStarted: () => {}, waitEnded: () => {}, callWaitMs: 200, actWithinMs: 5_000, idleHandoverMs: 1_000_000, pollMs: 1, now: () => clock,
    });
    await seat.take(A, SESSION);
    const late = seat.take(B, SESSION);
    await new Promise((resolve) => setTimeout(resolve, 5));
    clock += 6_000;
    resources.release(A);
    expect(await late).toBe(BROWSER_WAITED);
    expect(await seat.take(B, SESSION)).toBeNull();
  });

  it("hands a browser its holder has stopped using to the conversation waiting, and refuses the holder's next call once", async () => {
    const { seat, resources, state, end } = seats({ idleHandoverMs: 60_000 });
    await seat.take(A, SESSION);
    await seat.take(B, SESSION);
    expect(resources.owns(RESOURCE, A)).toBe(true);
    state.clock += 59_000;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resources.owns(RESOURCE, A), "a pause for thought keeps it").toBe(true);
    state.clock += 2_000;
    await until(() => resources.owns(RESOURCE, B));
    expect(await seat.take(B, SESSION)).toBeNull();
    end(B);
    expect(await seat.take(A, SESSION), "nothing lands on a page this turn did not open").toBe(BROWSER_HANDED_OVER);
    expect(await seat.take(A, SESSION)).toBeNull();
    end(A);
  });

  it("never takes it from a holder with a call running or a person's hands in the browser", async () => {
    const { seat, resources, state, end } = seats({ idleHandoverMs: 60_000, working: true });
    await seat.take(A, SESSION);
    await seat.take(B, SESSION);
    state.clock += 3_600_000;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resources.owns(RESOURCE, A)).toBe(true);
    state.working = false;
    await until(() => resources.owns(RESOURCE, B));
    end(A); end(B);
  });

  it("gives a holder that is still using it the whole allowance again after each call", async () => {
    const { seat, resources, state, end } = seats({ idleHandoverMs: 60_000 });
    await seat.take(A, SESSION);
    await seat.take(B, SESSION);
    state.clock += 59_000;
    seat.used(A, SESSION);
    state.clock += 59_000;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resources.owns(RESOURCE, A)).toBe(true);
    end(A); end(B);
  });
});
