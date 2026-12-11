// In-house: the brain's tools and each installed pack's tools, as one MCP server. Brain writes are commits signed with
// the calling bot's name; a pack tool runs its declared command without a shell, each input a separate argument.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import {
  BrainRefusal, brainHistory, brainMap, brainPagePath, changedPaths, isRulePage, lessonAreas, learnLesson, readBrainPage, readLessons, revertBrainCommit, saveBrainPage,
  searchBrain, type BrainAuthor, type BrainHit, type SaveMode,
} from "./inhouse-brain.ts";

export type JsonRpc = { jsonrpc?: "2.0"; id?: string | number | null; method?: string; params?: any; result?: unknown; error?: { code: number; message: string } };

interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description: string) => ({ type: "string", description });

export const BRAIN_TOOLS: readonly ToolDef[] = [
  { name: "brain_search", description: "Search the team brain (rules, brand and company facts, procedures, tools, skills and colleagues' lessons) before work that touches any of them. Answers the best pages with the matching lines.", inputSchema: obj({ query: str("What you need to know, in plain words"), references: { type: "boolean", description: "Also search the reference files inside skill folders" } }, ["query"]) },
  { name: "brain_get", description: "Read one brain page in full by its path, as brain_search or brain_map gives it.", inputSchema: obj({ path: str("The page's path, for example Rules/hard-rules.md") }, ["path"]) },
  { name: "brain_map", description: "The brain's map: where everything lives.", inputSchema: obj({}) },
  { name: "brain_lessons", description: "Without an area, the lessons areas; with one, every lesson recorded in it.", inputSchema: obj({ area: str("A lessons area, for example general") }) },
  { name: "brain_learn", description: "Record one lesson a colleague would need next time: what happened and what to do about it, one line. It is signed with your name and every bot can find it.", inputSchema: obj({ area: str("The lessons area (brain_lessons lists them)"), lesson: str("The lesson, plain text, one line") }, ["area", "lesson"]) },
  { name: "brain_save", description: "Write a brain page: replace it, add to its end, or create a new one. Any page may be changed, the rules too, when the person or the office says so; each save is a commit with your name, which anyone can undo.", inputSchema: obj({ path: str("The page's path, ending in .md"), content: str("The page's full new Markdown, or the text to add for append"), mode: { type: "string", enum: ["replace", "append", "create"], description: "Default replace" }, message: str("One line saying what changed and why") }, ["path", "content"]) },
  { name: "brain_history", description: "Recent changes to the brain, or to one page: who changed what, when, with each change's id.", inputSchema: obj({ path: str("Only this page's changes"), limit: { type: "integer", minimum: 1, maximum: 100 } }) },
  { name: "brain_undo", description: "Undo one brain change by its id from brain_history. The undo is itself a change with your name.", inputSchema: obj({ commit: str("The change's id") }, ["commit"]) },
];

export interface PackTool extends ToolDef {
  pack: string;
  packDir: string;
  dir: string;
  command: string[];
  timeoutSeconds: number;
  /** A command the app wrote for the pack: its argv is the app's runner, and the bot's `args` follow it. */
  runner?: true;
}

const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;

/** Every installed pack's `tools/<tool>/tool.json`; a malformed one, or one whose name is taken, is left out. */
interface RunFileTools { toolsFolder?: string; tools?: Array<{ name: string; description: string; argv: string[]; timeoutSeconds?: number }> }
function runFileTools(packsDir: string, pack: string): RunFileTools | null {
  try { return JSON.parse(readFileSync(join(dirname(packsDir), "pack-state", `${pack}.run.json`), "utf8")) as RunFileTools; } catch { return null; }
}

const ARGS_INPUT = obj({ args: { type: "array", items: { type: "string" }, description: "The command's arguments, as on its command line; run it with --help to see them." } });

function packToolsFolder(packDir: string, run: RunFileTools | null): string {
  if (run?.toolsFolder && !isAbsolute(run.toolsFolder) && !run.toolsFolder.split(/[\\/]/).includes("..")) return run.toolsFolder;
  try {
    const { tools } = JSON.parse(readFileSync(join(packDir, "pack.json"), "utf8")) as { tools?: unknown };
    if (typeof tools === "string" && tools.trim() && !isAbsolute(tools) && !tools.split(/[\\/]/).includes("..")) return tools.trim();
  } catch {
    return "tools";
  }
  return "tools";
}

export function loadPackTools(packsDir: string | undefined): PackTool[] {
  if (!packsDir || !existsSync(packsDir)) return [];
  const taken = new Set(BRAIN_TOOLS.map((tool) => tool.name));
  const tools: PackTool[] = [];
  for (const pack of readdirSync(packsDir).sort()) {
    if (pack.startsWith(".")) continue;
    const run = runFileTools(packsDir, pack);
    for (const tool of run?.tools ?? []) {
      if (typeof tool?.name !== "string" || !TOOL_NAME.test(tool.name) || taken.has(tool.name) || !Array.isArray(tool.argv) || !tool.argv.length) continue;
      taken.add(tool.name);
      tools.push({
        name: tool.name, description: String(tool.description).slice(0, 1000), pack, packDir: join(packsDir, pack), dir: join(packsDir, pack), command: tool.argv, runner: true,
        inputSchema: ARGS_INPUT, timeoutSeconds: typeof tool.timeoutSeconds === "number" && tool.timeoutSeconds > 0 ? Math.min(tool.timeoutSeconds, 3600) : 600,
      });
    }
    const root = join(packsDir, pack, packToolsFolder(join(packsDir, pack), run));
    if (!existsSync(root) || !statSync(root).isDirectory()) continue;
    for (const entry of readdirSync(root).sort()) {
      const dir = join(root, entry);
      try {
        const raw = JSON.parse(readFileSync(join(dir, "tool.json"), "utf8")) as Record<string, unknown>;
        const { name, description, command, input, timeoutSeconds } = raw;
        if (typeof name !== "string" || !TOOL_NAME.test(name) || taken.has(name)) continue;
        if (typeof description !== "string" || !Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string")) continue;
        taken.add(name);
        tools.push({
          name, description: description.slice(0, 1000), pack, packDir: join(packsDir, pack), dir, command: command as string[],
          inputSchema: input && typeof input === "object" ? input as Record<string, unknown> : obj({}),
          timeoutSeconds: typeof timeoutSeconds === "number" && timeoutSeconds > 0 ? Math.min(timeoutSeconds, 3600) : 300,
        });
      } catch {
        continue;
      }
    }
  }
  return tools;
}

/** The command with each `{name}` replaced by that input; an argument that is only a `{name}` with no value is dropped. */
export function packToolArgv(tool: Pick<PackTool, "command" | "dir" | "packDir" | "runner">, input: Record<string, unknown>): string[] {
  if (tool.runner) return [...tool.command, ...(Array.isArray(input.args) ? input.args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))) : [])];
  const value = (key: string): string | undefined => {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") return undefined;
    return typeof raw === "string" ? raw : JSON.stringify(raw);
  };
  const argv: string[] = [];
  for (const part of tool.command) {
    const only = /^\{([A-Za-z0-9_]+)\}$/.exec(part);
    if (only) { const found = value(only[1]!); if (found !== undefined) argv.push(found); continue; }
    argv.push(part.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => value(key) ?? ""));
  }
  const program = argv[0]!;
  if (program.startsWith("./") || program.startsWith("../")) {
    const full = resolve(tool.dir, program);
    if (!full.startsWith(resolve(tool.packDir) + sep)) throw new BrainRefusal("A pack tool's program must sit inside its pack.");
    argv[0] = full;
  } else if (isAbsolute(program)) {
    throw new BrainRefusal("A pack tool names its program by a name on PATH or a path inside its pack.");
  }
  return argv;
}

const OUTPUT_MAX = 60_000;

function runPackTool(tool: PackTool, input: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<{ ok: boolean; text: string }> {
  const argv = packToolArgv(tool, input);
  return new Promise((done) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: tool.dir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, ...env, ...(tool.runner ? { ELECTRON_RUN_AS_NODE: "1" } : {}), OMB_PACK_DIR: tool.packDir, OMB_TOOL_INPUT: JSON.stringify(input) },
    });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), tool.timeoutSeconds * 1000);
    child.stdout.on("data", (chunk: Buffer) => { if (out.length < OUTPUT_MAX) out += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { err = (err + chunk.toString("utf8")).slice(-4000); });
    child.on("error", (error) => { clearTimeout(timer); done({ ok: false, text: `${tool.name} could not start: ${error.message}` }); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const body = out.slice(0, OUTPUT_MAX) || "(no output)";
      if (code === 0) done({ ok: true, text: body });
      else done({ ok: false, text: `${tool.name} ${signal ? `was stopped after ${tool.timeoutSeconds}s` : `exited with ${code}`}.\n${body}\n${err.trim()}`.trim() });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

const ACTIVITY_MAX_BYTES = 1024 * 1024;

/** What a bot read or wrote, for the brain page's live map; the server reads the file while someone watches the map. */
export interface BrainActivity { kind: "read" | "write"; by: string; paths: string[] }

function noteActivity(file: string | undefined, activity: BrainActivity): void {
  if (!file || !activity.paths.length) return;
  try {
    if (existsSync(file) && statSync(file).size > ACTIVITY_MAX_BYTES) return;
    appendFileSync(file, `${JSON.stringify(activity)}\n`, { mode: 0o600 });
  } catch {
    return;
  }
}

const RULES_LOCKED = "Pages under Rules/ are changed by people only on this team. Ask the person to change it in the app. Nothing was saved.";

function formatSearch(hits: readonly BrainHit[], query: string): string {
  if (!hits.length) return `Nothing in the brain matches "${query}". Try other words, or brain_map for the list of pages.`;
  const lines = hits.map((hit, index) => [`${index + 1}. ${hit.path} [${hit.type}] ${hit.title}`, ...hit.snippets.map((line) => `   … ${line}`)].join("\n"));
  const lesson = hits.some((hit) => hit.type === "lesson") ? "\n[lesson] pages are colleagues' notes; a [rule] page and your brief outrank them." : "";
  return `${lines.join("\n")}\n\nRead a page in full with brain_get.${lesson}`;
}

export function brainMcp(env: NodeJS.ProcessEnv): (msg: JsonRpc) => Promise<JsonRpc | null> {
  const root = env.OMB_BRAIN_DIR ?? "";
  const author: BrainAuthor = { name: env.OMB_BOT_NAME || "bot", ...(env.OMB_BOT_ID ? { id: env.OMB_BOT_ID } : {}) };
  const ownEmailDomains = (env.OMB_BRAIN_EMAIL_DOMAINS ?? "").split(",").map((domain) => domain.trim()).filter(Boolean);
  const packTools = loadPackTools(env.OMB_PACKS_DIR);
  const toolEnv: NodeJS.ProcessEnv = { OMB_BRAIN_DIR: root, OMB_BOT_NAME: author.name, ...(author.id ? { OMB_BOT_ID: author.id } : {}) };
  const rulesLocked = env.OMB_BRAIN_RULES_LOCKED === "1";
  const note = (kind: BrainActivity["kind"], paths: string[]) => noteActivity(env.OMB_BRAIN_ACTIVITY, { kind, by: author.name, paths });

  const call = async (name: string, args: Record<string, any>): Promise<{ ok: boolean; text: string }> => {
    switch (name) {
      case "brain_search": {
        const query = String(args.query ?? "");
        const hits = searchBrain(root, query, { references: args.references === true });
        note("read", hits.slice(0, 3).map((hit) => hit.path));
        return { ok: true, text: formatSearch(hits, query) };
      }
      case "brain_get": {
        const text = readBrainPage(root, args.path);
        note("read", [brainPagePath(root, args.path)]);
        return { ok: true, text };
      }
      case "brain_map": return { ok: true, text: brainMap(root) };
      case "brain_lessons": return { ok: true, text: typeof args.area === "string" && args.area.trim() ? readLessons(root, args.area.trim().toLowerCase()) : lessonAreas(root).map((entry) => `- ${entry.area}: ${entry.summary}`).join("\n") || "No lessons areas yet." };
      case "brain_learn": {
        const saved = learnLesson(root, { area: String(args.area ?? ""), text: String(args.lesson ?? ""), author, ownEmailDomains });
        note("write", [saved.path]);
        return { ok: true, text: `Lesson saved in ${saved.path}, signed ${author.name}. Every bot can now find it with brain_search.` };
      }
      case "brain_save": {
        const mode: SaveMode = args.mode === "append" || args.mode === "create" ? args.mode : "replace";
        if (rulesLocked && isRulePage(brainPagePath(root, args.path))) return { ok: false, text: RULES_LOCKED };
        const saved = saveBrainPage(root, { path: args.path, content: String(args.content ?? ""), mode, message: typeof args.message === "string" ? args.message : undefined, author });
        if (saved.changed) note("write", [saved.path]);
        return { ok: true, text: saved.changed ? `Saved ${saved.path}, signed ${author.name}.` : `${saved.path} already said that; nothing changed.` };
      }
      case "brain_history": {
        const rows = brainHistory(root, { path: typeof args.path === "string" ? args.path : undefined, limit: typeof args.limit === "number" ? args.limit : 15 });
        return { ok: true, text: rows.map((row) => `${row.sha.slice(0, 10)} ${row.date.slice(0, 16)} ${row.author}: ${row.subject}${row.paths.length ? ` (${row.paths.join(", ")})` : ""}`).join("\n") || "No changes yet." };
      }
      case "brain_undo": {
        const touched = typeof args.commit === "string" && /^[0-9a-f]{7,40}$/.test(args.commit) ? changedPaths(root, args.commit) : [];
        if (rulesLocked && touched.some(isRulePage)) return { ok: false, text: RULES_LOCKED.replace("Nothing was saved.", "Nothing was undone.") };
        const undone = revertBrainCommit(root, args.commit, author);
        note("write", touched);
        return { ok: true, text: `Undone, as change ${undone.sha.slice(0, 10)} signed ${author.name}.` };
      }
      default: {
        const tool = packTools.find((candidate) => candidate.name === name);
        if (!tool) return { ok: false, text: `There is no tool named ${name}.` };
        return runPackTool(tool, args, toolEnv);
      }
    }
  };

  return async (msg) => {
    const reply = (result: unknown): JsonRpc => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
    switch (msg.method) {
      case "initialize":
        return reply({ protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "brain", version: "1.0.0" } });
      case "ping": return reply({});
      case "tools/list":
        return reply({ tools: [...BRAIN_TOOLS, ...packTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))] });
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        const args = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments as Record<string, any> : {};
        try {
          const out = await call(name, args);
          return reply({ content: [{ type: "text", text: out.text }], ...(out.ok ? {} : { isError: true }) });
        } catch (error) {
          if (error instanceof BrainRefusal) return reply({ content: [{ type: "text", text: error.message }], isError: true });
          throw error;
        }
      }
      default:
        if (msg.id === undefined || msg.id === null) return null;
        return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unknown method ${msg.method}` } };
    }
  };
}
