// In-house: a pack is what one customer or niche brings to a fresh install, in a folder or git repository with a
// pack.json: the team (an OpenMaus package), the brain's starting pages, shared skills, tools, browser profiles, the
// rules every bot gets, and questions for the person setting it up. Installing again updates it, keeping every page
// and skill the customer changed since.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { readShareFolder, type ShareFolder } from "../shared/share-folder.ts";

import { writeFileAtomic } from "./atomic.ts";
import { BrainRefusal, brainPagePath, commitPaths, isBrainScaffold, saveBrainPage, withBrainLock, type BrainAuthor } from "./inhouse-brain.ts";
import { loadPackTools } from "./inhouse-brain-mcp.ts";
import type { PackToken } from "./inhouse-brain-config.ts";
import {
  checkPrograms, currentPlatform, dropRunSpec, RUN_AS_NODE_ENV, packBinDir, packDataDir, packLogDir, programSchema, runnerArgv, serviceLabel, writeRunSpec,
  type Platform, type ProgramCheck, type RunSpec, type ServiceHost, type ServiceStatus,
} from "./inhouse-pack-runtime.ts";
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
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENTRY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COMMAND_NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const runArgv = z.array(z.string().min(1).max(1000)).min(1).max(40);
const platforms = z.array(z.enum(["darwin", "linux"])).min(1).max(2).optional();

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
  /** My Chrome profiles; `cdpUrl` attaches to a Chrome already running on the server and may use `{NAME}` from the pack's answers and `env`, `bots` names who uses it. */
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
  /** `env` names the variable the answer fills for the pack's commands, routines and services; a `secret` answer is kept
   * in config.json beside the pack tokens, never in the pack's state or the brain. */
  questions: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/), question: z.string().trim().min(1).max(400), hint: z.string().trim().max(400).optional(),
    env: z.string().regex(ENV_NAME).optional(), default: z.string().max(1000).optional(), secret: z.boolean().optional(),
  }).strict()).max(30).optional(),
  /** Packs that must be installed first; their setup answers and `env` reach this pack's commands too. */
  requires: z.array(z.string().regex(PACK_ID)).max(10).optional(),
  /** Skill folders taken from `skills`: only these, or all but these. */
  skillsOnly: z.array(z.string().min(1).max(100)).max(300).optional(),
  skillsSkip: z.array(z.string().min(1).max(100)).max(300).optional(),
  /** Bot folders taken from `topics`; `_shared` topics then go only to these bots. */
  topicsOnly: z.array(z.string().min(1).max(80)).max(100).optional(),
  /** Topic file names never installed, such as pages that describe only the machine the pack was written on. */
  topicsSkip: z.array(z.string().min(1).max(120)).max(100).optional(),
  /** Programs the pack needs on the machine, checked at install on macOS and Linux. */
  programs: z.array(programSchema).max(40).optional(),
  /** Environment for the pack's commands, routines and services. `{home}` is the folder holding this pack.json, `{root}` the
   * top of the installed pack, `{data}` the pack's own data folder in the app, `{NAME}` a variable set before it. */
  env: z.record(z.string().regex(ENV_NAME), z.string().max(2000)).optional(),
  /** Programs inside the pack that go on the bots' PATH and, unless `tool` is false, become brain tools. */
  commands: z.array(z.object({
    name: z.string().regex(COMMAND_NAME), path: relativePath, description: z.string().trim().min(1).max(1000),
    tool: z.boolean().optional(), timeoutSeconds: z.number().int().min(1).max(3600).optional(),
  }).strict()).max(100).optional(),
  /** Steps run after each install or update whose inputs changed, such as `npm ci` in a folder of the pack. */
  setup: z.array(z.object({ name: z.string().regex(ENTRY_ID), run: runArgv, cwd: relativePath.optional() }).strict()).max(10).optional(),
  /** Timed jobs: an upstream routine script that starts `run` and returns. */
  routines: z.array(z.object({
    id: z.string().regex(ENTRY_ID), name: z.string().trim().min(1).max(80), run: runArgv, everyMinutes: z.number().int().min(5).max(1440),
    bot: z.string().trim().min(1).max(80).optional(), paused: z.boolean().optional(),
  }).strict()).max(20).optional(),
  /** Programs that run all the time: launchd agents on macOS, systemd user units on Linux. `repeatSeconds` runs a job that
   * exits again that long after each run, instead of restarting it only when it fails. */
  services: z.array(z.object({
    id: z.string().regex(ENTRY_ID), name: z.string().trim().min(1).max(80), description: z.string().trim().max(400).optional(),
    run: runArgv, cwd: relativePath.optional(), platforms, repeatSeconds: z.number().int().min(5).max(86_400).optional(),
  }).strict()).max(10).optional(),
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
  /** Folder inside the source that holds pack.json, for a repo of several packs. */
  pack?: string;
  commands?: string[];
  routines?: Record<string, string>;
  services?: Record<string, string>;
  /** Services the owner stopped; setup answers restart the others. */
  stoppedServices?: string[];
  setup?: Record<string, string>;
  browserProfiles?: string[];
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
  programs: ProgramCheck[];
  commands: string[];
  setup: Array<{ name: string; ok: boolean; skipped?: boolean; detail?: string }>;
  routines: { added: string[]; updated: string[]; removed: string[]; failed: string[] };
  services: Array<{ id: string; name: string } & ServiceStatus>;
  needsAnswers: string[];
}

/** A routine the pack keeps: `code` is the routine script, `botId` the bot it runs as. */
export interface PackRoutine { key: string; name: string; prompt: string; botId: string; everyMinutes: number; code: string; paused: boolean }

/** What a pack's commands, routines and services need from the app; packs with none of them install without it. */
export interface PackRuntimeDeps {
  node: string;
  appUrl(): string;
  services: ServiceHost;
  /** Creates the routine, or updates `id` when it still exists; returns its id. */
  putRoutine(id: string | undefined, routine: PackRoutine): string;
  removeRoutine(id: string): void;
  routineExists(id: string): boolean;
  secrets: { get(pack: string): Record<string, string>; set(pack: string, values: Record<string, string | null>): void; drop(pack: string): void };
  platform?: Platform | null;
  path?: string;
}

export interface PackDeps {
  dataDir: string;
  /** The brain's folder, turning the brain on when it is off. */
  brain(): Promise<string>;
  addBrainEmailDomains(domains: readonly string[]): void;
  importTeam(folder: ShareFolder): Promise<ImportedTeam>;
  /** The memory folder of bot `botId`, or without one of the bot whose `botFolderName` is `folder`, and what to call once its topics are written; null when there is no such bot. */
  botMemory(folder: string, botId?: string): { dir: string; written(): void } | null;
  /** The id of the customer's bot whose `botFolderName` is `folder`, for a routine that names a bot the pack didn't import. */
  botId?(folder: string): string | null;
  addBrowserProfiles(profiles: ReadonlyArray<{ id: string; name: string; cdpUrl?: string }>): string[];
  /** Points profiles the pack added at their Chrome, once the pack's answers fill the address. */
  setBrowserCdpUrls?(cdpUrls: Readonly<Record<string, string>>): void;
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
  runtime?: PackRuntimeDeps;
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

/** The pack.json files in a source: the top one and any up to three folders down. */
function findManifests(root: string): string[] {
  const found: string[] = [];
  const walk = (rel: string, depth: number) => {
    const dir = rel ? join(root, rel) : root;
    if (existsSync(join(dir, "pack.json"))) found.push(rel);
    if (depth >= 3) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name) && !entry.name.startsWith(".")) walk(rel ? `${rel}/${entry.name}` : entry.name, depth + 1);
  };
  walk("", 0);
  return found.sort();
}

/** The paths of the source a pack uses; everything else is dropped from its installed copy. */
function usedPaths(manifest: PackManifest, folder: string): string[] {
  const commands = (manifest.commands ?? []).map((command) => command.path);
  const cwds = [...(manifest.setup ?? []), ...(manifest.services ?? [])].flatMap((entry) => (entry.cwd ? [entry.cwd] : []));
  const named = [...(manifest.setup ?? []), ...(manifest.services ?? [])].flatMap((entry) => entry.run.flatMap((part) => [...part.matchAll(/\{root\}\/([^\s{}]+)/g)].map((hit) => hit[1]!)));
  const skills = manifest.skills && manifest.skillsOnly ? manifest.skillsOnly.map((name) => `${manifest.skills}/${name}`) : [manifest.skills];
  const topics = manifest.topics && manifest.topicsOnly ? [...manifest.topicsOnly, SHARED_TOPICS].map((bot) => `${manifest.topics}/${bot}`) : [manifest.topics];
  return [folder, ...skills, ...topics, manifest.tools, ...teamPaths(manifest), ...commands, ...cwds, ...named]
    .filter((path): path is string => Boolean(path)).map(packPath);
}

function prunePack(root: string, manifest: PackManifest, folder: string): void {
  if (!folder) return;
  const keep = usedPaths(manifest, folder).filter((path) => path && path !== ".");
  const brain = manifest.brain === undefined ? null : packPath(manifest.brain);
  const skipped = brainSkipPaths(manifest);
  const walk = (rel: string) => {
    for (const entry of readdirSync(rel ? join(root, rel) : root, { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (keep.some((kept) => atOrUnder(path, kept))) continue;
      if (brain !== null && atOrUnder(path, brain) && !skipped.some((skip) => atOrUnder(path, skip))) continue;
      if (entry.isDirectory() && (keep.some((kept) => atOrUnder(kept, path)) || (brain !== null && atOrUnder(brain, path)))) { walk(path); continue; }
      rmSync(join(root, path), { recursive: true, force: true });
    }
  };
  walk("");
}

function teamPaths(manifest: PackManifest): string[] {
  return manifest.team === undefined ? [] : typeof manifest.team === "string" ? [manifest.team] : manifest.team;
}

function brainSkipPaths(manifest: PackManifest): string[] {
  return [...(manifest.brainSkip ?? []), ...teamPaths(manifest), manifest.skills, manifest.tools ?? "tools", manifest.topics, ...(manifest.commands ?? []).map((command) => command.path), "pack.json"]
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

export function readPackManifest(dir: string, folder?: string): PackManifest {
  const file = join(folder ? insidePack(dir, folder) : dir, "pack.json");
  if (!existsSync(file)) throw new BrainRefusal(folder ? `There is no pack.json in ${folder}.` : "There is no pack.json at the top of that pack.");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { throw new BrainRefusal("pack.json is not valid JSON."); }
  const parsed = packManifestSchema.safeParse(raw);
  if (!parsed.success) throw new BrainRefusal(`${folder ? `${folder}/` : ""}pack.json is not valid: ${parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "pack"}: ${issue.message}`).join("; ")}`);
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
    const only = manifest.topicsOnly ? new Set(manifest.topicsOnly) : null;
    const skip = new Set(manifest.topicsSkip ?? []);
    const give = (bot: string, name: string, from: string) => {
      if ((only && !only.has(bot)) || skip.has(name)) return;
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
    const only = manifest.skillsOnly ? new Set(manifest.skillsOnly) : null, skip = new Set(manifest.skillsSkip ?? []);
    const folders = readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && (!only || only.has(entry.name)) && !skip.has(entry.name) && existsSync(join(skillsDir, entry.name, "SKILL.md")));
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

  const runtime = (): PackRuntimeDeps => {
    if (!deps.runtime) throw new BrainRefusal("This app can't run a pack's commands, routines or services.");
    return deps.runtime;
  };
  const usesRuntime = (manifest: PackManifest) => Boolean(manifest.commands?.length || manifest.routines?.length || manifest.services?.length || manifest.setup?.length);
  const installedManifest = (id: string): PackManifest | null => {
    const state = readState(id);
    if (!state) return null;
    try { return readPackManifest(join(packsDir, id), state.pack); } catch { return null; }
  };
  const installedIds = (): string[] => existsSync(stateDir) ? readdirSync(stateDir).filter((file) => file.endsWith(".json") && !file.endsWith(".run.json")).map((file) => file.slice(0, -5)).filter((id) => readState(id)) : [];
  /** The packs `id` builds on, deepest first, then `id`. */
  const chainOf = (id: string, manifest: PackManifest): string[] => {
    const order: string[] = [];
    const visit = (at: string, own: PackManifest | null, depth: number) => {
      if (order.includes(at) || depth > 10) return;
      for (const need of own?.requires ?? []) visit(need, installedManifest(need), depth + 1);
      order.push(at);
    };
    visit(id, manifest, 0);
    return order;
  };
  const dependentsOf = (id: string): string[] => installedIds().filter((other) => other !== id && (installedManifest(other)?.requires ?? []).includes(id));

  const placesOf = (id: string, folder: string | undefined) => {
    const root = join(packsDir, id);
    return { root, home: folder ? join(root, folder) : root, data: packDataDir(deps.dataDir, id) };
  };
  const expand = (value: string, places: Record<string, string>, env: Record<string, string>) =>
    value.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, key: string) => places[key] ?? env[key] ?? "");

  const pointBrowserProfiles = async (id: string, manifest: PackManifest, state: PackState) => {
    const owned = (manifest.browserProfiles ?? []).filter((profile) => profile.cdpUrl && state.browserProfiles?.includes(profile.id));
    if (!owned.length || !deps.setBrowserCdpUrls) return;
    const { env } = await runSpecFor(id, manifest, state), places = placesOf(id, state.pack);
    const answered = (value: string) => [...value.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].every(([, key]) => Boolean(places[key as keyof typeof places] ?? env[key!]));
    const ready = owned.filter((profile) => answered(profile.cdpUrl!));
    if (ready.length) deps.setBrowserCdpUrls(Object.fromEntries(ready.map((profile) => [profile.id, expand(profile.cdpUrl!, places, env)])));
  };

  const runSpecFor = async (id: string, manifest: PackManifest, state: PackState): Promise<RunSpec> => {
    const run = runtime();
    const env: Record<string, string> = {
      OMB_APP_URL: run.appUrl(), OMB_DATA_DIR: deps.dataDir, OMB_BRAIN_DIR: await deps.brain(), OMB_SKILLS_DIR: deps.skillsRoot, OMB_PACKS_DIR: packsDir,
    };
    const secrets: RunSpec["secrets"] = {};
    for (const at of chainOf(id, manifest)) {
      const own = at === id ? manifest : installedManifest(at);
      const ownState = at === id ? state : readState(at);
      if (!own || !ownState) continue;
      const places = placesOf(at, ownState.pack);
      const answered = new Set<string>();
      for (const question of own.questions ?? []) {
        if (!question.env) continue;
        if (question.secret) { secrets[question.env] = { pack: at, key: question.id }; answered.add(question.env); continue; }
        const value = ownState.answers?.[question.id] || question.default;
        if (value) { env[question.env] = expand(value, places, env); answered.add(question.env); }
      }
      for (const [name, value] of Object.entries(own.env ?? {})) if (!answered.has(name)) env[name] = expand(value, places, env);
    }
    const places = placesOf(id, state.pack);
    Object.assign(env, { OMB_PACK_ID: id, OMB_PACK_DIR: places.root, OMB_PACK_HOME: places.home, OMB_PACK_DATA: places.data });
    const commands: Record<string, string> = {};
    for (const command of manifest.commands ?? []) commands[command.name] = insidePack(places.root, command.path);
    const argvOf = (argv: readonly string[]): string[] => {
      const parts = argv.map((part) => expand(part, places, env));
      const program = parts[0]!;
      if (commands[program]) parts[0] = commands[program]!;
      else if (isAbsolute(program)) { if (!resolve(program).startsWith(places.root + sep)) throw new BrainRefusal(`${manifest.name} runs ${program}, which is outside the pack. Name a program on PATH or one inside the pack.`); }
      else if (program.includes("/")) parts[0] = insidePack(places.root, program);
      return parts;
    };
    const cwdOf = (cwd: string | undefined) => (cwd ? insidePack(places.root, cwd) : places.home);
    const platform = run.platform === undefined ? currentPlatform() : run.platform;
    return {
      pack: id, binDir: packBinDir(deps.dataDir), path: run.path ?? process.env.PATH ?? "", env, secrets, commands,
      services: Object.fromEntries((manifest.services ?? []).filter((service) => !service.platforms || (platform && service.platforms.includes(platform)))
        .map((service) => [service.id, { argv: argvOf(service.run), cwd: cwdOf(service.cwd), ...(service.repeatSeconds ? { repeatSeconds: service.repeatSeconds } : {}) }])),
      routines: Object.fromEntries((manifest.routines ?? []).map((routine) => [routine.id, { argv: argvOf(routine.run), cwd: places.home }])),
      tools: (manifest.commands ?? []).filter((command) => command.tool !== false).map((command) => ({
        name: command.name.replace(/[-.]/g, "_"), description: command.description, argv: runnerArgv(deps.dataDir, run.node, "exec", id, command.name),
        ...(command.timeoutSeconds ? { timeoutSeconds: command.timeoutSeconds } : {}),
      })),
      ...(manifest.tools ? { toolsFolder: manifest.tools } : {}),
    };
  };

  const fingerprint = (root: string, step: NonNullable<PackManifest["setup"]>[number]) => {
    const dir = step.cwd ? insidePack(root, step.cwd) : root;
    const lock = ["package-lock.json", "requirements.txt"].map((name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "")).join("\0");
    return sha(`${JSON.stringify(step.run)}\0${lock}`);
  };
  /** Moves a setup step's `node_modules` from the old copy into the new one when nothing it was built from changed. */
  const carrySetup = (manifest: PackManifest, previous: PackState | null, oldRoot: string, newRoot: string): Set<string> => {
    const carried = new Set<string>();
    if (!existsSync(oldRoot)) return carried;
    for (const step of manifest.setup ?? []) {
      if (!step.cwd || previous?.setup?.[step.name] !== fingerprint(newRoot, step)) continue;
      const from = join(insidePack(oldRoot, step.cwd), "node_modules"), to = join(insidePack(newRoot, step.cwd), "node_modules");
      if (!existsSync(from) || existsSync(to) || !existsSync(dirname(to))) continue;
      renameSync(from, to);
      carried.add(step.name);
    }
    return carried;
  };
  const runStep = (argv: string[], cwd: string, env: NodeJS.ProcessEnv, hidden: readonly string[]): Promise<{ ok: boolean; detail?: string }> => new Promise((done) => {
    const hide = (text: string) => hidden.reduce((acc, value) => acc.split(value).join("[hidden]"), text);
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const keep = (chunk: Buffer) => { out = (out + chunk.toString("utf8")).slice(-2000); };
    child.stdout.on("data", keep); child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60_000);
    child.on("error", (error) => { clearTimeout(timer); done({ ok: false, detail: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); done(code === 0 ? { ok: true } : { ok: false, detail: hide(out.trim().split("\n").slice(-5).join("\n")) || `exited with ${code}` }); });
  });
  const shellLine = (argv: readonly string[]) => argv.map((part) => `'${part.replace(/'/g, `'\\''`)}'`).join(" ");

  const routineBot = (manifest: PackManifest, state: PackState, name: string | undefined): string | null => {
    const imported = [state, ...(manifest.requires ?? []).map((need) => readState(need))].flatMap((own) => Object.values(own?.teams ?? {}).flatMap((team) => team.botIds ?? []));
    if (name) {
      const folder = botFolderName(name);
      const hit = imported.find((bot) => bot.folder === folder) ?? imported.find((bot) => botFolderName(bot.name) === folder);
      if (hit) return hit.id;
      return deps.botId?.(folder) ?? null;
    }
    return imported[0]?.id ?? null;
  };

  /** Writes the run file and wrappers, then brings the pack's routines and services level with its manifest. */
  const applyRuntime = async (id: string, manifest: PackManifest, state: PackState, report: PackReport, carried: Set<string>) => {
    if (!usesRuntime(manifest) && !state.routines && !state.services && !state.commands) return;
    const run = runtime();
    const spec = await runSpecFor(id, manifest, state);
    writeRunSpec(deps.dataDir, run.node, spec, state.commands ?? []);
    state.commands = Object.keys(spec.commands);
    report.commands = state.commands;
    report.tools = [...new Set([...report.tools, ...spec.tools.map((tool) => tool.name)])];
    const env: NodeJS.ProcessEnv = { ...process.env, ...spec.env, PATH: [spec.binDir, dirname(run.node), spec.path].join(delimiter) };
    const secrets = run.secrets.get(id);
    const hidden: string[] = [];
    for (const [variable, from] of Object.entries(spec.secrets)) { const value = from.pack === id ? secrets[from.key] : run.secrets.get(from.pack)[from.key]; if (value) { env[variable] = value; hidden.push(value); } }
    mkdirSync(spec.env.OMB_PACK_DATA!, { recursive: true });
    const setupDone: Record<string, string> = {};
    for (const step of manifest.setup ?? []) {
      const print = fingerprint(spec.env.OMB_PACK_DIR!, step);
      if (carried.has(step.name)) { setupDone[step.name] = print; report.setup.push({ name: step.name, ok: true, skipped: true }); continue; }
      const argv = step.run.map((part) => expand(part, placesOf(id, state.pack), spec.env));
      const result = await runStep(argv, step.cwd ? insidePack(spec.env.OMB_PACK_DIR!, step.cwd) : spec.env.OMB_PACK_HOME!, env, hidden);
      if (result.ok) setupDone[step.name] = print;
      report.setup.push({ name: step.name, ...result });
    }
    state.setup = setupDone;
    const routines: Record<string, string> = {};
    for (const routine of manifest.routines ?? []) {
      const had = state.routines?.[routine.id];
      const botId = routineBot(manifest, state, routine.bot);
      if (!botId) { report.routines.failed.push(`${routine.name}: no bot ${routine.bot ?? "from the pack"} to run it`); if (had) routines[routine.id] = had; continue; }
      const command = "ELECTRON_RUN_AS_NODE=1 " + shellLine(runnerArgv(deps.dataDir, run.node, "routine", id, routine.id));
      try {
        const routineId = run.putRoutine(had && run.routineExists(had) ? had : undefined, {
          key: `${id}/${routine.id}`, name: routine.name, botId, everyMinutes: routine.everyMinutes, paused: routine.paused === true,
          prompt: `${manifest.name} pack: starts ${routine.id} every ${routine.everyMinutes} minutes without the AI.`,
          code: `const run = await tools.shell(${JSON.stringify(command)});\nreturn { state: { output: String(run.output).slice(-500) } };`,
        });
        routines[routine.id] = routineId;
        (had === routineId ? report.routines.updated : report.routines.added).push(routine.name);
      } catch (error) {
        report.routines.failed.push(`${routine.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const [key, routineId] of Object.entries(state.routines ?? {})) if (!(key in routines) && !(manifest.routines ?? []).some((routine) => routine.id === key)) { run.removeRoutine(routineId); report.routines.removed.push(key); }
    state.routines = routines;
    const services: Record<string, string> = {};
    for (const service of manifest.services ?? []) {
      if (!(service.id in spec.services)) continue;
      const label = serviceLabel(run.services.kind, deps.dataDir, id, service.id);
      const status = run.services.install({
        label, description: `${manifest.name}: ${service.name}`, argv: runnerArgv(deps.dataDir, run.node, "service", id, service.id),
        cwd: spec.services[service.id]!.cwd, log: join(packLogDir(deps.dataDir, id), `${service.id}.log`), env: { ...RUN_AS_NODE_ENV },
      });
      services[service.id] = label;
      report.services.push({ id: service.id, name: service.name, ...(state.stoppedServices?.includes(service.id) ? run.services.stop(label) : status) });
    }
    for (const [key, label] of Object.entries(state.services ?? {})) if (!(key in services)) run.services.remove(label);
    state.services = services;
    if (state.stoppedServices) state.stoppedServices = state.stoppedServices.filter((service) => service in services);
  };

  const restartServices = async (id: string) => {
    const state = readState(id), manifest = installedManifest(id);
    if (!state || !manifest || !deps.runtime || !usesRuntime(manifest)) return;
    writeRunSpec(deps.dataDir, deps.runtime.node, await runSpecFor(id, manifest, state), state.commands ?? []);
    for (const [service, label] of Object.entries(state.services ?? {})) if (!state.stoppedServices?.includes(service)) deps.runtime.services.restart(label);
  };

  const emptyReport = (manifest: PackManifest, programs: ProgramCheck[]): PackReport => ({
    id: manifest.id, name: manifest.name, ...(manifest.version ? { version: manifest.version } : {}),
    brain: { added: [], updated: [], kept: [] }, skills: { added: [], updated: [], kept: [], failed: [] },
    teams: [], topics: { added: [], updated: [], kept: [], noBot: [] }, browserProfiles: { added: [], assigned: [], failed: [] }, everyBotRules: "none",
    tools: [], questions: manifest.questions?.length ?? 0, programs, commands: [], setup: [], routines: { added: [], updated: [], removed: [], failed: [] }, services: [], needsAnswers: [],
  });
  const programsOf = (manifest: PackManifest) => checkPrograms(manifest.programs ?? [], deps.runtime ? { ...(deps.runtime.platform !== undefined ? { platform: deps.runtime.platform } : {}), ...(deps.runtime.path !== undefined ? { path: deps.runtime.path } : {}) } : {});

  const commandClash = (manifests: readonly PackManifest[]): string | null => {
    for (const manifest of manifests) for (const command of manifest.commands ?? []) {
      const chosen = manifests.find((other) => other !== manifest && other.commands?.some((own) => own.name === command.name));
      if (chosen) return `${manifest.name} and ${chosen.name} both bring the command ${command.name}. Install one of them.`;
      const owner = installedIds().find((other) => !manifests.some((own) => own.id === other) && readState(other)?.commands?.includes(command.name));
      if (owner) return `${manifest.name} brings the command ${command.name}, which the ${owner} pack already has. Remove that pack first or rename the command.`;
    }
    return null;
  };

  const installStaged = async (staged: string, input: { source: string; branch?: string; given?: string; saved?: string; id?: string; pack?: string }): Promise<PackReport> => {
    const { source, branch } = input;
    const folder = input.pack ? packPath(input.pack) : undefined;
    let manifest: PackManifest;
    try {
      manifest = readPackManifest(staged, folder || undefined);
      const missing = (manifest.requires ?? []).filter((need) => !readState(need));
      if (missing.length) throw new BrainRefusal(`${manifest.name} needs the ${missing.join(", ")} pack${missing.length > 1 ? "s" : ""}. Install ${missing.length > 1 ? "them" : "it"} first.`);
      const clash = commandClash([manifest]);
      if (clash) throw new BrainRefusal(clash);
      if (usesRuntime(manifest)) runtime();
      prunePack(staged, manifest, folder ?? "");
    } catch (error) {
      rmSync(staged, { recursive: true, force: true });
      throw error;
    }
    const packDir = join(packsDir, manifest.id);
    const previous = readState(manifest.id);
    const carried = carrySetup(manifest, previous, packDir, staged);
    rmSync(packDir, { recursive: true, force: true });
    renameSync(staged, packDir);
    const borrowed = !input.id && input.saved !== undefined && tokenFor(manifest.id, source) === undefined;
    const keep = input.given ?? (borrowed ? input.saved : undefined);
    if (keep && takesToken(source)) deps.tokens.set(manifest.id, { repo: source, token: keep });
    else if (deps.tokens.get(manifest.id) && deps.tokens.get(manifest.id)!.repo !== source) deps.tokens.set(manifest.id, null);
    const { pack: _oldFolder, ...kept } = previous ?? { brainFiles: {}, skills: {} };
    const state: PackState = {
      ...kept,
      id: manifest.id, source, ...(branch ? { branch } : {}), ...(folder ? { pack: folder } : {}), ...(manifest.version ? { version: manifest.version } : {}), installedAt: new Date().toISOString(),
    };
    const report = emptyReport(manifest, programsOf(manifest));
    report.tools = loadPackTools(packsDir).filter((tool) => tool.pack === manifest.id).map((tool) => tool.name);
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
        report.browserProfiles.added = deps.addBrowserProfiles(manifest.browserProfiles.map(({ id, name }) => ({ id, name })));
        state.browserProfiles = [...new Set([...(state.browserProfiles ?? []), ...report.browserProfiles.added])];
        await pointBrowserProfiles(manifest.id, manifest, state);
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
      const secrets = deps.runtime?.secrets.get(manifest.id) ?? {};
      report.needsAnswers = (manifest.questions ?? []).filter((question) => !question.default && !(question.secret ? secrets[question.id] : state.answers?.[question.id])).map((question) => question.id);
      await applyRuntime(manifest.id, manifest, state, report, carried);
    } finally {
      writeState(state);
    }
    for (const dependent of dependentsOf(manifest.id)) await restartServices(dependent);
    return report;
  };

  const install = async (input: { source: string; branch?: string; token?: string; id?: string; pack?: string }): Promise<PackReport> => {
    const source = input.source.trim();
    const branch = input.branch ? checkBranch(input.branch) : undefined;
    const given = input.token?.trim() || undefined;
    const saved = given ? undefined : input.id ? tokenFor(input.id, source) : savedTokenFor(source);
    const staged = await stage(source, branch, given ?? saved, saved !== undefined);
    return installStaged(staged, { source, ...(branch ? { branch } : {}), ...(given ? { given } : {}), ...(saved ? { saved } : {}), ...(input.id ? { id: input.id } : {}), ...(input.pack ? { pack: input.pack } : {}) });
  };

  /** The packs a source holds, read from one copy of it, with what each needs. */
  const browse = async (input: { source: string; branch?: string; token?: string }) => {
    const source = input.source.trim();
    const branch = input.branch ? checkBranch(input.branch) : undefined;
    const given = input.token?.trim() || undefined;
    const saved = given ? undefined : savedTokenFor(source);
    const staged = await stage(source, branch, given ?? saved, saved !== undefined);
    try {
      return findManifests(staged).flatMap((folder): Array<{ pack: string; error?: string; id?: string; name?: string; version?: string | null; description?: string; requires?: string[]; installed?: string | null }> => {
        try {
          const manifest = readPackManifest(staged, folder || undefined);
          return [{ pack: folder, id: manifest.id, name: manifest.name, version: manifest.version ?? null, description: manifest.description ?? "", requires: manifest.requires ?? [], installed: readState(manifest.id)?.version ?? (readState(manifest.id) ? "" : null) }];
        } catch (error) {
          return [{ pack: folder, error: error instanceof Error ? error.message : String(error) }];
        }
      });
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  };

  /** Installs several packs of one source from one copy of it, each after the packs it needs. */
  const installMany = async (input: { source: string; branch?: string; token?: string; packs: string[] }): Promise<PackReport[]> => {
    const source = input.source.trim();
    const branch = input.branch ? checkBranch(input.branch) : undefined;
    const given = input.token?.trim() || undefined;
    const saved = given ? undefined : savedTokenFor(source);
    const staged = await stage(source, branch, given ?? saved, saved !== undefined);
    try {
      const chosen = input.packs.map((folder) => ({ folder: packPath(folder), manifest: readPackManifest(staged, packPath(folder) || undefined) }));
      const ordered: typeof chosen = [];
      const visit = (entry: (typeof chosen)[number], depth: number) => {
        if (ordered.includes(entry) || depth > 10) return;
        for (const need of entry.manifest.requires ?? []) { const dep = chosen.find((other) => other.manifest.id === need); if (dep) visit(dep, depth + 1); }
        ordered.push(entry);
      };
      for (const entry of chosen) visit(entry, 0);
      const clash = commandClash(chosen.map((entry) => entry.manifest));
      if (clash) throw new BrainRefusal(clash);
      const reports: PackReport[] = [];
      for (const entry of ordered) {
        const copy = join(packsDir, `.incoming-${randomBytes(6).toString("hex")}`);
        cpSync(staged, copy, { recursive: true, verbatimSymlinks: true });
        reports.push(await installStaged(copy, { source, ...(branch ? { branch } : {}), ...(given ? { given } : {}), ...(saved ? { saved } : {}), ...(entry.folder ? { pack: entry.folder } : {}) }));
      }
      return reports;
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  };

  const onBrainHost = (source: string): boolean => hostOf(source) !== null && hostOf(deps.tokens.brain().remote ?? "") === hostOf(source);

  const tokenState = (id: string, source: string) => {
    const remote = takesToken(source);
    const hasToken = remote && deps.tokens.get(id)?.repo === source;
    const offerBrainToken = remote && !hasToken && Boolean(deps.tokens.brain().token) && onBrainHost(source);
    return { remote, hasToken, offerBrainToken };
  };

  const serviceRows = (state: PackState, manifest: PackManifest | null) => Object.entries(state.services ?? {}).map(([id, label]) => ({
    id, name: manifest?.services?.find((service) => service.id === id)?.name ?? id, ...(deps.runtime?.services.status(label) ?? { state: "unsupported" as const }),
  }));

  const list = () => {
    const tools = loadPackTools(packsDir);
    return installedIds().flatMap((id) => {
      const state = readState(id);
      if (!state) return [];
      const manifest = installedManifest(id);
      const secrets = deps.runtime?.secrets.get(id) ?? {};
      return [{
        id: state.id, name: manifest?.name ?? state.id, version: state.version ?? null, description: manifest?.description ?? "",
        source: state.source, ...(state.pack ? { pack: state.pack } : {}), ...tokenState(state.id, state.source), installedAt: state.installedAt,
        teams: Object.entries(state.teams ?? {}).map(([path, team]) => ({ path, ...team })),
        tools: tools.filter((tool) => tool.pack === state.id).map((tool) => tool.name),
        requires: manifest?.requires ?? [], neededBy: dependentsOf(id),
        programs: manifest ? programsOf(manifest) : [],
        commands: state.commands ?? [],
        routines: Object.entries(state.routines ?? {}).map(([key, routineId]) => ({ key, id: routineId, name: manifest?.routines?.find((routine) => routine.id === key)?.name ?? key, everyMinutes: manifest?.routines?.find((routine) => routine.id === key)?.everyMinutes ?? null })),
        services: serviceRows(state, manifest),
        questions: (manifest?.questions ?? []).map(({ id: questionId, question, hint, secret, default: fallback }) => ({
          id: questionId, question, ...(hint ? { hint } : {}), ...(fallback ? { default: fallback } : {}),
          ...(secret ? { secret: true, saved: Boolean(secrets[questionId]), answer: "" } : { answer: state.answers?.[questionId] ?? "" }),
        })),
      }];
    });
  };

  /** Drops the pack's services, routines, commands, folder, update record, keys and token; the bots, brain pages, skills,
   * topics and the work in its data folder stay. */
  const remove = (id: string): boolean => {
    const state = readState(id);
    if (!state) return false;
    const needed = dependentsOf(id);
    if (needed.length) throw new BrainRefusal(`Remove ${needed.join(", ")} first: ${needed.length > 1 ? "they need" : "it needs"} ${id}.`);
    for (const label of Object.values(state.services ?? {})) deps.runtime?.services.remove(label);
    for (const routineId of Object.values(state.routines ?? {})) deps.runtime?.removeRoutine(routineId);
    dropRunSpec(deps.dataDir, id);
    rmSync(join(packsDir, id), { recursive: true, force: true });
    rmSync(statePath(id), { force: true });
    if (deps.tokens.get(id)) deps.tokens.set(id, null);
    deps.runtime?.secrets.drop(id);
    return true;
  };

  const serviceAction = (id: string, service: string, action: "start" | "stop" | "restart"): ServiceStatus | null => {
    const state = readState(id), label = state?.services?.[service];
    if (!state || !label || !deps.runtime) return null;
    const status = deps.runtime.services[action](label);
    const others = (state.stoppedServices ?? []).filter((name) => name !== service);
    writeState({ ...state, stoppedServices: action === "stop" ? [...others, service] : others });
    return status;
  };

  const answer = async (id: string, answers: Record<string, string>, author: BrainAuthor) => {
    const state = readState(id);
    if (!state) throw new BrainRefusal(`No pack ${id} is installed.`);
    const manifest = readPackManifest(join(packsDir, id), state.pack);
    const known = new Map((manifest.questions ?? []).map((question) => [question.id, question]));
    const next = { ...state.answers };
    const secrets: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(answers)) {
      const question = known.get(key);
      if (!question) continue;
      if (question.secret) secrets[key] = value.trim() || null;
      else next[key] = value.trim();
    }
    if (Object.keys(secrets).length) runtime().secrets.set(id, secrets);
    state.answers = next;
    writeState(state);
    await pointBrowserProfiles(id, manifest, state);
    await restartServices(id);
    for (const dependent of dependentsOf(id)) await restartServices(dependent);
    const lines = [`---\ntitle: ${manifest.name} setup answers\nsummary: what the person setting up told the team\n---\n# ${manifest.name}: setup answers\n`];
    for (const [key, question] of known) if (!question.secret && next[key]) lines.push(`## ${question.question}\n\n${next[key]}\n`);
    return saveBrainPage(await deps.brain(), { path: `Company/setup-${id}.md`, content: lines.join("\n"), message: `pack(${id}): setup answers`, author });
  };

  const packFolder = z.string().trim().max(200).refine((value) => !isAbsolute(value) && !value.split(/[\\/]/).includes(".."), "must be a folder inside the source");
  const installBody = z.object({
    source: z.string().trim().min(1).max(2048), branch: z.string().trim().max(100).optional(), token: z.string().trim().max(1024).optional(),
    pack: packFolder.optional(), packs: z.array(packFolder).min(1).max(30).optional(),
  }).strict();
  const browseBody = z.object({ source: z.string().trim().min(1).max(2048), branch: z.string().trim().max(100).optional(), token: z.string().trim().max(1024).optional() }).strict();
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
      if (method === "POST" && path === "/api/packs/browse") {
        const parsed = browseBody.safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Give the packs' folder or git address as source." });
        return json(res, 200, { packs: await browse(parsed.data) });
      }
      if (method === "POST" && path === "/api/packs/install") {
        const parsed = installBody.safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Give the pack's folder or git address as source." });
        const { packs: chosen, ...one } = parsed.data;
        if (chosen) return json(res, 201, { reports: await installMany({ ...one, packs: chosen }) });
        return json(res, 201, await install(one));
      }
      const own = /^\/api\/packs\/([a-z0-9][a-z0-9-]{0,39})$/.exec(path);
      if (method === "DELETE" && own) return remove(own[1]!) ? json(res, 200, { removed: own[1] }) : json(res, 404, { error: "That pack is not installed." });
      const servicePath = /^\/api\/packs\/([a-z0-9][a-z0-9-]{0,39})\/services\/([a-z0-9][a-z0-9-]{0,39})\/(start|stop|restart)$/.exec(path);
      if (method === "POST" && servicePath) {
        const status = serviceAction(servicePath[1]!, servicePath[2]!, servicePath[3] as "start" | "stop" | "restart");
        return status ? json(res, 200, { id: servicePath[2], ...status }) : json(res, 404, { error: "That pack has no such service." });
      }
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
        return json(res, 200, await install({ source: state.source, branch: state.branch, token: parsed.data.token, id: state.id, ...(state.pack ? { pack: state.pack } : {}) }));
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

  return { install, installMany, browse, list, answer, remove, serviceAction, routes, packsDir };
}

export type Packs = ReturnType<typeof createPacks>;
