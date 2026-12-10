import "../testing/scrub-ambient-omb-env.ts";

import { describe, expect, it, vi } from "vitest";

import type { HeadlessIo } from "./output.ts";
import { runHeadless } from "./main.ts";

function workspace() {
  const deletes: string[] = [];
  const request = vi.fn(async (path: string, init: RequestInit = {}) => {
    if (path === "/api/packs" && (init.method ?? "GET") === "GET") return { packs: [{ id: "craven-cooling", name: "Craven Cooling", version: "2026.12.10", source: "/packs/craven" }] };
    if (init.method === "DELETE") { deletes.push(path); return { ok: true }; }
    throw new Error(`unexpected ${init.method ?? "GET"} ${path}`);
  });
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: HeadlessIo = { out: (text) => out.push(text), err: (text) => err.push(text), readStdin: async () => "" };
    const code = await runHeadless(argv, { io, env: { OPENMAUSBOT_URL: "http://127.0.0.1:19997" }, request: request as any, interactive: false });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { deletes, run };
}

describe("pack remove", () => {
  it("shows the pack with --dry-run, asks for --yes, and removes only with it", async () => {
    const w = workspace();
    const dry = await w.run(["pack", "remove", "craven-cooling", "--dry-run"]);
    expect(dry).toMatchObject({ code: 0, out: expect.stringContaining("Craven Cooling 2026.12.10") });
    expect(dry.out).toContain("Nothing was changed (--dry-run).");
    expect(await w.run(["pack", "remove", "craven-cooling"])).toMatchObject({ code: 2, err: expect.stringContaining("add --yes") });
    expect((await w.run(["pack", "remove", "nope", "--yes"])).code).toBe(7);
    expect(w.deletes).toEqual([]);
    expect((await w.run(["pack", "remove", "craven-cooling", "--yes"])).code).toBe(0);
    expect(w.deletes).toEqual(["/api/packs/craven-cooling"]);
  });
});
