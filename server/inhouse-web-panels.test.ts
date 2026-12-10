// In-house guard (10 Dec 2026): the pages pinned beside the chat are kept in the server's config, so every browser and
// computer that opens the app shows the same ones (src/lib/web-panel-preferences.ts). If an upstream sync drops the
// field from the patch schema or from what is saved, this fails during the sync instead of on the box.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DATA_DIR, parseConfigPatch, saveConfig } from "./config.ts";

const jobs = { id: "panel-1", name: "Jobs board", url: "https://preview.example/jobs/index.html" };
const page = { id: "panel-2", name: "Report", page: { botId: "b1", threadId: "t1", messageId: "m1" } };

describe("in-house shared pinned panels", () => {
  it("a config patch carries the list, at most six", () => {
    expect(parseConfigPatch({ webPanels: [jobs, page] })).toEqual({ webPanels: [jobs, page] });
    expect(parseConfigPatch({ webPanels: [] })).toEqual({ webPanels: [] });
    expect(() => parseConfigPatch({ webPanels: Array.from({ length: 7 }, (_, i) => ({ ...jobs, id: `p${i}` })) })).toThrow();
    expect(() => parseConfigPatch({ webPanels: [{ name: "No id", url: "https://x.example/" }] })).toThrow();
  });

  it("is saved to config.json and replaced whole", () => {
    const path = join(DATA_DIR, "config.json");
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(path, JSON.stringify({ language: "en" }));
    try {
      saveConfig({ webPanels: [jobs, page] });
      expect(JSON.parse(readFileSync(path, "utf8")).webPanels).toEqual([jobs, page]);
      saveConfig({ webPanels: [page] });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ language: "en", webPanels: [page] });
    } finally {
      rmSync(path, { force: true });
    }
  });
});
