// In-house: a pack is what one customer or niche brings to a fresh install, in a folder or git repository with a
// pack.json: the team (an OpenMaus package), the brain's starting pages, shared skills, tools, browser profiles, the
// rules every bot gets, and questions for the person setting it up. Installing again updates it, keeping every page
// and skill the customer changed since.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { readShareFolder, type ShareFolder } from "../shared/share-folder.ts";

import { writeFileAtomic } from "./atomic.ts";
import { BrainRefusal, brainPagePath, commitPaths, isBrainScaffold, saveBrainPage, withBrainLock, type BrainAuthor } from "./inhouse-brain.ts";
import { loadPackTools } from "./inhouse-brain-mcp.ts";
import type { PackToken } from "./inhouse-brain-config.ts";
import { checkBranch, cloneBrain, isAccessRefusal, remoteRefusal } from "./inhouse-brain-sync.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteHandler } from "./routes/pass.ts";
import { readFolderFromDisk } from "./share.ts";
import { installLibrarySkill, readSkillLibraryIndex, setLibrarySkillEveryBot, updateLibrarySkill } from "./skill-library.ts";
import { prepareSkillFolder, type SkillFolderFile } from "./skill-folder.ts";

export const PACK_FORMAT = "openmausbot.pack";
const PACK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FILE_MAX_BYTES = 1024 * 1024;
const SEED_MAX_FILES = 5_000;
const SKIPPED_DIRS = new Set([".git", "node_modules", ".obsidian", ".trash"]);
const SHARED_TOPICS = "_shared";
const TOPIC_FILE = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,199}\.md$/u;
const BOT_FOLDER = /^[a-z0-9][a-z0-9-]{0,79}$/;
const holdersSchema = z.record(z.string(), z.array(z.string()));

/** The folder a bot's topics sit in inside a pack: its name in lower case, words joined by dashes. */
export const botFolderName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const relativePath = z.string().trim().min(1).max(200).refine((value) => !isAbsolute(value) && !value.split(/[\\/]/).includes(".."), "must be a path inside the pack");

/** The public contract of pack.json. */
export const packManifestSchema = z.object({
  format: z.literal(PACK_FORMAT),
  id: z.string().regex(PACK_ID),
  name: z.string().trim().min(1).max(80),
  version: z.string().trim().max(40).optional(),
  description: z.string().trim().max(2000).optional(),
  /** The team: OpenMaus package files (`.json`) or template folders (a `team.md` or `bot.md` with its skills), each added once. */
  team: z.union([relativePath, z.array(relativePath).min(1).max(30)]).optional(),
  /** Folder whose files are the brain's starting pages; the pack's team, skills and tools folders are never pages. */
  brain: relativePath.optional(),
  /** Paths inside the pack, at or under which files are not brain pages. */
  brainSkip: z.array(relativePath).max(50).optional(),
  /** Folder of tool folders, each with a tool.json; "tools" when absent. */
  tools: relativePath.optional(),
  /** Folder of the bots' memory topics: one folder per bot named by `botFolderName`, and `_shared` holding topics several
   * bots keep, with a holders.json mapping each file to the bot folders that get it. */
  topics: relativePath.optional(),
  /** Folder of skill folders, each with a SKILL.md, shared with every bot. */
  skills: relativePath.optional(),
  /** My Chrome profiles; `cdpUrl` attaches to a Chrome already running on the server, `bots` names who uses it. */
  browserProfiles: z.array(z.object({
    id: z.string().regex(/^[a-z0-9_-]{1,40}$/),
    name: z.string().trim().min(1).max(40),
    cdpUrl: z.string().trim().max(2048).optional(),
    bots: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  }).strict()).max(10).optional(),
  /** Rules every bot gets, set only on an install whose own rules are empty. */
  everyBotRules: z.string().max(8000).optional(),
  /** The company's own email domains, which lessons may name. */
  emailDomains: z.array(z.string().trim().min(1).max(253)).max(20).optional(),
  questions: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,40}$/), question: z.string().trim().min(1).max(400), hint: z.string().trim().max(400).optional() }).strict()).max(30).optional(),
}).strict();

export type PackManifest = z.output<typeof packManifestSchema>;

/** The bots a pack's team import created, with their ids. */
/** `folder`: the `botFolderName` of the bot's name in the pack, which names its topics folder even when the import renamed it. */
export interface ImportedTeam { section: string; bots: number; botIds?: Array<{ id: string; name: string; folder?: string }> }

interface PackState {
  id: string;
  source: string;
  branch?: string;
  version?: string;
  installedAt: string;
  brainFiles: Record<string, string>;
  skills: Record<string, string>;
  teams?: Record<string, ImportedTeam>;
  topics?: Record<string, string>;
  answers?: Record<string, string>;
}

export interface PackReport {
  id: string;
  name: string;
  version?: string;
  brain: { added: string[]; updated: string[]; kept: string[] };
  skills: { added: string[]; updated: string[]; kept: string[]; failed: Array<{ name: string; error: string }> };
  teams: Array<{ path: string; added: boolean } & ImportedTeam>;
  topics: { added: string[]; updated: string[]; kept: string[]; noBot: string[] };
  browserProfiles: { added: string[]; assigned: string[]; failed: string[] };
  everyBotRules: "set" | "kept" | "none";
  tools: string[];
  questions: number;
}

export interface PackDeps {
  dataDir: string;
  /** The brain's folder, turning the brain on when it is off. */
  brain(): Promise<string>;
  addBrainEmailDomains(domains: readonly string[]): void;
  importTeam(folder: ShareFolder): Promise<ImportedTeam>;
  /** The memory folder of bot `botId`, or without one of the bot whose `botFolderName` is `folder`, and what to call once its topics are written; null when there is no such bot. */
  botMemory(folder: string, botId?: string): { dir: string; written(): void } | null;
  addBrowserProfiles(profiles: ReadonlyArray<{ id: string; name: string; cdpUrl?: string }>): string[];
  assignBrowserProfile(botName: string, profileId: string): string | null;
  everyBotRules(): string;
  setEveryBotRules(text: string): void;
  enableSkillsLibrary(): void;
  skillsRoot: string;
  mayManage(auth: RequestAuth): boolean;
  personName(auth: RequestAuth): string;
  /** Pack tokens live with the brain's own token in config.json; `brain` is the brain's remote and token, for reuse. */
  tokens: {
    get(id: string): PackToken | undefined;
    set(id: string, entry: PackToken | null): void;
    brain(): { remote: string | null; token: string | null };
  };
}

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const isLocalSource = (source: string) => isAbsolute(source) && !source.startsWith("//");
const hostOf = (source: string): string | null => { try { return /^https:\/\//i.test(source) ? new URL(source).host.toLowerCase() : null; } catch { return null; } };
const refusedBy = (source: string) => hostOf(source) ?? "The repo";
/** Only an https:// remote carries the token (as an HTTP header); SSH and folder sources use the machine's own access. */
const takesToken = (source: string) => hostOf(source) !== null;

/** Regular files under `dir`, by path relative to it; links and oversized files are left out. */
function filesUnder(dir: string, limit = SEED_MAX_FILES): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= limit) return;
      const full = join(at, entry.name);
      if (entry.isDirectory()) { if (!SKIPPED_DIRS.has(entry.name)) walk(full); continue; }
      if (!entry.isFile() || lstatSync(full).size > FILE_MAX_BYTES) continue;
      out.push(relative(dir, full).split(sep).join("/"));
    }
  };
  if (existsSync(dir) && lstatSync(dir).isDirectory()) walk(dir);
  return out;
}

function insidePack(packDir: string, path: string): string {
  const full = resolve(packDir, path);
  if (full !== packDir && !full.startsWith(packDir + sep)) throw new BrainRefusal(`${path} is outside the pack.`);
  return full;
}

const packPath = (value: string) => value.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
const atOrUnder = (path: string, prefix: string) => prefix === "." || prefix === "" || path === prefix || path.startsWith(`${prefix}/`);

function teamPaths(manifest: PackManifest): string[] {
  return manifest.team === undefined ? [] : typeof manifest.team === "string" ? [manifest.team] : manifest.team;
}

function brainSkipPaths(manifest: PackManifest): string[] {
  return [...(manifest.brainSkip ?? []), ...teamPaths(manifest), manifest.skills, manifest.tools ?? "tools", "pack.json"]
    .filter((path): path is string => Boolean(path)).map(packPath);
}

function isSmallFile(path: string): boolean {
  try { const stat = lstatSync(path); return stat.isFile() && stat.size <= FILE_MAX_BYTES; } catch { return false; }
}

function readTeam(packDir: string, path: string): ShareFolder {
  const full = insidePack(packDir, path);
  if (lstatSync(full).isDirectory()) return readShareFolder(readFolderFromDisk(full), basename(full));
  const name = basename(full);
  return readShareFolder({ [name.endsWith(".json") ? "team.openmaus.json" : name]: readFileSync(full, "utf8") });
}

export function readPackManifest(dir: string): PackManifest {
  const file = join(dir, "pack.json");
  if (!existsSync(file)) throw new BrainRefusal("There is no pack.json at the top of that pack.");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { throw new BrainRefusal("pack.json is not valid JSON."); }
  const parsed = packManifestSchema.safeParse(raw);
  if (!parsed.success) throw new BrainRefusal(`pack.json is not valid: ${parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "pack"}: ${issue.message}`).join("; ")}`);
  return parsed.data;
}

export function createPacks(deps: PackDeps) {
  const packsDir = join(deps.dataDir, "packs");
  const stateDir = join(deps.dataDir, "pack-state");
  const statePath = (id: string) => join(stateDir, `${id}.json`);
  const readState = (id: string): PackState | null => {
    try { return JSON.parse(readFileSync(statePath(id), "utf8")) as PackState; } catch { return null; }
  };
  const writeState = (state: PackState) => { mkdirSync(stateDir, { recursive: true }); writeFileAtomic(statePath(state.id), JSON.stringify(state, null, 2), { mode: 0o600 }); };

  const stage = async (source: string, branch: string | undefined, token: string | undefined, saved: boolean): Promise<string> => {
    mkdirSync(packsDir, { recursive: true });
    const staged = join(packsDir, `.incoming-${randomBytes(6).toString("hex")}`);
    if (isLocalSource(source)) {
      if (!existsSync(source) || !lstatSync(source).isDirectory()) throw new BrainRefusal(`${source} is not a folder.`);
      cpSync(source, staged, { recursive: true, verbatimSymlinks: true, filter: (from) => !SKIPPED_DIRS.has(from.split(sep).pop() ?? "") });
    } else {
      try {
        await cloneBrain(staged, { url: source, branch: branch ?? "main", token });
      } catch (error) {
        rmSync(staged, { recursive: true, force: true });
        if (!(error instanceof BrainRefusal) || !isAccessRefusal(error.message)) throw error;
        throw new BrainRefusal(!token ? `${source} needs a token. Add a read-only token for this repo.`
          : saved ? `${refusedBy(source)} refused the pack's saved token: it has expired or lost access to ${source}. Replace it in Brain settings, under Packs.`
          : `${refusedBy(source)} refused that token: it has expired or has no access to ${source}.`);
      }
    }
    return staged;
  };

  const seedBrain = async (manifest: PackManifest, packDir: string, state: PackState, report: PackReport) => {
    if (!manifest.brain) return;
    const seedDir = insidePack(packDir, manifest.brain);
    const skip = brainSkipPaths(manifest);
    const brainDir = packPath(manifest.brain);
    const files = filesUnder(seedDir).filter((path) => !skip.some((prefix) => atOrUnder(brainDir === "." ? path : `${brainDir}/${path}`, prefix)));
    if (!files.length) return;
    const root = await deps.brain();
    const author: BrainAuthor = { name: `${manifest.name} pack`, id: `pack-${manifest.id}` };
    withBrainLock(root, () => {
      const changed: string[] = [];
      for (const path of files) {
        let target: string;
        try { target = join(root, brainPagePath(root, path)); } catch { continue; }
        const incoming = readFileSync(join(seedDir, path));
        const incomingSha = sha(incoming);
        const recorded = state.brainFiles[path];
        if (existsSync(target)) {
          const current = readFileSync(target);
          const currentSha = sha(current);
          if (currentSha === incomingSha) { state.brainFiles[path] = incomingSha; continue; }
          if (recorded !== currentSha && !(recorded === undefined && isBrainScaffold(path, current.toString("utf8")))) { report.brain.kept.push(path); continue; }
          report.brain.updated.push(path);
        } else {
          if (recorded) { report.brain.kept.push(path); continue; }
          report.brain.added.push(path);
        }
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, incoming);
        state.brainFiles[path] = incomingSha;
        changed.push(path);
      }
      if (changed.length) commitPaths(root, changed, author, `pack(${manifest.id}): ${manifest.version ? `version ${manifest.version}` : "install"}`);
    });
  };

  const installTopics = (manifest: PackManifest, packDir: string, state: PackState, report: PackReport) => {
    if (!manifest.topics) return;
    const topicsDir = insidePack(packDir, manifest.topics);
    if (!existsSync(topicsDir)) return;
    const byBot = new Map<string, Array<{ name: string; from: string }>>();
    const realPack = realpathSync(packDir);
    const give = (bot: string, name: string, from: string) => {
      if (!BOT_FOLDER.test(bot) || !TOPIC_FILE.test(name) || !isSmallFile(from) || !realpathSync(from).startsWith(realPack + sep)) return;
      byBot.set(bot, [...(byBot.get(bot) ?? []), { name, from }]);
    };
    for (const folder of readdirSync(topicsDir, { withFileTypes: true })) {
      if (!folder.isDirectory() || folder.name === SHARED_TOPICS) continue;
      for (const file of readdirSync(join(topicsDir, folder.name))) give(folder.name, file, join(topicsDir, folder.name, file));
    }
    const sharedDir = join(topicsDir, SHARED_TOPICS);
    if (existsSync(join(sharedDir, "holders.json"))) {
      let raw: unknown = null;
      try { raw = JSON.parse(readFileSync(join(sharedDir, "holders.json"), "utf8")); } catch { /* refused below */ }
      const holders = holdersSchema.safeParse(raw);
      if (!holders.success) throw new BrainRefusal(`${manifest.topics}/${SHARED_TOPICS}/holders.json must map each topic file to a list of bot folders.`);
      for (const [file, bots] of Object.entries(holders.data)) for (const bot of bots) give(bot, file, join(sharedDir, file));
    }
    const recorded = { ...state.topics };
    const imported = Object.values(state.teams ?? {}).flatMap((team) => team.botIds ?? []);
    const importedIds = new Map(imported.flatMap((bot) => (bot.folder ? [[bot.folder, bot.id] as const] : [])));
    const importedNow = new Set(report.teams.filter((team) => team.added).flatMap((team) => (team.botIds ?? []).map((bot) => bot.id)));
    for (const [bot, files] of byBot) {
      const botId = importedIds.get(bot), newBot = botId !== undefined && importedNow.has(botId);
      const memory = deps.botMemory(bot, botId);
      if (!memory) { report.topics.noBot.push(bot); continue; }
      let wrote = false;
      for (const { name, from } of files) {
        const key = `${bot}/${name}`, target = join(memory.dir, name);
        const incoming = readFileSync(from), incomingSha = sha(incoming);
        if (existsSync(target)) {
          const currentSha = sha(readFileSync(target));
          if (currentSha === incomingSha) { recorded[key] = incomingSha; continue; }
          if (recorded[key] !== currentSha) { report.topics.kept.push(key); continue; }
          report.topics.updated.push(key);
        } else {
          if (recorded[key] && !newBot) { report.topics.kept.push(key); continue; }
          report.topics.added.push(key);
        }
        writeFileAtomic(target, incoming, { mode: 0o600 });
        recorded[key] = incomingSha;
        wrote = true;
      }
      if (wrote) memory.written();
    }
    state.topics = recorded;
  };

  const installSkills = (manifest: PackManifest, packDir: string, state: PackState, report: PackReport) => {
    if (!manifest.skills) return;
    const skillsDir = insidePack(packDir, manifest.skills);
    if (!existsSync(skillsDir)) return;
    const folders = readdirSync(skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(skillsDir, entry.name, "SKILL.md")));
    if (!folders.length) return;
    deps.enableSkillsLibrary();
    const index = readSkillLibraryIndex(deps.skillsRoot);
    for (const folder of folders) {
      const dir = join(skillsDir, folder.name);
      const files: SkillFolderFile[] = filesUnder(dir, 200).map((path) => ({ path, content: readFileSync(join(dir, path)) }));
      const prepared = prepareSkillFolder(files);
      if ("error" in prepared) { report.skills.failed.push({ name: folder.name, error: prepared.error }); continue; }
      const name = prepared.parsed.name;
      const existing = index[name];
      const incomingSha = sha(prepared.skillMd);
      if (!existing && state.skills[name]) { report.skills.kept.push(name); continue; }
      if (existing) {
        if (existing.sha256 === incomingSha) { state.skills[name] = incomingSha; continue; }
        if (existing.source !== `pack:${manifest.id}` || state.skills[name] !== existing.sha256) { report.skills.kept.push(name); continue; }
        const updated = updateLibrarySkill({ name, instructions: prepared.skillMd, expectSha256: existing.sha256, source: `pack:${manifest.id}`, root: deps.skillsRoot });
        if ("error" in updated) { report.skills.failed.push({ name, error: updated.error }); continue; }
        if ("stale" in updated) { report.skills.kept.push(name); continue; }
        report.skills.updated.push(name);
      } else {
        const installed = installLibrarySkill({
          name, description: prepared.parsed.description, instructions: prepared.skillMd, source: `pack:${manifest.id}`, reviewState: "approved",
          warnings: prepared.warnings, files: prepared.files, skippedFiles: prepared.skipped.map((skip) => skip.path), root: deps.skillsRoot,
        });
        if ("error" in installed) { report.skills.failed.push({ name, error: installed.error }); continue; }
        setLibrarySkillEveryBot(name, true, deps.skillsRoot);
        report.skills.added.push(name);
      }
      state.skills[name] = incomingSha;
    }
  };

  const tokenFor = (id: string, source: string): string | undefined => {
    const saved = takesToken(source) ? deps.tokens.get(id) : undefined;
    return saved?.repo === source ? saved.token : undefined;
  };

  const savedTokenFor = (source: string): string | undefined => {
    if (!takesToken(source) || !existsSync(stateDir)) return undefined;
    for (const file of readdirSync(stateDir)) {
      const state = file.endsWith(".json") ? readState(file.slice(0, -5)) : null;
      const saved = state?.source === source ? tokenFor(state.id, source) : undefined;
      if (saved) return saved;
    }
    return undefined;
  };

  const install = async (input: { source: string; branch?: string; token?: string; id?: string }): Promise<PackReport> => {
    const source = input.source.trim();
    const branch = input.branch ? checkBranch(input.branch) : undefined;
    const given = input.token?.trim() || undefined;
    const saved = given ? undefined : input.id ? tokenFor(input.id, source) : savedTokenFor(source);
    const staged = await stage(source, branch, given ?? saved, saved !== undefined);
    let manifest: PackManifest;
    try {
      manifest = readPackManifest(staged);
    } catch (error) {
      rmSync(staged, { recursive: true, force: true });
      throw error;
    }
    const packDir = join(packsDir, manifest.id);
    rmSync(packDir, { recursive: true, force: true });
    renameSync(staged, packDir);
    const previous = readState(manifest.id);
    const borrowed = !input.id && saved !== undefined && tokenFor(manifest.id, source) === undefined;
    const keep = given ?? (borrowed ? saved : undefined);
    if (keep && takesToken(source)) deps.tokens.set(manifest.id, { repo: source, token: keep });
    else if (deps.tokens.get(manifest.id) && deps.tokens.get(manifest.id)!.repo !== source) deps.tokens.set(manifest.id, null);
    const state: PackState = {
      brainFiles: {}, skills: {}, ...previous,
      id: manifest.id, source, ...(branch ? { branch } : {}), ...(manifest.version ? { version: manifest.version } : {}), installedAt: new Date().toISOString(),
    };
    const report: PackReport = {
      id: manifest.id, name: manifest.name, ...(manifest.version ? { version: manifest.version } : {}),
      brain: { added: [], updated: [], kept: [] }, skills: { added: [], updated: [], kept: [], failed: [] },
      teams: [], topics: { added: [], updated: [], kept: [], noBot: [] }, browserProfiles: { added: [], assigned: [], failed: [] }, everyBotRules: "none",
      tools: loadPackTools(packsDir).filter((tool) => tool.pack === manifest.id).map((tool) => tool.name), questions: manifest.questions?.length ?? 0,
    };
    try {
      if (manifest.emailDomains?.length) deps.addBrainEmailDomains(manifest.emailDomains);
      await seedBrain(manifest, packDir, state, report);
      installSkills(manifest, packDir, state, report);
      if (report.tools.length) await deps.brain();
      for (const path of teamPaths(manifest)) {
        const added = state.teams?.[path];
        if (added) { report.teams.push({ path, added: false, ...added }); continue; }
        const imported = await deps.importTeam(readTeam(packDir, path));
        state.teams = { ...state.teams, [path]: imported };
        report.teams.push({ path, added: true, ...imported });
      }
      installTopics(manifest, packDir, state, report);
      if (manifest.browserProfiles?.length) {
        report.browserProfiles.added = deps.addBrowserProfiles(manifest.browserProfiles.map(({ id, name, cdpUrl }) => ({ id, name, ...(cdpUrl ? { cdpUrl } : {}) })));
        for (const profile of manifest.browserProfiles) {
          for (const bot of profile.bots ?? []) {
            const problem = deps.assignBrowserProfile(bot, profile.id);
            (problem ? report.browserProfiles.failed : report.browserProfiles.assigned).push(problem ? `${bot}: ${problem}` : `${bot} → ${profile.id}`);
          }
        }
      }
      if (manifest.everyBotRules?.trim()) {
        if (deps.everyBotRules().trim()) report.everyBotRules = "kept";
        else { deps.setEveryBotRules(manifest.everyBotRules.trim()); report.everyBotRules = "set"; }
      }
    } finally {
      writeState(state);
    }
    return report;
  };

  const onBrainHost = (source: string): boolean => hostOf(source) !== null && hostOf(deps.tokens.brain().remote ?? "") === hostOf(source);

  const tokenState = (id: string, source: string) => {
    const remote = takesToken(source);
    const hasToken = remote && deps.tokens.get(id)?.repo === source;
    const offerBrainToken = remote && !hasToken && Boolean(deps.tokens.brain().token) && onBrainHost(source);
    return { remote, hasToken, offerBrainToken };
  };

  const list = () => {
    if (!existsSync(stateDir)) return [];
    const tools = loadPackTools(packsDir);
    return readdirSync(stateDir).filter((file) => file.endsWith(".json")).flatMap((file) => {
      const state = readState(file.slice(0, -5));
      if (!state) return [];
      let manifest: PackManifest | null = null;
      try { manifest = readPackManifest(join(packsDir, state.id)); } catch { /* listed without its manifest */ }
      return [{
        id: state.id, name: manifest?.name ?? state.id, version: state.version ?? null, description: manifest?.description ?? "",
        source: state.source, ...tokenState(state.id, state.source), installedAt: state.installedAt, teams: Object.entries(state.teams ?? {}).map(([path, team]) => ({ path, ...team })),
        tools: tools.filter((tool) => tool.pack === state.id).map((tool) => tool.name),
        questions: (manifest?.questions ?? []).map((question) => ({ ...question, answer: state.answers?.[question.id] ?? "" })),
      }];
    });
  };

  /** Drops the pack's folder, tools and update record; the bots, brain pages, skills and topics it added stay. */
  const remove = (id: string): boolean => {
    if (!readState(id)) return false;
    rmSync(join(packsDir, id), { recursive: true, force: true });
    rmSync(statePath(id), { force: true });
    if (deps.tokens.get(id)) deps.tokens.set(id, null);
    return true;
  };

  const answer = async (id: string, answers: Record<string, string>, author: BrainAuthor) => {
    const state = readState(id);
    if (!state) throw new BrainRefusal(`No pack ${id} is installed.`);
    const manifest = readPackManifest(join(packsDir, id));
    const known = new Map((manifest.questions ?? []).map((question) => [question.id, question]));
    const next = { ...state.answers };
    for (const [key, value] of Object.entries(answers)) if (known.has(key)) next[key] = value.trim();
    state.answers = next;
    writeState(state);
    const lines = [`---\ntitle: ${manifest.name} setup answers\nsummary: what the person setting up told the team\n---\n# ${manifest.name}: setup answers\n`];
    for (const [key, question] of known) if (next[key]) lines.push(`## ${question.question}\n\n${next[key]}\n`);
    return saveBrainPage(await deps.brain(), { path: `Company/setup-${id}.md`, content: lines.join("\n"), message: `pack(${id}): setup answers`, author });
  };

  const installBody = z.object({ source: z.string().trim().min(1).max(2048), branch: z.string().trim().max(100).optional(), token: z.string().trim().max(1024).optional() }).strict();
  const updateBody = z.object({ token: z.string().trim().max(1024).optional() }).strict();
  const tokenBody = z.union([z.object({ token: z.string().trim().min(1).max(1024) }).strict(), z.object({ useBrainToken: z.literal(true) }).strict()]);
  const answersBody = z.object({ answers: z.record(z.string(), z.string().max(4000)) }).strict();

  /** Checks a token against the pack's repo before keeping it, so Settings never shows "token saved" for one that cannot read it. */
  const setToken = async (id: string, body: unknown): Promise<[number, unknown]> => {
    const state = readState(id);
    if (!state) return [404, { error: "That pack is not installed." }];
    if (body === null) {
      deps.tokens.set(id, null);
      return [200, { id, hasToken: false }];
    }
    if (!takesToken(state.source)) return [400, { error: "Only a pack from an https:// repo takes a token. A folder or SSH address uses this computer's own access." }];
    const parsed = tokenBody.safeParse(body);
    if (!parsed.success) return [400, { error: "Give a token, or ask to use the brain's token." }];
    const reuse = "useBrainToken" in parsed.data;
    const token = reuse ? deps.tokens.brain().token : (parsed.data as { token: string }).token;
    if (!token) return [400, { error: "The brain has no token saved." }];
    if (reuse && !onBrainHost(state.source)) return [400, { error: `The brain's token is only offered to a pack on the brain's own host. Add a read-only token for ${state.source}.` }];
    mkdirSync(packsDir, { recursive: true });
    const why = await remoteRefusal(packsDir, state.source, token);
    if (why) {
      return [400, { error: !isAccessRefusal(why) ? `${state.source} could not be reached: ${why}`
        : reuse ? `The brain's token cannot read ${state.source}. Add a read-only token for this repo.`
        : `${refusedBy(state.source)} refused that token: it has expired or has no access to ${state.source}.` }];
    }
    deps.tokens.set(id, { repo: state.source, token });
    return [200, { id, hasToken: true }];
  };

  const routes: RouteHandler = async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/packs" && !path.startsWith("/api/packs/")) return PASS;
    if (!deps.mayManage(auth)) return json(res, 403, { error: "Only the owner can manage packs." });
    try {
      if (method === "GET" && path === "/api/packs") return json(res, 200, { packs: list() });
      if (method === "POST" && path === "/api/packs/install") {
        const parsed = installBody.safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Give the pack's folder or git address as source." });
        return json(res, 201, await install(parsed.data));
      }
      const own = /^\/api\/packs\/([a-z0-9][a-z0-9-]{0,39})$/.exec(path);
      if (method === "DELETE" && own) return remove(own[1]!) ? json(res, 200, { removed: own[1] }) : json(res, 404, { error: "That pack is not installed." });
      const tokenPath = /^\/api\/packs\/([a-z0-9][a-z0-9-]{0,39})\/token$/.exec(path);
      if (tokenPath && (method === "PUT" || method === "DELETE")) {
        const [status, body] = await setToken(tokenPath[1]!, method === "DELETE" ? null : await readBody(req) ?? {});
        return json(res, status, body);
      }
      const match = /^\/api\/packs\/([a-z0-9][a-z0-9-]{0,39})\/(update|answers)$/.exec(path);
      if (method === "POST" && match?.[2] === "update") {
        const state = readState(match[1]!);
        if (!state) return json(res, 404, { error: "That pack is not installed." });
        const parsed = updateBody.safeParse(await readBody(req) ?? {});
        if (!parsed.success) return json(res, 400, { error: "Only a token may be given." });
        return json(res, 200, await install({ source: state.source, branch: state.branch, token: parsed.data.token, id: state.id }));
      }
      if (method === "POST" && match?.[2] === "answers") {
        const parsed = answersBody.safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Give answers as an object of question id to text." });
        return json(res, 200, await answer(match[1]!, parsed.data.answers, { name: deps.personName(auth) || "person" }));
      }
    } catch (error) {
      if (error instanceof BrainRefusal) return json(res, 400, { error: error.message });
      throw error;
    }
    return PASS;
  };

  return { install, list, answer, remove, routes, packsDir };
}

export type Packs = ReturnType<typeof createPacks>;
