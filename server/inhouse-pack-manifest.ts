import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { readShareFolder, type ShareFolder } from "../shared/share-folder.ts";

import { BrainRefusal } from "./inhouse-brain.ts";
import { programSchema } from "./inhouse-pack-runtime.ts";
import { readFolderFromDisk } from "./share.ts";

export const PACK_FORMAT = "openmausbot.pack";
const PACK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FILE_MAX_BYTES = 1024 * 1024;
const SEED_MAX_FILES = 5_000;
export const SKIPPED_DIRS = new Set([".git", "node_modules", ".obsidian", ".trash"]);
export const SHARED_TOPICS = "_shared";
export const TOPIC_FILE = /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,199}\.md$/u;
export const BOT_FOLDER = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const holdersSchema = z.record(z.string(), z.array(z.string()));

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

/** Regular files under `dir`, by path relative to it; links and oversized files are left out. */
export function filesUnder(dir: string, limit = SEED_MAX_FILES): string[] {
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

export function insidePack(packDir: string, path: string): string {
  const full = resolve(packDir, path);
  if (full !== packDir && !full.startsWith(packDir + sep)) throw new BrainRefusal(`${path} is outside the pack.`);
  return full;
}

export const packPath = (value: string) => value.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
export const atOrUnder = (path: string, prefix: string) => prefix === "." || prefix === "" || path === prefix || path.startsWith(`${prefix}/`);

/** The pack.json files in a source: the top one and any up to three folders down. */
export function findManifests(root: string): string[] {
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

export function prunePack(root: string, manifest: PackManifest, folder: string): void {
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

export function teamPaths(manifest: PackManifest): string[] {
  return manifest.team === undefined ? [] : typeof manifest.team === "string" ? [manifest.team] : manifest.team;
}

export function brainSkipPaths(manifest: PackManifest): string[] {
  return [...(manifest.brainSkip ?? []), ...teamPaths(manifest), manifest.skills, manifest.tools ?? "tools", manifest.topics, ...(manifest.commands ?? []).map((command) => command.path), "pack.json"]
    .filter((path): path is string => Boolean(path)).map(packPath);
}

export function isSmallFile(path: string): boolean {
  try { const stat = lstatSync(path); return stat.isFile() && stat.size <= FILE_MAX_BYTES; } catch { return false; }
}

export function readTeam(packDir: string, path: string): ShareFolder {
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
