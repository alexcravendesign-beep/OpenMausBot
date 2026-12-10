import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
  let stored: BrainConfig | null = initial;
  const brain = createInhouseBrain({
    dataDir, config: () => stored ?? undefined, save: (next) => { stored = next; },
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
  return { brain, call, dataDir, stored: () => stored };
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
