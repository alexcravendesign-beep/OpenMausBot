import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { saveBrainPage, ensureBrain } from "./inhouse-brain.ts";
import type { BrainConfig } from "./inhouse-brain-config.ts";
import { createInhouseBrain } from "./inhouse-brain-host.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteContext } from "./routes/pass.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omb-brain-host-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const gitOut = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();

const OWNER = { kind: "loopback" } as RequestAuth;
const STRANGER = { kind: "session" } as RequestAuth;

function host(initial: BrainConfig | null = null) {
  const dataDir = temp();
  let stored: BrainConfig | null = initial, switched = 0;
  const brain = createInhouseBrain({
    dataDir, config: () => stored ?? undefined, save: (next) => { stored = next; }, switched: () => { switched += 1; },
    mayManage: (auth) => auth === OWNER, personName: () => "Nick",
  });
  const call = async (method: string, path: string, body?: unknown, auth = OWNER) => {
    let answer: { status: number; body: any } | null = null;
    const url = new URL(`http://host${path}`);
    const out = await brain.routes({
      req: {}, res: {}, url, path: url.pathname, method, auth,
      json: (_res: unknown, status: number, value: unknown) => { answer = { status, body: value }; },
      readBody: async () => body,
    } as unknown as RouteContext);
    return out === PASS ? null : answer!;
  };
  return { brain, call, dataDir, stored: () => stored, switched: () => switched, setStored: (next: BrainConfig) => { stored = next; } };
}

describe("the team brain in the app", () => {
  it("stays out of turns until it is turned on, then starts a brain in the data folder", async () => {
    const { brain, call, dataDir, stored } = host();
    expect(brain.mounts({ id: "b1", name: "ALEX" })).toEqual({});
    expect(brain.promptPart(true).text).toBe("");
    expect(brain.recall("anything at all here")).toBe("");
    const on = await call("PUT", "/api/brain/settings", { enabled: true, emailDomains: ["craven.example"] });
    expect(on).toMatchObject({ status: 200, body: { enabled: true, ready: true, dir: join(dataDir, "brain"), rules: ["Rules/hard-rules.md"], hasToken: false } });
    expect(stored()).toEqual({ enabled: true, emailDomains: ["craven.example"] });
    const spec = brain.mounts({ id: "b1", name: "ALEX" }).brain as { args: string[]; env: Record<string, string> };
    expect(spec.args[0]).toMatch(/inhouse-brain-proxy\.(ts|js)$/);
    expect(spec.env).toMatchObject({ OMB_BRAIN_DIR: join(dataDir, "brain"), OMB_BOT_ID: "b1", OMB_BOT_NAME: "ALEX", OMB_PACKS_DIR: join(dataDir, "packs"), OMB_BRAIN_EMAIL_DOMAINS: "craven.example" });
  });

  it("puts the live rules in the prompt as data and the matching pages in recall", async () => {
    const { brain, call, dataDir } = host({ enabled: true });
    await call("PUT", "/api/brain/page", { path: "Rules/hard-rules.md", content: "---\nalways: true\n---\n# Hard rules\n\nNever publish a FridgeSmart price without the datasheet.\n" });
    const prompt = brain.promptPart(true).text;
    expect(prompt).toContain("brain_search");
    expect(prompt).toContain(JSON.stringify("## Hard rules (Rules/hard-rules.md)\n# Hard rules\n\nNever publish a FridgeSmart price without the datasheet."));
    expect(brain.promptPart(false).text).toContain("no brain tools");
    saveBrainPage(join(dataDir, "brain"), { path: "Brands/fridgesmart.md", content: "# FridgeSmart\n\nThe palette is navy and cyan with amber accents.\n", author: { name: "ALEX" } });
    const recalled = brain.recall("what palette does the FridgeSmart brand use?");
    expect(recalled).toMatch(/^<team-brain-recall>\n/);
    expect(recalled).toContain("Brands/fridgesmart.md");
    expect(brain.recall("hello there")).toBe("");
    expect((await call("PUT", "/api/brain/settings", { recall: false }))!.status).toBe(200);
    expect(brain.recall("what palette does the FridgeSmart brand use?")).toBe("");
  });

  it("saves, lists and undoes a change in the person's name", async () => {
    const { call, dataDir } = host({ enabled: true });
    const saved = await call("PUT", "/api/brain/page", { path: "Company/about.md", content: "# About\n\nWe sell commercial refrigeration.\n", mode: "create" });
    expect(saved).toEqual({ status: 200, body: { path: "Company/about.md", changed: true } });
    expect(gitOut(join(dataDir, "brain"), "log", "-1", "--format=%an")).toBe("Nick");
    const { body } = (await call("GET", "/api/brain/history?path=Company/about.md"))!;
    expect(body.history).toHaveLength(1);
    expect((await call("POST", "/api/brain/undo", { commit: body.history[0].sha }))!.status).toBe(200);
    expect((await call("GET", "/api/brain/page?path=Company/about.md"))!.status).toBe(400);
    expect((await call("GET", "/api/brain/search?q=refrigeration"))!.body.hits).toEqual([]);
    expect((await call("PUT", "/api/brain/page", { path: "../outside.md", content: "x" }))!.status).toBe(400);
  });

  it("clones the brain from its remote into an empty folder and never reports the token", async () => {
    const source = join(temp(), "source");
    ensureBrain(source);
    saveBrainPage(source, { path: "Company/about.md", content: "# About\n\nCold rooms and display chillers.\n", author: { name: "ALEX" } });
    const remote = join(temp(), "remote.git");
    spawnSync("git", ["clone", "-q", "--bare", source, remote]);
    const { brain, call, stored } = host();
    const on = await call("PUT", "/api/brain/settings", { enabled: true, remote, token: "ghp_secret_value_never_shown" });
    expect(on!.body).toMatchObject({ ready: true, remote, hasToken: true });
    expect(JSON.stringify(on!.body)).not.toContain("ghp_secret_value_never_shown");
    expect(stored()!.token).toBe("ghp_secret_value_never_shown");
    expect((await call("GET", "/api/brain/search?q=display chillers"))!.body.hits[0].path).toBe("Company/about.md");
    expect((await brain.syncNow()).state).toBe("up-to-date");
    const elsewhere = join(temp(), "elsewhere.git");
    spawnSync("git", ["init", "-q", "--bare", elsewhere]);
    await call("PUT", "/api/brain/settings", { remote: elsewhere });
    expect(stored()!.token).toBeUndefined();
    brain.stop();
  });

  it("drops a copy still coming from a remote the owner has since replaced, and copies the new one", async () => {
    const remoteWith = (text: string) => {
      const source = join(temp(), "source");
      ensureBrain(source);
      saveBrainPage(source, { path: "Company/about.md", content: `# About\n\n${text}\n`, author: { name: "ALEX" } });
      const remote = join(temp(), "remote.git");
      spawnSync("git", ["clone", "-q", "--bare", source, remote]);
      return remote;
    };
    const old = remoteWith("Private pages of the old remote."), next = remoteWith("Pages of the new remote.");
    const { brain, call } = host({ enabled: true, remote: old });
    expect((await call("GET", "/api/brain"))!.body.cloning).toBe(true);
    expect((await call("PUT", "/api/brain/settings", { remote: next }))!.body).toMatchObject({ ready: true, remote: next });
    expect((await call("GET", "/api/brain/page?path=Company/about.md"))!.body.content).toContain("new remote");
    brain.stop();
  });

  it("starts a new brain for an empty remote and pushes it on the first sync", async () => {
    const remote = join(temp(), "empty.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const { brain, call } = host();
    expect((await call("PUT", "/api/brain/settings", { enabled: true, remote }))!.body).toMatchObject({ ready: true, error: null });
    expect((await brain.syncNow()).state).toBe("pushed");
    expect(spawnSync("git", ["--git-dir", remote, "log", "--format=%s", "main"], { encoding: "utf8" }).stdout.trim()).toBe("brain: start");
    brain.stop();
  });

  it("clones a configured remote in the background and serves once it lands", async () => {
    const source = join(temp(), "source");
    ensureBrain(source);
    saveBrainPage(source, { path: "Company/about.md", content: "# About\n\nWalk-in freezers.\n", author: { name: "ALEX" } });
    const remote = join(temp(), "remote.git");
    spawnSync("git", ["clone", "-q", "--bare", source, remote]);
    const { brain, call } = host({ enabled: true, remote });
    expect(brain.root()).toBeNull();
    expect(brain.status()).toMatchObject({ ready: false, cloning: true });
    expect(await call("GET", "/api/brain/search?q=freezers")).toMatchObject({ status: 409 });
    expect((await brain.syncNow()).state).toBe("up-to-date");
    expect((await call("GET", "/api/brain/search?q=freezers"))!.body.hits[0].path).toBe("Company/about.md");
    brain.stop();
  });

  it("tells open apps when the brain is turned on or off, and not for other settings", async () => {
    const { brain, call, switched } = host();
    await call("PUT", "/api/brain/settings", { enabled: true });
    expect(switched()).toBe(1);
    await call("PUT", "/api/brain/settings", { syncMinutes: 0 });
    expect(switched()).toBe(1);
    await call("PUT", "/api/brain/settings", { enabled: false });
    expect(switched()).toBe(2);
    brain.stop();
  });

  it("tries a failed first clone again at once when the remote or its token changed", async () => {
    const remote = join(temp(), "remote.git");
    const { brain, setStored } = host({ enabled: true, remote, token: "old" });
    expect(brain.root()).toBeNull();
    await vi.waitFor(() => expect(brain.status()).toMatchObject({ cloning: false, error: expect.stringContaining("could not be copied") }), { timeout: 5000 });
    expect(brain.root(), "the same settings wait before trying again").toBeNull();
    expect(brain.status()).toMatchObject({ cloning: false });
    const source = join(temp(), "source");
    ensureBrain(source);
    spawnSync("git", ["clone", "-q", "--bare", source, remote]);
    setStored({ enabled: true, remote, token: "new" });
    expect(brain.root()).toBeNull();
    expect(brain.status()).toMatchObject({ cloning: true });
    await vi.waitFor(() => expect(brain.root()).toBeTruthy(), { timeout: 5000 });
    brain.stop();
  });

  it("leaves the block out for bots it is off for, loads the chosen pages, and tells bots when rules are people-only", async () => {
    const { brain, call } = host({ enabled: true });
    await call("PUT", "/api/brain/page", { path: "Brands/acme.md", content: "# Acme\n\nAcme ships in white.\n" });
    expect(brain.promptPart(true, "b1").text).toContain("Hard rules");
    const set = await call("PUT", "/api/brain/settings", { promptOff: ["b2"], alwaysPages: ["Brands/acme.md"], rulesPeopleOnly: true, syncMinutes: 0 });
    expect(set!.body).toMatchObject({ promptOff: ["b2"], alwaysPages: ["Brands/acme.md"], rules: ["Brands/acme.md"], rulesPeopleOnly: true, syncMinutes: 0, secretCheck: true, lock: { held: false }, search: { mode: "keyword" }, block: { limit: 12_000, cut: false } });
    expect(set!.body.block.bytes).toBeGreaterThan(0);
    expect(brain.promptPart(true, "b2").text).toBe("");
    expect(brain.promptPart(true, "b1").text).toContain("Acme ships in white.");
    expect(brain.promptPart(true, "b1").text).not.toContain("# Hard rules");
    expect(brain.promptPart(true, "b1").text).toContain("pages under Rules/ are changed by people only");
    expect(brain.mounts({ id: "b1", name: "ALEX" }).brain).toMatchObject({ env: { OMB_BRAIN_RULES_LOCKED: "1" } });
    const back = await call("PUT", "/api/brain/settings", { promptOff: null, alwaysPages: null, rulesPeopleOnly: false });
    expect(back!.body).toMatchObject({ promptOff: [], alwaysPages: null, rules: ["Rules/hard-rules.md"], rulesPeopleOnly: false });
    expect((brain.mounts({ id: "b1", name: "ALEX" }).brain as { env: Record<string, string> }).env.OMB_BRAIN_RULES_LOCKED).toBeUndefined();
  });

  it("streams a person's change and a bot's reads to whoever watches the map, and stops reading when they leave", async () => {
    const { brain, call } = host({ enabled: true });
    const written: string[] = [];
    let close = () => {};
    const res = { writeHead: () => {}, flushHeaders: () => {}, write: (line: string) => { written.push(line); return true; }, end: () => {}, on: (event: string, fn: () => void) => { if (event === "close") close = fn; } };
    const url = new URL("http://host/api/brain/events");
    await brain.routes({ req: {}, res, url, path: url.pathname, method: "GET", auth: OWNER, json: () => {}, readBody: async () => null } as unknown as RouteContext);
    await new Promise(setImmediate);
    await call("PUT", "/api/brain/page", { path: "Brands/acme.md", content: "# Acme\n" });
    expect(written[0]).toBe(`data: ${JSON.stringify({ kind: "page", by: "Nick", paths: ["Brands/acme.md"] })}\n\n`);
    const file = (brain.mounts({ id: "b1", name: "ALEX" }).brain as { env: Record<string, string> }).env.OMB_BRAIN_ACTIVITY!;
    appendFileSync(file, `${JSON.stringify({ kind: "read", by: "ALEX", paths: ["Brands/acme.md"] })}\n`);
    await vi.waitFor(() => expect(written).toContain(`data: ${JSON.stringify({ kind: "read", by: "ALEX", paths: ["Brands/acme.md"] })}\n\n`), { timeout: 3000 });
    close();
    appendFileSync(file, `${JSON.stringify({ kind: "write", by: "ALEX", paths: ["Brands/acme.md"] })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(written.some((line) => line.includes("\"write\""))).toBe(false);
  });

  it("refuses anyone but the owner and a remote carrying its credentials", async () => {
    const { call } = host();
    expect(await call("GET", "/api/brain", undefined, STRANGER)).toMatchObject({ status: 403 });
    expect(await call("PUT", "/api/brain/settings", { remote: "https://user:pw@github.com/acme/brain.git" })).toMatchObject({ status: 400 });
    expect(await call("PUT", "/api/brain/settings", { dir: "relative/brain" })).toMatchObject({ status: 400 });
    expect(await call("PUT", "/api/brain/settings", { surprise: 1 })).toMatchObject({ status: 400 });
    expect(await call("GET", "/api/brain/search?q=x")).toMatchObject({ status: 409 });
    expect(await call("GET", "/api/elsewhere")).toBeNull();
  });
});
