import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BrainConfig } from "./inhouse-brain-config.ts";
import { createInhouseBrain } from "./inhouse-brain-host.ts";
import { createPacks, PACK_FORMAT } from "./inhouse-packs.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteContext } from "./routes/pass.ts";
import { readSkillLibraryIndex } from "./skill-library.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omb-pack-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const gitOut = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
const put = (root: string, path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const OWNER = { kind: "loopback" } as RequestAuth;

function pack(overrides: Record<string, unknown> = {}): string {
  const dir = temp();
  put(dir, "pack.json", JSON.stringify({
    format: PACK_FORMAT, id: "cooling", name: "Cooling Co", version: "1", team: "team.json", brain: "brain", skills: "skills",
    browserProfiles: [{ id: "flow", name: "Flow Chrome", cdpUrl: "http://127.0.0.1:9333", bots: ["Video", "Nobody"] }],
    everyBotRules: "Quote prices from the datasheet only.", emailDomains: ["cooling.example"],
    questions: [{ id: "trading-name", question: "What name does the company trade under?" }], ...overrides,
  }));
  put(dir, "team.json", JSON.stringify({ format: "openmaus.package" }));
  put(dir, "brain/Rules/hard-rules.md", "---\nalways: true\n---\n# Hard rules\n\nNever invent a stock level.\n");
  put(dir, "brain/Brands/acme.md", "# Acme\n\nAcme chillers ship in white.\n");
  put(dir, "brain/Scripts/ignored.sh", "echo not a page\n");
  put(dir, "skills/quote-writer/SKILL.md", "---\nname: quote-writer\ndescription: Write a customer quote from the price list.\n---\n# Quote writer\n\nUse the price list.\n");
  put(dir, "tools/stock/tool.json", JSON.stringify({ name: "stock_check", description: "Check stock", command: ["./run.sh"] }));
  put(dir, "tools/stock/run.sh", "#!/bin/sh\necho ok\n");
  return dir;
}

function setup() {
  const dataDir = temp();
  let brainConfig: BrainConfig | null = null;
  const brain = createInhouseBrain({ dataDir, config: () => brainConfig ?? undefined, save: (next) => { brainConfig = next; }, mayManage: () => true, personName: () => "Nick" });
  const calls = { teams: 0, profiles: [] as Array<{ id: string; cdpUrl?: string }>, assigned: [] as string[], rules: "", library: false };
  const packs = createPacks({
    dataDir, skillsRoot: join(dataDir, "skills-library"), mayManage: (auth) => auth === OWNER, personName: () => "Nick",
    brain: () => brain.enable(), addBrainEmailDomains: (domains) => brain.addEmailDomains(domains),
    importTeam: async () => { calls.teams += 1; return { section: "Cooling", bots: 3 }; },
    addBrowserProfiles: (profiles) => { calls.profiles.push(...profiles); return profiles.map((profile) => profile.id); },
    assignBrowserProfile: (bot, id) => (bot === "Video" ? (calls.assigned.push(`${bot}:${id}`), null) : "no bot has that name"),
    everyBotRules: () => calls.rules, setEveryBotRules: (text) => { calls.rules = text; },
    enableSkillsLibrary: () => { calls.library = true; },
  });
  const call = async (method: string, path: string, body?: unknown, auth = OWNER) => {
    let answer: { status: number; body: any } | null = null;
    const out = await packs.routes({ req: {}, res: {}, url: new URL(`http://host${path}`), path, method, auth, json: (_r: unknown, status: number, value: unknown) => { answer = { status, body: value }; }, readBody: async () => body } as unknown as RouteContext);
    return out === PASS ? null : answer!;
  };
  return { dataDir, brain, packs, calls, call, brainDir: () => join(dataDir, "brain") };
}

describe("packs", () => {
  it("installs the team, brain pages, skills, tools, browser profiles and rules a pack brings", async () => {
    const { call, calls, brain, brainDir, dataDir } = setup();
    const installed = await call("POST", "/api/packs/install", { source: pack() });
    expect(installed!.status).toBe(201);
    expect(installed!.body).toMatchObject({
      id: "cooling", version: "1", brain: { added: ["Brands/acme.md"], updated: ["Rules/hard-rules.md"], kept: [] },
      skills: { added: ["quote-writer"] }, team: { added: true, section: "Cooling", bots: 3 },
      browserProfiles: { added: ["flow"], assigned: ["Video → flow"], failed: ["Nobody: no bot has that name"] },
      everyBotRules: "set", tools: ["stock_check"], questions: 1,
    });
    expect(calls).toMatchObject({ teams: 1, profiles: [{ id: "flow", name: "Flow Chrome", cdpUrl: "http://127.0.0.1:9333" }], rules: "Quote prices from the datasheet only.", library: true });
    expect(brain.settings()).toMatchObject({ enabled: true, emailDomains: ["cooling.example"] });
    expect(brain.promptPart(true).text).toContain("Never invent a stock level.");
    expect(gitOut(brainDir(), "log", "-1", "--format=%an|%s")).toBe("Cooling Co pack|pack(cooling): version 1");
    expect(gitOut(brainDir(), "ls-files")).not.toContain("Scripts/ignored.sh");
    expect(readSkillLibraryIndex(join(dataDir, "skills-library"))["quote-writer"]).toMatchObject({ source: "pack:cooling", everyBot: true, reviewState: "approved" });
    expect((await call("GET", "/api/packs"))!.body.packs).toMatchObject([{ id: "cooling", name: "Cooling Co", tools: ["stock_check"], team: { section: "Cooling", bots: 3 } }]);
  });

  it("updates what the customer left alone and keeps what they changed", async () => {
    const { call, calls, brainDir, dataDir } = setup();
    const source = pack();
    await call("POST", "/api/packs/install", { source });
    put(brainDir(), "Brands/acme.md", "# Acme\n\nOur own note: Acme ships in grey now.\n");
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "customer edit"], { cwd: brainDir() });
    put(source, "brain/Brands/acme.md", "# Acme\n\nAcme chillers ship in white or black.\n");
    put(source, "brain/Rules/hard-rules.md", "---\nalways: true\n---\n# Hard rules\n\nNever invent a stock level or a lead time.\n");
    put(source, "skills/quote-writer/SKILL.md", "---\nname: quote-writer\ndescription: Write a customer quote from the current price list.\n---\n# Quote writer\n");
    put(source, "pack.json", readFileSync(join(source, "pack.json"), "utf8").replace('"version":"1"', '"version":"2"'));
    const updated = await call("POST", "/api/packs/cooling/update", {});
    expect(updated!.body).toMatchObject({ version: "2", brain: { added: [], updated: ["Rules/hard-rules.md"], kept: ["Brands/acme.md"] }, skills: { updated: ["quote-writer"] }, team: { added: false }, everyBotRules: "kept" });
    expect(calls.teams).toBe(1);
    expect(readFileSync(join(brainDir(), "Brands/acme.md"), "utf8")).toContain("grey");
    expect(readFileSync(join(dataDir, "skills-library", "skills", "quote-writer", "SKILL.md"), "utf8")).toContain("current price list");
  });

  it("writes the setup answers to a brain page in the person's name", async () => {
    const { call, brainDir } = setup();
    await call("POST", "/api/packs/install", { source: pack({ team: undefined, browserProfiles: undefined }) });
    expect((await call("POST", "/api/packs/cooling/answers", { answers: { "trading-name": "Cooling Co Ltd", unknown: "x" } }))!.status).toBe(200);
    expect(readFileSync(join(brainDir(), "Company/setup-cooling.md"), "utf8")).toContain("## What name does the company trade under?\n\nCooling Co Ltd");
    expect(gitOut(brainDir(), "log", "-1", "--format=%an")).toBe("Nick");
    expect((await call("GET", "/api/packs"))!.body.packs[0].questions[0].answer).toBe("Cooling Co Ltd");
  });

  it("refuses a pack without a valid manifest, a path out of the pack, and anyone but the owner", async () => {
    const { call, dataDir } = setup();
    const empty = temp();
    expect(await call("POST", "/api/packs/install", { source: empty })).toMatchObject({ status: 400, body: { error: expect.stringContaining("no pack.json") } });
    expect(await call("POST", "/api/packs/install", { source: pack({ id: "Bad Id" }) })).toMatchObject({ status: 400, body: { error: expect.stringContaining("id") } });
    expect(await call("POST", "/api/packs/install", { source: pack({ brain: "../elsewhere" }) })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/packs/install", { source: "relative/folder" })).toMatchObject({ status: 400 });
    expect(await call("GET", "/api/packs", undefined, { kind: "session" } as RequestAuth)).toMatchObject({ status: 403 });
    expect(await call("POST", "/api/packs/missing/update", {})).toMatchObject({ status: 404 });
    expect(spawnSync("ls", ["-A", join(dataDir, "packs")], { encoding: "utf8" }).stdout.trim()).toBe("");
  });

  it("installs from a git repository", async () => {
    const source = pack();
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: source });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: source });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "pack"], { cwd: source });
    const { call } = setup();
    expect(await call("POST", "/api/packs/install", { source: `file://${source}` })).toMatchObject({ status: 201, body: { id: "cooling", tools: ["stock_check"] } });
  });
});
