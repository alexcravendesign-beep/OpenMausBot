// @vitest-environment happy-dom
// In-house (10 Dec 2026): pinned panels are kept in the server's config so every browser shows the same pages.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent: unknown[] = [];
let answer: () => Promise<unknown> = () => Promise.resolve({});
vi.mock("@/state/api", () => ({
  api: (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/config" && init?.method === "PUT") sent.push(JSON.parse(init.body!).webPanels);
    return answer();
  },
}));

const { WEB_PANELS_KEY, adoptSharedWebPanels, latestWebPanels, resetSharedWebPanelsForTests, setWebPanels } = await import("./web-panel-preferences");

const jobs = { id: "panel-1", name: "Jobs board", url: "https://preview.example/jobs/index.html" };
const flow = { id: "panel-2", name: "Flow", url: "https://flow.example/" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  localStorage.clear();
  sent.length = 0;
  answer = () => Promise.resolve({});
  resetSharedWebPanelsForTests();
});
afterEach(() => resetSharedWebPanelsForTests());

describe("pinned panels shared through the server", () => {
  it("saves every change on the server as well as in this browser", async () => {
    setWebPanels([jobs]);
    await settle();
    expect(JSON.parse(localStorage.getItem(WEB_PANELS_KEY)!)).toEqual([jobs]);
    expect(sent).toEqual([[jobs]]);
    setWebPanels([]);
    await settle();
    expect(sent).toEqual([[jobs], []]);
  });

  it("takes the server's list in a browser that has none", async () => {
    adoptSharedWebPanels([jobs, flow]);
    expect(latestWebPanels()).toEqual([jobs, flow]);
    expect(sent).toEqual([]);
  });

  it("the server's list wins over an older one in this browser", () => {
    localStorage.setItem(WEB_PANELS_KEY, JSON.stringify([flow]));
    adoptSharedWebPanels([jobs]);
    expect(latestWebPanels()).toEqual([jobs]);
  });

  it("offers this browser's list once when the server has never saved one", async () => {
    localStorage.setItem(WEB_PANELS_KEY, JSON.stringify([jobs, flow]));
    adoptSharedWebPanels(null);
    adoptSharedWebPanels(null);
    await settle();
    expect(sent).toEqual([[jobs, flow]]);
    expect(latestWebPanels()).toEqual([jobs, flow]);
  });

  it("offers nothing from a browser with no panels", async () => {
    adoptSharedWebPanels(null);
    await settle();
    expect(sent).toEqual([]);
  });

  it("an older server that keeps no list leaves this browser's own", () => {
    localStorage.setItem(WEB_PANELS_KEY, JSON.stringify([flow]));
    adoptSharedWebPanels(undefined);
    expect(latestWebPanels()).toEqual([flow]);
    expect(sent).toEqual([]);
  });

  it("does not take an answer from before its own save is through", async () => {
    let release!: () => void;
    answer = () => new Promise((resolve) => { release = () => resolve({}); });
    setWebPanels([jobs, flow]);
    adoptSharedWebPanels([jobs]);
    expect(latestWebPanels()).toEqual([jobs, flow]);
    release();
    await settle();
    adoptSharedWebPanels([jobs, flow]);
    expect(latestWebPanels()).toEqual([jobs, flow]);
  });

  it("keeps only entries that still check out", () => {
    adoptSharedWebPanels([jobs, { id: "panel-3", name: "Bad", url: "javascript:alert(1)" }]);
    expect(latestWebPanels()).toEqual([jobs]);
  });

  it("a refused save (a phone, an older server) keeps this browser's list", async () => {
    answer = () => Promise.reject(new Error("403"));
    setWebPanels([flow]);
    await settle();
    expect(latestWebPanels()).toEqual([flow]);
  });
});
