import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrainConfig } from "./inhouse-brain-config.ts";
import { createInhouseBrain } from "./inhouse-brain-host.ts";
import { parsePackageDocument } from "../shared/package-format.ts";
import { writeShareFolder } from "../shared/share-folder.ts";
import { isAccessRefusal } from "./inhouse-brain-sync.ts";
import type { ServiceUnit } from "./inhouse-pack-runtime.ts";
import { botFolderName, createPacks, PACK_FORMAT, type PackRoutine } from "./inhouse-packs.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteContext } from "./routes/pass.ts";
import { readSkillLibraryIndex } from "./skill-library.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omb-pack-")); dirs.push(dir); return dir; };
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const gitOut = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
const put = (root: string, path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const OWNER = { kind: "loopback" } as RequestAuth;

const TEAM = {"format": "openmaus.package", "version": 2, "package": {"id": "demo-cooling-team", "release": "1.0.0", "name": "Demo Cooling team", "team": {"name": "Demo Cooling", "brief": "We sell commercial fridges.", "leader": "video"}, "agents": [{"key": "video", "name": "Video Bot", "title": "Video maker", "soul": "You make product videos.\n", "appearance": {"color": "purple"}}, {"key": "office", "name": "Office Bot", "title": "Office", "soul": "You run the office.\n", "appearance": {"color": "cyan"}}], "tagline": "A two-bot cooling sales team.", "summary": "Video and office bots for a fridge seller.", "category": "Sales", "author": {"name": "Demo"}, "license": "Proprietary", "outcomes": ["Product videos."], "setupMinutes": 5, "requirements": {"apps": [], "capabilities": []}}};

function teamDocument(key: string, name: string) {
  const document = structuredClone(TEAM);
  document.package.id = `${key}-team`;
  document.package.team = { name, brief: "We sell commercial fridges.", leader: key };
  document.package.agents = [{ key, name, title: "Office", soul: "You run the office.\n", appearance: { color: "cyan" } }];
  return document;
}

function pack(overrides: Record<string, unknown> = {}): string {
  const dir = temp();
  put(dir, "pack.json", JSON.stringify({
    format: PACK_FORMAT, id: "cooling", name: "Cooling Co", version: "1", team: "team.json", brain: "brain", skills: "skills", topics: "topics",
    browserProfiles: [{ id: "flow", name: "Flow Chrome", cdpUrl: "http://127.0.0.1:9333", bots: ["Video", "Nobody"] }],
    everyBotRules: "Quote prices from the datasheet only.", emailDomains: ["cooling.example"],
    questions: [{ id: "trading-name", question: "What name does the company trade under?" }], ...overrides,
  }));
  put(dir, "team.json", JSON.stringify(TEAM));
  put(dir, "brain/Rules/hard-rules.md", "---\nalways: true\n---\n# Hard rules\n\nNever invent a stock level.\n");
  put(dir, "brain/Brands/acme.md", "# Acme\n\nAcme chillers ship in white.\n");
  put(dir, "brain/Scripts/ignored.sh", "echo not a page\n");
  put(dir, "skills/quote-writer/SKILL.md", "---\nname: quote-writer\ndescription: Write a customer quote from the price list.\n---\n# Quote writer\n\nUse the price list.\n");
  put(dir, "tools/stock/tool.json", JSON.stringify({ name: "stock_check", description: "Check stock", command: ["./run.sh"] }));
  put(dir, "tools/stock/run.sh", "#!/bin/sh\necho ok\n");
  put(dir, "topics/video-bot/render-steps.md", "# Render steps\n\nCut to 30 seconds.\n");
  put(dir, "topics/_shared/brand.md", "# Brand\n\nWhite and blue.\n");
  put(dir, "topics/_shared/holders.json", JSON.stringify({ "brand.md": ["video-bot", "office-bot", "nobody"] }));
  return dir;
}

function gitPack(): string {
  const source = pack();
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: source });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: source });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "pack"], { cwd: source });
  return source;
}

/** Serves a local pack repo at an https:// address through git's url.insteadOf, which ignores the token header. */
function httpsPack(source = gitPack(), url = "https://packs.example/cooling.git"): string {
  const home = temp();
  writeFileSync(join(home, ".gitconfig"), `[url "file://${source}"]\n\tinsteadOf = ${url}\n`);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", home);
  return url;
}

function filesHolding(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).filter((path) => readFileSync(path, "latin1").includes(text));
}

function setup(options: { importOnly?: string[]; memoryDir?: (folder: string, botId?: string) => string; path?: string } = {}) {
  const dataDir = temp();
  let brainConfig: BrainConfig | null = null;
  const brain = createInhouseBrain({ dataDir, config: () => brainConfig ?? undefined, save: (next) => { brainConfig = next; }, mayManage: () => true, personName: () => "Nick" });
  const machine = { routines: new Map<string, PackRoutine>(), services: new Map<string, ServiceUnit & { state: "running" | "stopped" }>(), restarts: [] as string[], started: [] as string[], node: process.execPath, brainCalls: 0 };
  const calls = { teams: 0, written: [] as string[], imported: [] as string[], profiles: [] as Array<{ id: string; cdpUrl?: string }>, cdpUrls: {} as Record<string, string>, assigned: [] as string[], rules: "", library: false, memoryFor: [] as string[] };
  const packs = createPacks({
    dataDir, skillsRoot: join(dataDir, "skills-library"), mayManage: (auth) => auth === OWNER, personName: () => "Nick",
    brain: () => (machine.brainCalls++, brain.enable()), addBrainEmailDomains: (domains) => brain.addEmailDomains(domains), tokens: brain.packTokens,
    importTeam: async (folder) => {
      calls.teams += 1;
      if (folder.kind !== "package") throw new Error("not a package");
      calls.imported.push(`${folder.scope}:${folder.document.package.agents.map((agent) => agent.name).join(",")}`);
      return { section: folder.document.package.team?.name ?? "", bots: folder.document.package.agents.length, botIds: folder.document.package.agents.filter((agent) => !options.importOnly || options.importOnly.includes(botFolderName(agent.name))).map((agent) => ({ id: `id-${agent.key}`, name: agent.name, folder: botFolderName(agent.name) })) };
    },
    botMemory: (folder, botId) => (calls.memoryFor.push(`${folder}:${botId ?? "by name"}`), ["video-bot", "office-bot"].includes(folder)
      ? { dir: (mkdirSync(join(dataDir, "memory", options.memoryDir?.(folder, botId) ?? folder), { recursive: true }), join(dataDir, "memory", options.memoryDir?.(folder, botId) ?? folder)), written: () => { calls.written.push(folder); } }
      : null),
    addBrowserProfiles: (profiles) => { calls.profiles.push(...profiles); return profiles.map((profile) => profile.id); },
    setBrowserCdpUrls: (cdpUrls) => { Object.assign(calls.cdpUrls, cdpUrls); },
    assignBrowserProfile: (bot, id) => (bot === "Video" ? (calls.assigned.push(`${bot}:${id}`), null) : "no bot has that name"),
    everyBotRules: () => calls.rules, setEveryBotRules: (text) => { calls.rules = text; },
    enableSkillsLibrary: () => { calls.library = true; },
    botId: (folder) => (folder === "office-bot" ? "id-customer-office" : null),
    runtime: {
      get node() { return machine.node; }, appUrl: () => "http://127.0.0.1:9", platform: "linux", path: options.path ?? process.env.PATH ?? "", secrets: brain.packSecrets,
      services: {
        kind: "systemd",
        install: (unit, options) => {
          const state = options?.start === false ? "stopped" : "running";
          if (state === "running") machine.started.push(unit.label);
          machine.services.set(unit.label, { ...unit, state });
          return { state };
        },
        start: (label) => (machine.services.get(label)!.state = "running", { state: "running" }),
        stop: (label) => (machine.services.get(label)!.state = "stopped", { state: "stopped" }),
        restart: (label) => (machine.restarts.push(label), { state: machine.services.get(label)?.state ?? "missing" }),
        remove: (label) => { machine.services.delete(label); },
        status: (label) => ({ state: machine.services.get(label)?.state ?? "missing" }),
      },
      putRoutine: (id, routine) => { const key = id ?? `routine-${machine.routines.size + 1}`; machine.routines.set(key, routine); return key; },
      removeRoutine: (id) => { machine.routines.delete(id); },
      routineExists: (id) => machine.routines.has(id),
      setRoutineCode: (id, code) => { const held = machine.routines.get(id); if (held) held.code = code; return Boolean(held); },
    },
  });
  const call = async (method: string, path: string, body?: unknown, auth = OWNER) => {
    let answer: { status: number; body: any } | null = null;
    const out = await packs.routes({ req: {}, res: {}, url: new URL(`http://host${path}`), path, method, auth, json: (_r: unknown, status: number, value: unknown) => { answer = { status, body: value }; }, readBody: async () => body } as unknown as RouteContext);
    return out === PASS ? null : answer!;
  };
  return { dataDir, brain, packs, calls, call, machine, brainDir: () => join(dataDir, "brain"), brainConfig: () => brainConfig, setBrainConfig: (next: BrainConfig) => { brainConfig = next; } };
}

describe("packs", () => {
  it("rewrites a pack's commands, routines and services for the Node the app now runs on, keeping a stopped service stopped", async () => {
    const { call, machine, dataDir, packs } = setup();
    const source = temp();
    put(source, "pack.json", JSON.stringify({
      format: PACK_FORMAT, id: "news", name: "News", team: "office.json",
      commands: [{ name: "news", path: "bin/news", description: "Build a story" }],
      routines: [{ id: "digest", name: "Digest", run: ["news", "digest"], everyMinutes: 60, bot: "Office Bot" }],
      services: [{ id: "relay", name: "Relay", run: ["news", "relay"] }, { id: "preview", name: "Preview", run: ["news", "preview"] }],
      setup: [{ name: "count", run: ["sh", "-c", "echo x >> {data}/setup-runs"] }],
    }));
    put(source, "office.json", JSON.stringify(teamDocument("office", "Office Bot")));
    put(source, "bin/news", "#!/bin/sh\necho news\n");
    expect((await call("POST", "/api/packs/install", { source }))!.status).toBe(201);
    await call("POST", "/api/packs/news/services/relay/stop");
    expect(await packs.repoint(), "nothing to do while Node stays put").toEqual({ moved: [], failed: [] });
    [...machine.routines.values()][0]!.everyMinutes = 15;
    machine.brainCalls = 0;

    machine.node = "/opt/homebrew/Cellar/node/23.1.0/bin/node";
    machine.started.length = 0;
    expect(await packs.repoint()).toEqual({ moved: ["news"], failed: [] });
    expect(readFileSync(join(dataDir, "packs/.bin/news"), "utf8")).toContain("'/opt/homebrew/Cellar/node/23.1.0/bin/node'");
    expect([...machine.routines.values()][0]!.code).toContain("/opt/homebrew/Cellar/node/23.1.0/bin/node");
    expect([...machine.routines.values()][0]!.everyMinutes, "the owner's schedule stays").toBe(15);
    expect(JSON.parse(readFileSync(join(dataDir, "pack-state/news.run.json"), "utf8")).tools).toMatchObject([{ name: "news", argv: ["/opt/homebrew/Cellar/node/23.1.0/bin/node", expect.any(String), dataDir, "exec", "news", "news"] }]);
    expect(machine.brainCalls, "a brain the owner turned off stays off").toBe(0);
    const units = [...machine.services.values()];
    expect(units.map((unit) => unit.argv[0])).toEqual(["/opt/homebrew/Cellar/node/23.1.0/bin/node", "/opt/homebrew/Cellar/node/23.1.0/bin/node"]);
    expect(units.map((unit) => `${unit.label.split("-").at(-1)}:${unit.state}`).sort()).toEqual(["preview:running", "relay:stopped"]);
    expect(machine.started.map((label) => label.split("-").at(-1))).toEqual(["preview"]);
    expect(readFileSync(join(dataDir, "pack-data/news/setup-runs"), "utf8"), "setup steps do not run again").toBe("x\n");
    expect(await packs.repoint()).toEqual({ moved: [], failed: [] });
  });

  it("gives each bot its own topics and the shared ones it holds, keeping topics the customer changed", async () => {
    const { call, calls, dataDir } = setup();
    const source = pack();
    expect((await call("POST", "/api/packs/install", { source }))!.body.topics).toEqual({
      added: ["video-bot/render-steps.md", "video-bot/brand.md", "office-bot/brand.md"], updated: [], kept: [], noBot: ["nobody"],
    });
    expect(calls.written).toEqual(["video-bot", "office-bot"]);
    expect(calls.memoryFor, "topics go to the bots this pack imported, not the first bot with the name").toEqual(["video-bot:id-video", "office-bot:id-office", "nobody:by name"]);
    expect(readFileSync(join(dataDir, "memory/office-bot/brand.md"), "utf8")).toContain("White and blue.");
    writeFileSync(join(dataDir, "memory/office-bot/brand.md"), "# Brand\n\nOur own colours.\n");
    put(source, "topics/_shared/brand.md", "# Brand\n\nWhite, blue and grey.\n");
    expect((await call("POST", "/api/packs/install", { source }))!.body.topics).toEqual({
      added: [], updated: ["video-bot/brand.md"], kept: ["office-bot/brand.md"], noBot: ["nobody"],
    });
    expect(readFileSync(join(dataDir, "memory/video-bot/brand.md"), "utf8")).toContain("grey");
    expect(readFileSync(join(dataDir, "memory/office-bot/brand.md"), "utf8")).toContain("Our own colours.");
  });

  it("leaves out the topic files a pack skips, for every bot", async () => {
    const { call, dataDir } = setup();
    const source = pack({ topicsSkip: ["brand.md"] });
    expect((await call("POST", "/api/packs/install", { source }))!.body.topics.added).toEqual(["video-bot/render-steps.md"]);
    expect(existsSync(join(dataDir, "memory/video-bot/brand.md"))).toBe(false);
    expect(existsSync(join(dataDir, "memory/office-bot/brand.md"))).toBe(false);
  });

  it("gives topics for a bot the pack did not import to the workspace's bot with that name", async () => {
    const { call, calls, dataDir } = setup({ importOnly: ["video-bot"] });
    expect((await call("POST", "/api/packs/install", { source: pack() }))!.body.topics.added).toContain("office-bot/brand.md");
    expect(calls.memoryFor).toContain("office-bot:by name");
    expect(readFileSync(join(dataDir, "memory/office-bot/brand.md"), "utf8")).toContain("White and blue.");
  });

  it("gives a bot a later team import created the topics its name was given before", async () => {
    const { call, dataDir } = setup({ memoryDir: (folder, botId) => (botId ? `${folder}-${botId}` : folder) });
    const source = pack({ team: "video.json" });
    put(source, "video.json", JSON.stringify(teamDocument("video", "Video Bot")));
    expect((await call("POST", "/api/packs/install", { source }))!.body.topics.added).toContain("office-bot/brand.md");
    put(source, "office.json", JSON.stringify(teamDocument("office", "Office Bot")));
    put(source, "pack.json", JSON.stringify({ ...JSON.parse(readFileSync(join(source, "pack.json"), "utf8")), team: ["video.json", "office.json"] }));
    expect((await call("POST", "/api/packs/install", { source }))!.body.topics.added).toEqual(["office-bot/brand.md"]);
    expect(readFileSync(join(dataDir, "memory/office-bot-id-office/brand.md"), "utf8")).toContain("White and blue.");
  });

  it("never copies a topic that a link in the pack points at outside it", async () => {
    const { call, dataDir } = setup();
    const source = pack(), outside = temp();
    put(outside, "secret.md", "# Secret\n\nA host file.\n");
    put(outside, "holders.json", JSON.stringify({ "secret.md": ["office-bot"] }));
    rmSync(join(source, "topics/_shared"), { recursive: true });
    symlinkSync(outside, join(source, "topics/_shared"));
    const installed = await call("POST", "/api/packs/install", { source });
    expect(installed!.body.topics.added).toEqual(["video-bot/render-steps.md"]);
    expect(existsSync(join(dataDir, "memory/office-bot/secret.md"))).toBe(false);
  });

  it("points a browser profile the pack added at the port its answers give", async () => {
    const { call, calls } = setup();
    await call("POST", "/api/packs/install", { source: pack({
      browserProfiles: [{ id: "flow", name: "Flow Chrome", cdpUrl: "http://127.0.0.1:{CDP_PORT}" }],
      questions: [{ id: "cdp-port", question: "Which port?", env: "CDP_PORT", default: "9333" }],
    }) });
    expect(calls.cdpUrls).toEqual({ flow: "http://127.0.0.1:9333" });
    await call("POST", "/api/packs/cooling/answers", { answers: { "cdp-port": "9444" } });
    expect(calls.cdpUrls).toEqual({ flow: "http://127.0.0.1:9444" });
  });

  it("installs a pack whose browser profile waits on an unanswered question, and points it once answered", async () => {
    const { call, calls } = setup();
    const installed = await call("POST", "/api/packs/install", { source: pack({
      browserProfiles: [{ id: "flow", name: "Flow Chrome", cdpUrl: "http://{CDP_HOST}:9333" }],
      questions: [{ id: "cdp-host", question: "Which host?", env: "CDP_HOST" }],
    }) });
    expect(installed!.status).toBe(201);
    expect(calls.cdpUrls).toEqual({});
    await call("POST", "/api/packs/cooling/answers", { answers: { "cdp-host": "10.0.0.5" } });
    expect(calls.cdpUrls).toEqual({ flow: "http://10.0.0.5:9333" });
  });

  it("installs the team, brain pages, skills, tools, browser profiles and rules a pack brings", async () => {
    const { call, calls, brain, brainDir, dataDir } = setup();
    const installed = await call("POST", "/api/packs/install", { source: pack() });
    expect(installed!.status).toBe(201);
    expect(installed!.body).toMatchObject({
      id: "cooling", version: "1", brain: { added: ["Brands/acme.md"], updated: ["Rules/hard-rules.md"], kept: [] },
      skills: { added: ["quote-writer"] }, teams: [{ path: "team.json", added: true, section: "Demo Cooling", bots: 2 }],
      browserProfiles: { added: ["flow"], assigned: ["Video → flow"], failed: ["Nobody: no bot has that name"] },
      everyBotRules: "set", tools: ["stock_check"], questions: 1,
    });
    expect(calls).toMatchObject({ teams: 1, profiles: [{ id: "flow", name: "Flow Chrome" }], cdpUrls: { flow: "http://127.0.0.1:9333" }, rules: "Quote prices from the datasheet only.", library: true });
    expect(brain.settings()).toMatchObject({ enabled: true, emailDomains: ["cooling.example"] });
    expect(brain.promptPart(true).text).toContain("Never invent a stock level.");
    expect(gitOut(brainDir(), "log", "-1", "--format=%an|%s")).toBe("Cooling Co pack|pack(cooling): version 1");
    expect(gitOut(brainDir(), "ls-files")).not.toContain("Scripts/ignored.sh");
    expect(readSkillLibraryIndex(join(dataDir, "skills-library"))["quote-writer"]).toMatchObject({ source: "pack:cooling", everyBot: true, reviewState: "approved" });
    expect((await call("GET", "/api/packs"))!.body.packs).toMatchObject([{ id: "cooling", name: "Cooling Co", tools: ["stock_check"], teams: [{ path: "team.json", section: "Demo Cooling", bots: 2 }] }]);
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
    expect(updated!.body).toMatchObject({ version: "2", brain: { added: [], updated: ["Rules/hard-rules.md"], kept: ["Brands/acme.md"] }, skills: { updated: ["quote-writer"] }, teams: [{ path: "team.json", added: false }], everyBotRules: "kept" });
    expect(calls.teams).toBe(1);
    expect(readFileSync(join(brainDir(), "Brands/acme.md"), "utf8")).toContain("grey");
    expect(readFileSync(join(dataDir, "skills-library", "skills", "quote-writer", "SKILL.md"), "utf8")).toContain("current price list");
  });

  it("lists the bots a pack created by id, and removes the pack but keeps its bots and pages", async () => {
    const { call, brainDir, dataDir } = setup();
    await call("POST", "/api/packs/install", { source: pack() });
    expect((await call("GET", "/api/packs"))!.body.packs[0].teams[0].botIds).toEqual([{ id: "id-video", name: "Video Bot", folder: "video-bot" }, { id: "id-office", name: "Office Bot", folder: "office-bot" }]);
    expect(await call("DELETE", "/api/packs/cooling")).toEqual({ status: 200, body: { removed: "cooling" } });
    expect((await call("GET", "/api/packs"))!.body.packs).toEqual([]);
    expect(existsSync(join(dataDir, "packs", "cooling"))).toBe(false);
    expect(existsSync(join(brainDir(), "Brands/acme.md"))).toBe(true);
    expect(await call("DELETE", "/api/packs/cooling")).toMatchObject({ status: 404 });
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

  it("adds template folders as teams and keeps the pack's own folders out of a brain at its top", async () => {
    const source = pack({ brain: ".", brainSkip: ["Box"], tools: "Scripts/tools", team: ["team.json", "templates/office"] });
    for (const [path, body] of Object.entries(writeShareFolder(parsePackageDocument(teamDocument("office", "Office Bot"), { trust: "file" }), "department"))) put(join(source, "templates/office"), path, String(body));
    put(source, "Box/vm.md", "# The box\n\nOnly true on one machine.\n");
    put(source, "Scripts/tools/stock/tool.json", JSON.stringify({ name: "stock_level", description: "Stock level", command: ["../../bin/stock"] }));
    put(source, "Scripts/bin/stock", "#!/bin/sh\necho 4\n");
    const { call, calls, brainDir } = setup();
    const installed = await call("POST", "/api/packs/install", { source });
    expect(installed).toMatchObject({ status: 201, body: { tools: ["stock_level"], teams: [{ path: "team.json", added: true }, { path: "templates/office", added: true, section: "Office Bot", bots: 1 }] } });
    expect(calls.imported).toEqual(["department:Video Bot,Office Bot", "department:Office Bot"]);
    const pages = gitOut(brainDir(), "ls-files");
    expect(pages).toContain("brain/Brands/acme.md");
    for (const left of ["Box/vm.md", "pack.json", "team.json", "templates/office/team.md", "skills/quote-writer/SKILL.md", "Scripts/tools/stock/tool.json"]) expect(pages).not.toContain(left);
  });

  it("installs from a git repository", async () => {
    const source = gitPack();
    const { call } = setup();
    expect(await call("POST", "/api/packs/install", { source: `file://${source}` })).toMatchObject({ status: 201, body: { id: "cooling", tools: ["stock_check"] } });
  });

  it("keeps one token per pack beside the brain's, keyed to its repo, never shown or written elsewhere, and drops it with the pack", async () => {
    const source = httpsPack();
    const { call, dataDir, brainConfig } = setup();
    const token = "github_pat_packonly0123456789";
    await call("POST", "/api/packs/install", { source, token });
    expect(brainConfig()?.packTokens).toEqual({ cooling: { repo: source, token } });
    const listed = (await call("GET", "/api/packs"))!.body.packs[0];
    expect(listed).toMatchObject({ remote: true, hasToken: true, offerBrainToken: false });
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(filesHolding(dataDir, token)).toEqual([]);
    expect(await call("POST", "/api/packs/cooling/update", {})).toMatchObject({ status: 200 });
    expect(await call("DELETE", "/api/packs/cooling/token")).toEqual({ status: 200, body: { id: "cooling", hasToken: false } });
    expect(brainConfig()?.packTokens).toBeUndefined();
    expect(await call("PUT", "/api/packs/cooling/token", { useBrainToken: true })).toMatchObject({ status: 400, body: { error: "The brain has no token saved." } });
    expect(await call("PUT", "/api/packs/cooling/token", { token: "github_pat_replaced" })).toEqual({ status: 200, body: { id: "cooling", hasToken: true } });
    expect(await call("PUT", "/api/packs/cooling/token", { token: "x", value: 1 })).toMatchObject({ status: 400 });
    expect(await call("DELETE", "/api/packs/cooling")).toMatchObject({ status: 200 });
    expect(brainConfig()?.packTokens).toBeUndefined();
  });

  it("updates a pack with its own saved token when another pack shares the repo", async () => {
    const repo = gitPack();
    spawnSync("git", ["checkout", "-q", "-b", "other"], { cwd: repo });
    const manifest = JSON.parse(readFileSync(join(repo, "pack.json"), "utf8"));
    writeFileSync(join(repo, "pack.json"), JSON.stringify({ ...manifest, id: "cooling-two", name: "Cooling Two" }));
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "second pack"], { cwd: repo });
    const source = httpsPack(repo);
    const { call, brain, brainConfig } = setup();
    await call("POST", "/api/packs/install", { source, branch: "other", token: "github_pat_two" });
    await call("POST", "/api/packs/install", { source, branch: "main", token: "github_pat_one" });
    expect(brainConfig()?.packTokens).toEqual({ "cooling-two": { repo: source, token: "github_pat_two" }, cooling: { repo: source, token: "github_pat_one" } });
    const asked: string[] = [];
    const get = brain.packTokens.get;
    brain.packTokens.get = (id) => { asked.push(id); return get(id); };
    expect(await call("POST", "/api/packs/cooling/update", {})).toMatchObject({ status: 200 });
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((id) => id === "cooling")).toBe(true);
    brain.packTokens.get = get;
    expect(await call("DELETE", "/api/packs/cooling-two")).toMatchObject({ status: 200 });
    expect(await call("POST", "/api/packs/install", { source, branch: "other" })).toMatchObject({ status: 201 });
    expect(brainConfig()?.packTokens?.["cooling-two"]).toEqual({ repo: source, token: "github_pat_one" });
    expect(await call("DELETE", "/api/packs/cooling-two")).toMatchObject({ status: 200 });
    expect(await call("POST", "/api/packs/install", { source, branch: "other", token: " " })).toMatchObject({ status: 201 });
    expect(brainConfig()?.packTokens?.["cooling-two"]).toEqual({ repo: source, token: "github_pat_one" });
    expect(await call("PUT", "/api/packs/cooling-two/token", { token: "github_pat_own" })).toMatchObject({ status: 200 });
    expect(await call("POST", "/api/packs/install", { source, branch: "other" })).toMatchObject({ status: 201 });
    expect(brainConfig()?.packTokens?.["cooling-two"]).toEqual({ repo: source, token: "github_pat_own" });
  });

  it("does not bring back a token removed while an update was running", async () => {
    const source = httpsPack();
    const { call, brain, brainConfig } = setup();
    await call("POST", "/api/packs/install", { source, token: "github_pat_old" });
    const get = brain.packTokens.get;
    brain.packTokens.get = (id) => { const saved = get(id); brain.packTokens.set(id, null); return saved; };
    expect(await call("POST", "/api/packs/cooling/update", {})).toMatchObject({ status: 200 });
    brain.packTokens.get = get;
    expect(brainConfig()?.packTokens).toBeUndefined();
  });

  it("takes no token for a pack reached over SSH or file://, where git would not send it", async () => {
    const { call, brainConfig } = setup();
    await call("POST", "/api/packs/install", { source: `file://${gitPack()}`, token: "github_pat_unused" });
    expect(brainConfig()?.packTokens).toBeUndefined();
    expect((await call("GET", "/api/packs"))!.body.packs[0]).toMatchObject({ remote: false, hasToken: false, offerBrainToken: false });
    expect(await call("PUT", "/api/packs/cooling/token", { token: "anything" })).toMatchObject({ status: 400 });
    expect(brainConfig()?.packTokens).toBeUndefined();
  });

  it("sends the brain's token only to a pack on the brain's host", async () => {
    const source = httpsPack();
    const { call, setBrainConfig, brainConfig } = setup();
    await call("POST", "/api/packs/install", { source });
    setBrainConfig({ ...brainConfig(), remote: "https://github.com/acme/brain.git", token: "github_pat_brainonly" });
    expect((await call("GET", "/api/packs"))!.body.packs[0]).toMatchObject({ remote: true, hasToken: false, offerBrainToken: false });
    expect(await call("PUT", "/api/packs/cooling/token", { useBrainToken: true })).toMatchObject({ status: 400, body: { error: expect.stringContaining("only offered to a pack on the brain's own host") } });
    expect(brainConfig()?.packTokens).toBeUndefined();
    setBrainConfig({ ...brainConfig(), remote: "https://packs.example/brain.git" });
    expect((await call("GET", "/api/packs"))!.body.packs[0]).toMatchObject({ offerBrainToken: true });
    expect(await call("PUT", "/api/packs/cooling/token", { useBrainToken: true })).toEqual({ status: 200, body: { id: "cooling", hasToken: true } });
    expect(brainConfig()?.packTokens).toEqual({ cooling: { repo: source, token: "github_pat_brainonly" } });
  });

  it("offers the brain's token for a pack on the brain's host, takes no token for a folder, and names a refused token", async () => {
    const { call, brain } = setup();
    await call("POST", "/api/packs/install", { source: pack() });
    expect((await call("GET", "/api/packs"))!.body.packs[0]).toMatchObject({ remote: false, hasToken: false, offerBrainToken: false });
    expect(await call("PUT", "/api/packs/cooling/token", { token: "abc" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("Only a pack from an https:// repo takes a token") } });
    expect(brain.packTokens.brain()).toEqual({ remote: null, token: null });
    for (const line of ["fatal: Authentication failed for 'https://github.com/a/b.git/'", "remote: Repository not found.", "fatal: could not read Username for 'https://github.com': terminal prompts disabled", "The requested URL returned error: 403"]) expect(isAccessRefusal(line)).toBe(true);
    expect(isAccessRefusal("fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com")).toBe(false);
  });

  it("refuses a pack whose command another installed pack already has", async () => {
    const { call, dataDir } = setup();
    const source = temp();
    for (const id of ["first", "second"]) {
      put(source, `packs/${id}/pack.json`, JSON.stringify({ format: PACK_FORMAT, id, name: id, commands: [{ name: "build", path: `packs/${id}/bin/build`, description: "Build" }] }));
      put(source, `packs/${id}/bin/build`, `#!/bin/sh\necho ${id}\n`);
    }
    expect((await call("POST", "/api/packs/install", { source, pack: "packs/first" }))!.status).toBe(201);
    await expect(call("POST", "/api/packs/install", { source, pack: "packs/second" })).resolves.toMatchObject({ status: 400, body: { error: expect.stringContaining("the first pack already has") } });
    expect(spawnSync(join(dataDir, "packs/.bin/build"), { encoding: "utf8" }).stdout.trim()).toBe("first");
  });

  it("installs none of the chosen packs when two of them bring the same command", async () => {
    const { call } = setup();
    const source = temp();
    for (const id of ["first", "second"]) {
      put(source, `packs/${id}/pack.json`, JSON.stringify({ format: PACK_FORMAT, id, name: id, commands: [{ name: "build", path: `packs/${id}/bin/build`, description: "Build" }] }));
      put(source, `packs/${id}/bin/build`, `#!/bin/sh\necho ${id}\n`);
    }
    await expect(call("POST", "/api/packs/install", { source, packs: ["packs/first", "packs/second"] })).resolves.toMatchObject({ status: 400, body: { error: expect.stringContaining("both bring the command build") } });
    expect((await call("GET", "/api/packs"))!.body.packs).toEqual([]);
  });

  it("keeps a shared script a nested pack's service runs from the top of the repo", async () => {
    const { call, dataDir } = setup();
    const source = temp();
    put(source, "packs/relay/pack.json", JSON.stringify({ format: PACK_FORMAT, id: "relay", name: "Relay", services: [{ id: "relay", name: "Relay", run: ["sh", "{root}/shared/relay.sh"] }] }));
    put(source, "shared/relay.sh", "sleep 60\n");
    put(source, "unused/big.txt", "x\n");
    expect((await call("POST", "/api/packs/install", { source, pack: "packs/relay" }))!.status).toBe(201);
    expect(existsSync(join(dataDir, "packs/relay/shared/relay.sh"))).toBe(true);
    expect(existsSync(join(dataDir, "packs/relay/unused"))).toBe(false);
  });

  it("hides the pack's saved keys in a failed setup step's output", async () => {
    const { call } = setup();
    const source = pack({
      questions: [{ id: "key", question: "Key?", env: "SETUP_KEY", secret: true }],
      setup: [{ name: "prepare", run: ["sh", "-c", "echo \"key is $SETUP_KEY\"; exit 1"] }],
    });
    await call("POST", "/api/packs/install", { source });
    await call("POST", "/api/packs/cooling/answers", { answers: { key: "very-secret-value" } });
    const updated = await call("POST", "/api/packs/cooling/update", {});
    expect(JSON.stringify(updated!.body)).not.toContain("very-secret-value");
    expect(JSON.stringify(updated!.body)).toContain("key is [hidden]");
  });

  it("installs the workstreams chosen from one repo on top of the core pack, and removes one without touching the rest", async () => {
    const { call, machine, dataDir, brainConfig } = setup();
    const source = temp();
    const bin = (path: string, body: string) => { put(source, path, body); spawnSync("chmod", ["+x", join(source, path)]); };
    put(source, "packs/core/pack.json", JSON.stringify({
      format: PACK_FORMAT, id: "core", name: "Core", version: "2", team: "Box/team/office.json", topics: "Box/team/topics", topicsOnly: ["office-bot"],
      questions: [{ id: "preview-url", question: "Preview address?", env: "PREVIEW_URL", default: "http://localhost:2020" }],
      env: { PREVIEW_ROOT: "{data}/preview" },
      programs: [{ name: "curl", commands: ["sh"], install: { apt: "curl" } }],
      routines: [{ id: "jobs-board", name: "Jobs board", run: ["jobs-board"], everyMinutes: 5, bot: "Office Bot" }],
      commands: [{ name: "jobs-board", path: "packs/core/bin/jobs-board", description: "Rebuild the jobs board", tool: false }],
      services: [{ id: "preview", name: "Preview site", run: ["node", "{home}/services/preview.mjs"] }],
    }));
    bin("packs/core/bin/jobs-board", "#!/bin/sh\necho board\n");
    put(source, "packs/core/services/preview.mjs", "setInterval(() => {}, 1000);\n");
    put(source, "Box/team/office.json", JSON.stringify(teamDocument("office", "Office Bot")));
    put(source, "Box/team/topics/office-bot/inbox.md", "# Inbox\n");
    put(source, "Box/team/topics/news/write.md", "# Write the news\n");
    put(source, "packs/news/pack.json", JSON.stringify({
      format: PACK_FORMAT, id: "news", name: "News", version: "1", requires: ["core"], topics: "Box/team/topics", topicsOnly: ["news"],
      questions: [{ id: "api-key", question: "News API key?", env: "NEWS_KEY", secret: true }],
      programs: [{ name: "Nonesuch", commands: ["nonesuch-xyz"], install: { apt: "nonesuch", brew: "nonesuch" } }],
      commands: [{ name: "news", path: "packs/news/bin/news", description: "Build a news story" }],
      routines: [{ id: "digest", name: "News digest", run: ["news", "digest"], everyMinutes: 60, bot: "Office Bot" }],
      services: [{ id: "relay", name: "Feedback relay", run: ["news", "relay"], repeatSeconds: 30 }],
    }));
    bin("packs/news/bin/news", "#!/bin/sh\necho \"news $1 $PREVIEW_URL $PREVIEW_ROOT $NEWS_KEY\"\n");
    put(source, "packs/fsblog/pack.json", JSON.stringify({ format: PACK_FORMAT, id: "fsblog", name: "FridgeSmart Blogs", requires: ["core"], commands: [{ name: "fsblog", path: "packs/fsblog/bin/fsblog", description: "Write a blog post" }] }));
    bin("packs/fsblog/bin/fsblog", "#!/bin/sh\necho fsblog\n");

    expect((await call("POST", "/api/packs/browse", { source }))!.body.packs.map((found: { id: string }) => found.id)).toEqual(["core", "fsblog", "news"]);
    await expect(call("POST", "/api/packs/install", { source, pack: "packs/news" })).resolves.toMatchObject({ status: 400, body: { error: expect.stringContaining("needs the core pack") } });

    const reports = (await call("POST", "/api/packs/install", { source, packs: ["packs/news", "packs/fsblog", "packs/core"] }))!.body.reports;
    expect(reports.map((report: { id: string }) => report.id), "core goes first").toEqual(["core", "news", "fsblog"]);
    const [core, news] = reports;
    expect(core.programs).toEqual([{ name: "curl", ok: true, found: expect.any(String) }]);
    expect(news.programs).toEqual([{ name: "Nonesuch", ok: false, install: "sudo apt-get install -y nonesuch" }]);
    expect(news.needsAnswers).toEqual(["api-key"]);
    expect(news.tools).toContain("news");
    expect(core.services).toEqual([{ id: "preview", name: "Preview site", state: "running" }]);
    expect([...machine.routines.values()].map((routine) => `${routine.key}@${routine.everyMinutes} ${routine.botId}`)).toEqual(["core/jobs-board@5 id-office", "news/digest@60 id-office"]);
    expect(machine.services.size).toBe(2);
    expect(existsSync(join(dataDir, "packs/news/Box/team/topics/office-bot")), "a pack keeps only the folders it uses").toBe(false);
    expect(existsSync(join(dataDir, "memory/office-bot/inbox.md"))).toBe(true);

    await call("POST", "/api/packs/news/answers", { answers: { "api-key": "secret-news-key" } });
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ brain: brainConfig() }));
    const run = spawnSync(join(dataDir, "packs/.bin/news"), ["build"], { encoding: "utf8" });
    expect(run.stdout.trim()).toBe(`news build http://localhost:2020 ${join(dataDir, "pack-data/core/preview")} secret-news-key`);
    expect(brainConfig()?.packSecrets).toEqual({ news: { "api-key": "secret-news-key" } });
    expect(filesHolding(dataDir, "secret-news-key").map((file) => file.slice(dataDir.length))).toEqual(["/config.json"]);
    expect((await call("GET", "/api/packs"))!.body.packs.find((listed: { id: string }) => listed.id === "news").questions).toEqual([{ id: "api-key", question: "News API key?", secret: true, saved: true, answer: "" }]);

    const label = [...machine.services.keys()].find((key) => key.endsWith("-news-relay"))!;
    expect((await call("POST", "/api/packs/news/services/relay/stop"))!.body).toEqual({ id: "relay", state: "stopped" });
    expect(machine.services.get(label)!.state).toBe("stopped");
    machine.restarts.length = 0;
    await call("POST", "/api/packs/news/answers", { answers: { "api-key": "another-news-key" } });
    expect(machine.restarts, "a service the owner stopped stays stopped").toEqual([]);
    machine.started.length = 0;
    expect((await call("POST", "/api/packs/news/update", {}))!.status).toBe(200);
    expect(machine.services.get(label)!.state, "an update keeps a stopped service stopped").toBe("stopped");
    expect(machine.started, "an update never starts a stopped service, even briefly").not.toContain(label);
    await call("POST", "/api/packs/news/services/relay/start");
    machine.services.get(label)!.state = "stopped";
    await call("POST", "/api/packs/news/answers", { answers: { "api-key": "secret-news-key" } });
    expect(machine.restarts, "a service that exited on its own starts with the new answers").toEqual([label]);

    await expect(call("DELETE", "/api/packs/core")).resolves.toMatchObject({ status: 400, body: { error: expect.stringContaining("Remove fsblog, news first") } });
    expect((await call("DELETE", "/api/packs/news"))!.status).toBe(200);
    expect([...machine.routines.values()].map((routine) => routine.key)).toEqual(["core/jobs-board"]);
    expect([...machine.services.keys()].some((key) => key.includes("-news-"))).toBe(false);
    expect(existsSync(join(dataDir, "packs/.bin/news"))).toBe(false);
    expect(existsSync(join(dataDir, "packs/.bin/fsblog"))).toBe(true);
    expect(existsSync(join(dataDir, "packs/.bin/jobs-board"))).toBe(true);
    expect(brainConfig()?.packSecrets).toBeUndefined();
    expect((await call("GET", "/api/packs"))!.body.packs.map((listed: { id: string }) => listed.id).sort()).toEqual(["core", "fsblog"]);
  });
});

