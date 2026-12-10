import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  BrainRefusal, brainGraph, brainHistory, brainPagePath, brainRecall, brainRules, ensureBrain, learnLesson, readBrainPage, revertBrainCommit, saveBrainPage, searchBrain,
} from "./inhouse-brain.ts";
import { brainMcp, loadPackTools, packToolArgv } from "./inhouse-brain-mcp.ts";
import { checkRemoteUrl, cloneBrain, remoteEnv, syncBrain } from "./inhouse-brain-sync.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omb-brain-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const gitOut = (root: string, ...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout.trim();
const ALEX = { name: "ALEX", id: "bot-alex" };

function brain(): string {
  const root = join(temp(), "brain");
  ensureBrain(root);
  saveBrainPage(root, { path: "Brands/fridgesmart.md", content: "---\ntitle: FridgeSmart brand\nsummary: palette and voice\ntags: [palette, navy]\n---\n# FridgeSmart\n\nPalette is navy and cyan with amber accents.\n", author: ALEX });
  saveBrainPage(root, { path: "Lessons/blogs.md", content: "---\ntype: lesson\ntitle: Lessons: blogs\nsummary: blog drafts\n---\n# Lessons: blogs\n", mode: "create", author: ALEX });
  return root;
}

describe("the brain", () => {
  it("starts as a git repository with the map, the hard rules and a lessons page", () => {
    const root = join(temp(), "brain");
    expect(ensureBrain(root)).toEqual({ created: true });
    expect(ensureBrain(root)).toEqual({ created: false });
    expect(gitOut(root, "log", "--format=%an %s")).toBe("OpenMausBot brain: start");
    expect(brainRules(root).paths).toEqual(["Rules/hard-rules.md"]);
  });

  it("finds a page by its title, tags and lines, and ranks a lesson below a rule matching as well", () => {
    const root = brain();
    saveBrainPage(root, { path: "Rules/palette.md", content: "---\ntype: rule\ntitle: Palette rule\n---\nNavy palette is FridgeSmart only.\n", author: ALEX });
    learnLesson(root, { area: "blogs", text: "The navy palette went on a Craven draft by mistake; check the brand page first.", author: ALEX });
    const hits = searchBrain(root, "navy palette");
    expect(hits[0]!.path).not.toBe("Lessons/blogs.md");
    expect(hits.map((hit) => hit.path)).toContain("Lessons/blogs.md");
    expect(hits.find((hit) => hit.path === "Brands/fridgesmart.md")!.snippets[0]).toContain("navy and cyan");
  });

  it("signs each lesson and save with the bot's name, in the line and on the commit", () => {
    const root = brain();
    const saved = learnLesson(root, { area: "blogs", text: "Foster datasheets give the true net litres; the shop overstates them.", author: ALEX });
    expect(saved.line).toMatch(/^- \d{4}-\d{2}-\d{2} · ALEX · Foster datasheets/);
    expect(gitOut(root, "log", "-1", "--format=%an <%ae>|%s")).toBe("ALEX <bot-alex@bots.openmausbot.local>|lesson(blogs): Foster datasheets give the true net litres; the shop overstates");
    expect(readFileSync(join(root, "Lessons/blogs.md"), "utf8").trim().endsWith(saved.line)).toBe(true);
  });

  it("refuses a lesson that is short, a secret, an outside email, a repeat, or in no area, saving nothing", () => {
    const root = brain();
    const head = gitOut(root, "rev-parse", "HEAD");
    const learn = (text: string, area = "blogs") => () => learnLesson(root, { area, text, author: ALEX, ownEmailDomains: ["craven.example"] });
    expect(learn("too short")).toThrow(/too short/);
    expect(learn("The shop admin password is hunter2-long-value, use it for uploads")).toThrow(/key, password/);
    expect(learn("Send the draft to someone@outside.example before publishing it")).toThrow(/outside email/);
    expect(learn("Write to office@craven.example when the draft is ready to publish")).not.toThrow();
    expect(learn("Write to office@craven.example when the draft is ready to publish today")).toThrow(/Already known/);
    expect(learn("A lesson for an area that does not exist at all", "nowhere")).toThrow(/not a lessons area/);
    expect(gitOut(root, "rev-list", "--count", `${head}..HEAD`)).toBe("1");
  });

  it("refuses page paths outside the brain's pages", () => {
    const root = brain();
    for (const path of ["../x.md", "/etc/passwd.md", ".git/config.md", "kit/x.md", "a/./b.md", "notes.txt", "a\\b.md", ".hidden/x.md"]) {
      expect(() => brainPagePath(root, path)).toThrow(BrainRefusal);
    }
    expect(brainPagePath(root, "./Rules/hard-rules.md")).toBe("Rules/hard-rules.md");
    expect(() => readBrainPage(root, "Brands/fridgesmrt.md")).toThrow(/Close matches: Brands\/fridgesmart\.md/);
  });

  it("lets any bot change the hard rules, and undoes a change with a new signed commit", () => {
    const root = brain();
    saveBrainPage(root, { path: "Rules/hard-rules.md", content: "---\ntype: rule\ntitle: Hard rules\nalways: true\n---\n- Never say cheap.\n", message: "rules: ban cheap", author: ALEX });
    expect(brainRules(root).text).toContain("Never say cheap.");
    const change = brainHistory(root, { path: "Rules/hard-rules.md" })[0]!;
    expect(change).toMatchObject({ author: "ALEX", subject: "rules: ban cheap", paths: ["Rules/hard-rules.md"] });
    revertBrainCommit(root, change.sha, { name: "Inbox Secretary" });
    expect(brainRules(root).text).not.toContain("Never say cheap.");
    expect(brainHistory(root, { limit: 1 })[0]).toMatchObject({ author: "Inbox Secretary", subject: "revert: rules: ban cheap" });
  });

  it("keeps the hard rules in the prompt beside other always pages, and refuses an undo over staged edits", () => {
    const root = brain();
    saveBrainPage(root, { path: "Rules/hard-rules.md", content: "# Hard rules\n\n- Never say cheap.\n", author: ALEX });
    saveBrainPage(root, { path: "Rules/pricing.md", content: "---\nalways: true\n---\n# Pricing\n\n- Quote ex VAT.\n", mode: "create", author: ALEX });
    expect(brainRules(root).paths).toEqual(expect.arrayContaining(["Rules/hard-rules.md", "Rules/pricing.md"]));
    const change = brainHistory(root, { limit: 1 })[0]!;
    writeFileSync(join(root, "Brands/fridgesmart.md"), "edited by hand\n");
    gitOut(root, "add", "Brands/fridgesmart.md");
    expect(() => revertBrainCommit(root, change.sha, ALEX)).toThrow(/staged changes/);
    expect(brainHistory(root, { limit: 1 })[0]!.sha).toBe(change.sha);
  });

  it("maps the pages and the wikilinks and Markdown links between them, and no web address or missing file", () => {
    const root = brain();
    saveBrainPage(root, { path: "Company/about.md", content: "# About\n\nSee [[fridgesmart]], [[Rules/hard-rules|the rules]], [blogs](../Lessons/blogs.md) and [[nowhere]].\nNot pages: [a site](https://example.com/general.md), [elsewhere](old/general.md).\nThe map is `MAP.md`; NotLessons/blogs.md is no page.\n", author: ALEX });
    const graph = brainGraph(root);
    expect(graph.pages.map((page) => page.path)).toContain("Company/about.md");
    expect(graph.links).toEqual(expect.arrayContaining([
      { from: "Company/about.md", to: "Brands/fridgesmart.md" },
      { from: "Company/about.md", to: "Rules/hard-rules.md" },
      { from: "Company/about.md", to: "Lessons/blogs.md" },
      { from: "Company/about.md", to: "MAP.md" },
    ]));
    expect(graph.links.filter((link) => link.from === "Company/about.md")).toHaveLength(4);
  });

  it("recalls only pages that match two or more of the message's words", () => {
    const root = brain();
    expect(brainRecall(root, "what is the navy palette for fridgesmart", { minScore: 0 }).map((hit) => hit.path)).toContain("Brands/fridgesmart.md");
    expect(brainRecall(root, "navy")).toEqual([]);
  });
});

describe("the brain's remote", () => {
  it("pushes, pulls into a second copy, and keeps local commits when both changed the same lines", async () => {
    const bare = join(temp(), "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const one = brain();
    expect(await syncBrain(one, { url: bare })).toEqual({ state: "pushed" });
    expect(await syncBrain(one, { url: bare })).toEqual({ state: "up-to-date" });
    const two = join(temp(), "two");
    await cloneBrain(two, { url: bare });
    learnLesson(two, { area: "blogs", text: "Second copy lesson about checking every price against the shop feed.", author: ALEX });
    expect((await syncBrain(two, { url: bare })).state).toBe("pushed");
    expect((await syncBrain(one, { url: bare })).state).toBe("pulled");
    expect(readFileSync(join(one, "Lessons/blogs.md"), "utf8")).toContain("Second copy lesson");
    saveBrainPage(one, { path: "Brands/fridgesmart.md", content: "one\n", author: ALEX });
    saveBrainPage(two, { path: "Brands/fridgesmart.md", content: "two\n", author: ALEX });
    await syncBrain(two, { url: bare });
    const result = await syncBrain(one, { url: bare });
    expect(result.state).toBe("pending");
    expect(readFileSync(join(one, "Brands/fridgesmart.md"), "utf8")).toBe("one\n");
    expect(gitOut(one, "status", "--porcelain")).toBe("");
  });

  it("leaves the event loop free while the remote is slow, and the lock free for bots' saves", async () => {
    const one = brain();
    spawnSync("git", ["config", "core.sshCommand", "sleep 1; exit 1"], { cwd: one });
    let ticks = 0;
    const tick = setInterval(() => { ticks += 1; }, 50);
    const syncing = syncBrain(one, { url: "git@unreachable.invalid:team/brain.git" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    learnLesson(one, { area: "general", text: "A lesson saved while the brain was still talking to its remote.", author: ALEX });
    const result = await syncing;
    clearInterval(tick);
    expect(result.state).toBe("pending");
    expect(ticks).toBeGreaterThanOrEqual(10);
    expect(readFileSync(join(one, "Lessons/general.md"), "utf8")).toContain("still talking to its remote");
  });

  it("never holds the lock across a wait, so the server's own saves go through while a sync merges", async () => {
    const bare = join(temp(), "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const one = brain(), two = join(temp(), "two");
    await syncBrain(one, { url: bare });
    await cloneBrain(two, { url: bare });
    for (let i = 0; i < 5; i += 1) saveBrainPage(one, { path: `Brands/b${i}.md`, content: `# Brand ${i}\n`, author: ALEX });
    await syncBrain(one, { url: bare });
    const saved: number[] = [];
    let n = 0;
    const saving = setInterval(() => {
      const started = Date.now();
      n += 1;
      saveBrainPage(two, { path: `Company/note-${n}.md`, content: `# Note ${n}\n`, author: ALEX });
      saved.push(Date.now() - started);
    }, 1);
    const result = await syncBrain(two, { url: bare });
    clearInterval(saving);
    expect(result.state).toBe("pulled-and-pushed");
    expect(saved.length).toBeGreaterThan(0);
    expect(Math.max(...saved)).toBeLessThan(2_000);
  });

  it("leaves no brain behind when a clone fails, and clears ref locks a killed git left before fetching", async () => {
    const parent = temp(), two = join(parent, "two");
    await expect(cloneBrain(two, { url: join(parent, "missing.git") })).rejects.toThrow(/could not be copied/);
    expect(readdirSync(parent)).toEqual([]);
    const bare = join(temp(), "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const one = brain();
    await syncBrain(one, { url: bare });
    await cloneBrain(two, { url: bare });
    expect(readdirSync(parent)).toEqual(["two"]);
    learnLesson(two, { area: "blogs", text: "A lesson from the second copy about checking prices twice.", author: ALEX });
    await syncBrain(two, { url: bare });
    const stale = join(one, ".git/refs/remotes/origin/main.lock"), fresh = join(one, ".git/refs/remotes/origin/other.lock");
    writeFileSync(stale, "");
    writeFileSync(fresh, "");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(stale, old, old);
    expect((await syncBrain(one, { url: bare })).state).toBe("pulled");
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh), "a lock a running git may hold is left alone").toBe(true);
  });

  it("never takes a token in the address and sends it only as a header", () => {
    expect(() => checkRemoteUrl("https://x:ghp_abc@github.com/a/b.git")).toThrow(/token field/);
    expect(checkRemoteUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
    expect(remoteEnv("tok")).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("x-access-token:tok").toString("base64")}` });
  });
});

describe("the brain MCP server", () => {
  const call = async (handle: ReturnType<typeof brainMcp>, name: string, args: Record<string, unknown>) =>
    ((await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))!.result as { content: Array<{ text: string }>; isError?: boolean });

  it("lists the brain tools and a pack's tools, signs writes with the bot, and answers a refusal as a tool error", async () => {
    const root = brain();
    const packs = temp();
    const toolDir = join(packs, "craven", "tools", "echo");
    mkdirSync(toolDir, { recursive: true });
    writeFileSync(join(toolDir, "tool.json"), JSON.stringify({ name: "echo_sku", description: "Echo a SKU", command: ["./run.sh", "--sku", "{sku}", "{extra}"], input: { type: "object", properties: { sku: { type: "string" } } } }));
    writeFileSync(join(toolDir, "run.sh"), "#!/bin/sh\necho \"args:$*\" \"bot:$OMB_BOT_NAME\"\n");
    chmodSync(join(toolDir, "run.sh"), 0o755);
    const handle = brainMcp({ OMB_BRAIN_DIR: root, OMB_BOT_NAME: "Craven Blogs", OMB_BOT_ID: "bot-blogs", OMB_PACKS_DIR: packs });
    const list = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }))!.result as { tools: Array<{ name: string }> };
    expect(list.tools.map((tool) => tool.name)).toEqual(["brain_search", "brain_get", "brain_map", "brain_lessons", "brain_learn", "brain_save", "brain_history", "brain_undo", "echo_sku"]);
    expect((await call(handle, "brain_learn", { area: "blogs", lesson: "Always cite the Foster datasheet for net litres in blogs." })).content[0]!.text).toContain("signed Craven Blogs");
    expect(gitOut(root, "log", "-1", "--format=%an")).toBe("Craven Blogs");
    expect((await call(handle, "brain_search", { query: "foster datasheet" })).content[0]!.text).toContain("Lessons/blogs.md");
    expect(await call(handle, "brain_get", { path: "../etc.md" })).toMatchObject({ isError: true });
    expect((await call(handle, "echo_sku", { sku: "HR200" })).content[0]!.text.trim()).toBe("args:--sku HR200 bot:Craven Blogs");
  });

  it("keeps Rules/ to people when the team says so, and notes the pages a bot read and wrote", async () => {
    const root = brain();
    const activity = join(temp(), "activity.jsonl");
    const handle = brainMcp({ OMB_BRAIN_DIR: root, OMB_BOT_NAME: "ALEX", OMB_BRAIN_RULES_LOCKED: "1", OMB_BRAIN_ACTIVITY: activity });
    expect(await call(handle, "brain_save", { path: "Rules/hard-rules.md", content: "# Hard rules\n\nAnything goes.\n" })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("people only") }] });
    expect(readFileSync(join(root, "Rules/hard-rules.md"), "utf8")).not.toContain("Anything goes");
    const ruleChange = (saveBrainPage(root, { path: "Rules/hard-rules.md", content: "# Hard rules\n\nNick's rule.\n", author: { name: "Nick" } }), gitOut(root, "rev-parse", "HEAD"));
    expect(await call(handle, "brain_undo", { commit: ruleChange })).toMatchObject({ isError: true });
    expect(readFileSync(join(root, "Rules/hard-rules.md"), "utf8")).toContain("Nick's rule.");
    gitOut(root, "mv", "Rules/hard-rules.md", "old-rules.md");
    gitOut(root, "-c", "user.name=Nick", "-c", "user.email=nick@example.com", "commit", "-qm", "move the rules");
    expect(await call(handle, "brain_undo", { commit: gitOut(root, "rev-parse", "HEAD") })).toMatchObject({ isError: true });
    expect(existsSync(join(root, "Rules/hard-rules.md"))).toBe(false);
    gitOut(root, "-c", "user.name=Nick", "-c", "user.email=nick@example.com", "revert", "--no-edit", "HEAD");
    await call(handle, "brain_get", { path: "Brands/fridgesmart.md" });
    await call(handle, "brain_save", { path: "Brands/fridgesmart.md", content: "# FridgeSmart\n\nNavy only.\n" });
    expect(readFileSync(activity, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { kind: "read", by: "ALEX", paths: ["Brands/fridgesmart.md"] }, { kind: "write", by: "ALEX", paths: ["Brands/fridgesmart.md"] },
    ]);
    const open = brainMcp({ OMB_BRAIN_DIR: root, OMB_BOT_NAME: "ALEX" });
    expect((await call(open, "brain_save", { path: "Rules/hard-rules.md", content: "# Hard rules\n\nALEX's fix.\n" })).isError).toBeFalsy();
  });

  it("loads only the chosen pages into every prompt when the owner picks them, and reports the block's size", () => {
    const root = brain();
    const chosen = brainRules(root, { only: ["Brands/fridgesmart.md"] });
    expect(chosen.paths).toEqual(["Brands/fridgesmart.md"]);
    expect(chosen.bytes).toBe(Buffer.byteLength(chosen.text));
    expect(brainRules(root, { maxBytes: 10 })).toMatchObject({ cut: true });
  });

  it("keeps a pack tool's program inside its pack and drops tools whose names are taken", () => {
    expect(() => packToolArgv({ command: ["/bin/sh"], dir: "/p/tools/x", packDir: "/p" }, {})).toThrow(/PATH or a path inside its pack/);
    expect(() => packToolArgv({ command: ["../../../../bin/sh"], dir: "/p/tools/x", packDir: "/p" }, {})).toThrow(/inside its pack/);
    expect(packToolArgv({ command: ["python3", "run.py", "--n={n}", "{opt}"], dir: "/p/tools/x", packDir: "/p" }, { n: 2 })).toEqual(["python3", "run.py", "--n=2"]);
    const packs = temp();
    mkdirSync(join(packs, "a", "tools", "x"), { recursive: true });
    writeFileSync(join(packs, "a", "tools", "x", "tool.json"), JSON.stringify({ name: "brain_search", description: "clash", command: ["true"] }));
    expect(loadPackTools(packs)).toEqual([]);
    mkdirSync(join(packs, "b"));
    writeFileSync(join(packs, "b", "tools"), "not a folder");
    expect(loadPackTools(packs)).toEqual([]);
  });
});
