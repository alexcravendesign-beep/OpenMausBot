// In-house: the team brain, a git repository of Markdown pages every bot reads and writes. Every write is one commit
// signed with the writing bot's name, which is the record and the undo: bots may change any page, the rules included.
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, posix } from "node:path";

import { redactSecretsInText } from "../shared/redact.ts";
import { augmentedPath } from "./env-path.ts";

export interface BrainPage {
  path: string;
  type: string;
  title: string;
  summary: string;
  tags: string[];
  always: boolean;
  text: string;
}

export interface BrainHit {
  path: string;
  type: string;
  title: string;
  score: number;
  matched: number;
  snippets: string[];
}

export interface BrainAuthor {
  name: string;
  id?: string;
}

export class BrainRefusal extends Error {}

const EXCLUDED_DIRS = new Set([".git", ".brain", ".obsidian", ".trash", "node_modules", "kit", "Archive"]);
const PAGE_MAX_BYTES = 512 * 1024;
const SAVE_MAX_BYTES = 256 * 1024;
const LESSON_MIN_CHARS = 25;
const LESSONS = "Lessons";
const STOP = new Set("the a an of to and or in on for with is are be as at by from this that it its your you we our".split(" "));
const LESSON_STOP = new Set([...STOP, ..."was were been not no do does did has have had will can so if then than when which who i my me they them their there here".split(" ")]);
const LESSON_LINE = /^- (\d{4}-\d{2}-\d{2}) · (.+?) · (.+)$/;
const SECRET_SHAPES = [
  /\b(password|passwd|passcode|pin|api[ _-]?key|secret|token)\b\s*(is|=|:)\s*\S{4,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  /\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/, /\bAIza[0-9A-Za-z_-]{20,}/, /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bxox[abprs]-[A-Za-z0-9-]{8,}/,
];
const TYPE_BY_PATH: ReadonlyArray<[RegExp, string]> = [
  [/^Skills\/[^/]+\/SKILL\.md$/, "skill"], [/^Skills\//, "reference"], [/(^|\/)(README|MAP|AGENTS)\.md$/, "area"],
  [/^Rules\//, "rule"], [/^Lessons\//, "lesson"], [/^Brands\//, "brand"], [/^Tools\//, "tool"], [/^Procedures\//, "procedure"],
];

const cache = new Map<string, Map<string, { mtimeMs: number; size: number; page: BrainPage }>>();

export function tokens(text: string, stop: ReadonlySet<string> = STOP): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((token) => token.length > 1 && !stop.has(token));
}

export function parseFrontmatter(text: string): { meta: Record<string, string | string[]>; body: string } {
  const meta: Record<string, string | string[]> = {};
  if (!text.startsWith("---")) return { meta, body: text };
  const end = text.indexOf("\n---", 3);
  if (end === -1) return { meta, body: text };
  for (const line of text.slice(3, end).split("\n")) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const value = match[2]!.trim();
    meta[match[1]!] = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1).split(",").map((item) => item.trim()).filter(Boolean) : value;
  }
  return { meta, body: text.slice(end + 4).replace(/^\r?\n/, "") };
}

const hasControl = (value: string): boolean => [...value].some((char) => char.charCodeAt(0) < 32);
const withoutControl = (value: string): string => [...value].map((char) => (char.charCodeAt(0) < 32 && char !== "\n" && char !== "\t" ? " " : char)).join("");

const text = (value: string | string[] | undefined): string => (Array.isArray(value) ? value.join(", ") : value ?? "");

function firstParagraph(body: string): string {
  for (const block of body.split(/\n\s*\n/)) {
    const line = block.trim();
    if (!line || /^[#|>\-*`<_]/.test(line)) continue;
    return line.replace(/\s+/g, " ").slice(0, 180);
  }
  return "";
}

export function pageFromText(path: string, raw: string): BrainPage {
  const { meta, body } = parseFrontmatter(raw);
  const heading = /^# (.+)$/m.exec(body)?.[1];
  const tags = Array.isArray(meta.tags) ? meta.tags : text(meta.tags).split(",").map((tag) => tag.trim()).filter(Boolean);
  return {
    path,
    type: text(meta.type) || TYPE_BY_PATH.find(([pattern]) => pattern.test(path))?.[1] || "fact",
    title: (text(meta.title) || text(meta.name) || heading || path.split("/").pop()!).trim(),
    summary: (text(meta.summary) || text(meta.description) || firstParagraph(body)).trim(),
    tags,
    always: text(meta.always).toLowerCase() === "true",
    text: body,
  };
}

/** A page path inside the brain: relative, forward slashes, Markdown, never inside .git or another excluded folder, never through a link. */
export function brainPagePath(root: string, path: unknown): string {
  if (typeof path !== "string") throw new BrainRefusal("Give the page's path, for example Rules/hard-rules.md.");
  const clean = path.trim().replace(/^\.\//, "");
  const parts = clean.split("/");
  if (!clean || clean.length > 300 || clean.startsWith("/") || clean.includes("\\") || hasControl(clean) || !clean.endsWith(".md")
    || parts.some((part) => !part || part === "." || part === ".." || part.startsWith(".")) || EXCLUDED_DIRS.has(parts[0]!)) {
    throw new BrainRefusal(`"${clean.slice(0, 120)}" is not a brain page path. Use a relative path ending in .md, for example Lessons/general.md.`);
  }
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new BrainRefusal(`${clean} goes through a link, which the brain does not follow.`);
  }
  return clean;
}

function walk(root: string, dir = "", out: string[] = []): string[] {
  let entries;
  try { entries = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.name.startsWith(".") && entry.name !== ".") continue;
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (!(dir === "" && EXCLUDED_DIRS.has(entry.name)) && entry.name !== "node_modules") walk(root, path, out); }
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(path);
  }
  return out;
}

export function brainPages(root: string): BrainPage[] {
  const known = cache.get(root) ?? new Map();
  const next = new Map<string, { mtimeMs: number; size: number; page: BrainPage }>();
  for (const path of walk(root).sort()) {
    let stat;
    try { stat = statSync(join(root, path)); } catch { continue; }
    if (stat.size > PAGE_MAX_BYTES) continue;
    const hit = known.get(path);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) { next.set(path, hit); continue; }
    try { next.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, page: pageFromText(path, readFileSync(join(root, path), "utf8")) }); } catch { continue; }
  }
  cache.set(root, next);
  return [...next.values()].map((entry) => entry.page);
}

function fieldTokens(page: BrainPage): string[] {
  const head = [...Array(3).fill(page.title), ...Array(2).fill(page.tags.join(" ")), ...Array(2).fill(page.summary)].join(" ");
  return [...tokens(page.path.replace(/\.md$/, "")), ...tokens(head), ...tokens(page.text)];
}

export function snippets(body: string, query: string, most = 1): string[] {
  const wanted = new Set(tokens(query));
  const scored: Array<[number, number, string]> = [];
  body.split("\n").forEach((line, index) => {
    const plain = line.trim().replace(/\s+/g, " ");
    if (!plain || /^(#|\||```|---|<!--)/.test(plain)) return;
    const hits = new Set(tokens(plain).filter((token) => wanted.has(token))).size;
    if (hits) scored.push([hits, index, plain]);
  });
  scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  return scored.length ? scored.slice(0, most).map(([, , line]) => line.slice(0, 300)) : [body.trim().replace(/\s+/g, " ").slice(0, 160)];
}

function lessonWeight(page: BrainPage): number {
  if (page.type !== "lesson") return 1;
  return /^- \d{4}-\d\d-\d\d /m.test(page.text) ? 0.85 : 0.3;
}

/** BM25 over title, tags and summary (weighted by repetition) and the body; a lesson ranks under a rule that matches as well. */
export function searchBrain(root: string, query: string, options: { limit?: number; references?: boolean } = {}): BrainHit[] {
  const wanted = [...new Set(tokens(query))];
  if (!wanted.length) return [];
  const pages = brainPages(root).filter((page) => options.references || !/^Skills\/[^/]+\/(?!SKILL\.md$)/.test(page.path));
  const docs = pages.map(fieldTokens);
  const avgdl = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const doc of docs) for (const token of new Set(doc)) df.set(token, (df.get(token) ?? 0) + 1);
  const k1 = 1.5, b = 0.75;
  const hits: BrainHit[] = [];
  docs.forEach((doc, index) => {
    const tf = new Map<string, number>();
    for (const token of doc) tf.set(token, (tf.get(token) ?? 0) + 1);
    let score = 0, matched = 0;
    for (const token of wanted) {
      const f = tf.get(token);
      if (!f) continue;
      matched += 1;
      const n = df.get(token) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * doc.length / avgdl));
    }
    if (score <= 0) return;
    const page = pages[index]!;
    hits.push({ path: page.path, type: page.type, title: page.title, score: score * lessonWeight(page), matched, snippets: snippets(page.text, query, page.type === "lesson" ? 3 : 1) });
  });
  return hits.sort((x, y) => y.score - x.score).slice(0, options.limit ?? 8);
}

export function readBrainPage(root: string, path: unknown): string {
  const clean = brainPagePath(root, path);
  const full = join(root, clean);
  if (!existsSync(full)) {
    const near = searchBrain(root, clean.replace(/\.md$/, "").replace(/[/_-]/g, " "), { limit: 3 }).map((hit) => hit.path);
    throw new BrainRefusal(`There is no page at ${clean}.${near.length ? ` Close matches: ${near.join(", ")}.` : ""}`);
  }
  return readFileSync(full, "utf8");
}

/** MAP.md when the brain has one, else every page by folder with its summary. */
export interface BrainGraph {
  pages: Array<Pick<BrainPage, "path" | "type" | "title" | "summary" | "tags" | "always">>;
  links: Array<{ from: string; to: string }>;
}

const PAGE_LINK = /\[\[([^\]|#\n]+)[^\]\n]*\]\]|\]\(([^)\s#]+\.md)(?:#[^)\s]*)?\)/g;
const PAGE_MENTION = /(?<![\p{L}\p{N}_./-])([\p{L}\p{N}_][\p{L}\p{N}_ ./-]*?\.md)\b/gu;

/** Obsidian resolves a [[wikilink]] by path, or by file name when that name is unique. */
export function brainGraph(root: string): BrainGraph {
  const pages = brainPages(root);
  const byPath = new Map(pages.map((page) => [page.path.toLowerCase(), page.path]));
  const byName = new Map<string, string | null>();
  for (const page of pages) {
    const name = posix.basename(page.path.toLowerCase(), ".md");
    byName.set(name, byName.has(name) ? null : page.path);
  }
  const resolve = (from: string, wiki: string | undefined, file: string | undefined): string | null => {
    let raw = (wiki ?? file ?? "").trim();
    try { raw = decodeURIComponent(raw); } catch { /* kept as written */ }
    const lower = raw.toLowerCase().replace(/^\.\//, "");
    const asPage = lower.endsWith(".md") ? lower : `${lower}.md`;
    if (file) {
      if (/^[a-z][a-z0-9+.-]*:/.test(lower)) return null;
      return byPath.get(posix.normalize(posix.join(posix.dirname(from.toLowerCase()), lower))) ?? byPath.get(posix.normalize(lower).replace(/^\/+/, "")) ?? null;
    }
    return byPath.get(posix.normalize(asPage).replace(/^\/+/, "")) ?? byName.get(posix.basename(asPage, ".md")) ?? null;
  };
  const links = new Map<string, { from: string; to: string }>();
  for (const page of pages) {
    for (const match of page.text.matchAll(PAGE_LINK)) {
      const to = resolve(page.path, match[1], match[2]);
      if (to && to !== page.path) links.set(`${page.path}\n${to}`, { from: page.path, to });
    }
    for (const match of page.text.matchAll(PAGE_MENTION)) {
      const to = byPath.get(match[1]!.toLowerCase());
      if (to && to !== page.path) links.set(`${page.path}\n${to}`, { from: page.path, to });
    }
  }
  return { pages: pages.map(({ path, type, title, summary, tags, always }) => ({ path, type, title, summary, tags, always })), links: [...links.values()] };
}

export function brainMap(root: string, maxBytes = 16_000): string {
  const map = join(root, "MAP.md");
  if (existsSync(map)) return readFileSync(map, "utf8").slice(0, maxBytes);
  const lines = brainPages(root).filter((page) => page.type !== "reference").map((page) => `- ${page.path}: ${page.title}${page.summary ? ` — ${page.summary}` : ""}`);
  return `# Brain map\n\n${lines.join("\n")}`.slice(0, maxBytes);
}

export const BRAIN_RULES_MAX_BYTES = 12_000;

/** The pages loaded into every bot's prompt: `only` when given, else Rules/hard-rules.md and every page marked `always: true`. */
export function brainRules(root: string, options: { only?: readonly string[]; maxBytes?: number } = {}): { paths: string[]; text: string; bytes: number; cut: boolean } {
  const maxBytes = options.maxBytes ?? BRAIN_RULES_MAX_BYTES;
  const pages = brainPages(root);
  const chosen = options.only ? pages.filter((page) => options.only!.includes(page.path)) : pages.filter((page) => page.always || page.path === "Rules/hard-rules.md");
  const full = chosen.map((page) => `## ${page.title} (${page.path})\n${page.text.trim()}`).join("\n\n");
  const bytes = Buffer.byteLength(full), cut = bytes > maxBytes;
  return { paths: chosen.map((page) => page.path), bytes, cut, text: cut ? `${Buffer.from(full).subarray(0, maxBytes).toString("utf8")}\n…(cut: read the full page with brain_get)` : full };
}

export const isRulePage = (path: string): boolean => /^rules\//i.test(path);

/** Whether someone else's save holds the brain's write lock, and since when. */
export function brainLock(root: string): { held: boolean; since: string | null } {
  try { return { held: true, since: statSync(join(root, ".git", "omb-brain.lock")).mtime.toISOString() }; } catch { return { held: false, since: null }; }
}

export function changedPaths(root: string, sha: string): string[] {
  const result = git(root, ["show", "--no-renames", "--name-only", "--format=", sha]);
  return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
}

export function lessonAreas(root: string): Array<{ area: string; summary: string }> {
  return brainPages(root).filter((page) => /^Lessons\/[^/]+\.md$/.test(page.path) && !/\/README\.md$/i.test(page.path))
    .map((page) => ({ area: page.path.slice(LESSONS.length + 1, -3), summary: page.summary }));
}

export function readLessons(root: string, area: string): string {
  const known = lessonAreas(root).map((entry) => entry.area);
  if (!known.includes(area)) throw new BrainRefusal(`"${area}" is not a lessons area. Areas: ${known.join(", ") || "none yet"}.`);
  return readFileSync(join(root, LESSONS, `${area}.md`), "utf8");
}

function secretProblem(value: string): string | null {
  if (redactSecretsInText(value) !== value || SECRET_SHAPES.some((pattern) => pattern.test(value))) {
    return "This looks like it contains a key, password, token or PIN. The brain never holds those; keep them in the app's saved logins. Nothing was saved.";
  }
  return null;
}

function lessonWords(value: string): Set<string> {
  return new Set(tokens(value, LESSON_STOP).filter((word) => word.length > 2));
}

function tooClose(fresh: string, old: string): boolean {
  const a = lessonWords(fresh), b = lessonWords(old);
  if (a.size < 4 || b.size < 4) return false;
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared / new Set([...a, ...b]).size >= 0.6 || shared / Math.min(a.size, b.size) >= 0.85;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  // A Finder-launched macOS app and a sealed fixture start with no git on PATH; macOS and Linux ship it in /usr/bin.
  const path = [augmentedPath(), "/usr/bin", "/bin"].filter(Boolean).join(delimiter);
  return { ...env, PATH: path, GIT_TERMINAL_PROMPT: "0", GIT_COMMITTER_NAME: "OpenMausBot brain", GIT_COMMITTER_EMAIL: "brain@openmausbot.local" };
}

export function git(root: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string } = {}): SpawnSyncReturns<string> {
  return spawnSync("git", ["-c", "core.quotePath=false", "-c", "commit.gpgSign=false", "--literal-pathspecs", ...args], {
    cwd: root, encoding: "utf8", env: { ...gitEnv(), ...options.env }, timeout: options.timeoutMs ?? 20_000, input: options.input, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
}

export interface GitResult { status: number | null; stdout: string; stderr: string; error?: Error }

/** git without blocking the server's event loop, for steps that reach a remote. */
export function gitAsync(root: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", "core.quotePath=false", "-c", "commit.gpgSign=false", "--literal-pathspecs", ...args], {
      cwd: root, env: { ...gitEnv(), ...options.env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let stdout = "", stderr = "", error: Error | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { if (stdout.length < 16 * 1024 * 1024) stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < 1024 * 1024) stderr += chunk; });
    const timer = setTimeout(() => { error = new Error(`git ${args[0]} timed out`); child.kill("SIGTERM"); }, options.timeoutMs ?? 20_000);
    child.on("error", (spawnError) => { error = spawnError; });
    child.on("close", (code) => { clearTimeout(timer); resolve({ status: error ? null : code, stdout, stderr, ...(error ? { error } : {}) }); });
  });
}

function gitOk(root: string, args: readonly string[]): string {
  const result = git(root, args);
  if (result.status !== 0) throw new BrainRefusal(`The brain's git step failed (${args[0]}): ${(result.stderr || result.error?.message || "").trim().slice(0, 300)}`);
  return result.stdout;
}

export function authorLine(author: BrainAuthor): string {
  const name = author.name.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 60) || "person";
  const local = (author.id ?? name).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "person";
  return `${name} <${local}@bots.openmausbot.local>`;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** One writer at a time across the server and every bot's brain tools; a lock older than six minutes (longer than a sync's fetch and push) is a crashed writer's. */
export function withBrainLock<T>(root: string, run: () => T): T {
  const lock = join(root, ".git", "omb-brain.lock");
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { mkdirSync(lock); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) { rmSync(lock, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > deadline) throw new BrainRefusal("Another save to the brain is still running. Try again in a moment.");
      sleep(100);
    }
  }
  try { return run(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

/** withBrainLock for the server: it waits on the event loop, never by blocking it. `run` is synchronous, so the lock is
 * never held across a yield to the event loop, where the server's own withBrainLock would wait for it by blocking. */
export async function withBrainLockAsync<T>(root: string, run: () => T): Promise<T> {
  const lock = join(root, ".git", "omb-brain.lock");
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { mkdirSync(lock); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) { rmSync(lock, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > deadline) throw new BrainRefusal("Another save to the brain is still running. Try again in a moment.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  try { return run(); } finally { rmSync(lock, { recursive: true, force: true }); }
}

const SCAFFOLD: Record<string, string> = {
  ".gitignore": [".brain/", "*.key", ".obsidian/", ".trash/", "*.tmp", ""].join("\n"),
  "MAP.md": "---\ntype: area\ntitle: Brain map\nsummary: where everything in the team brain lives\n---\n# Brain map\n\n- Rules/hard-rules.md: the team's standing rules, loaded into every bot on every turn.\n- Lessons/: what bots learnt doing the work, one dated, signed line each.\n",
  "Rules/hard-rules.md": "---\ntype: rule\ntitle: Hard rules\nsummary: the team's standing rules; they load into every bot on every turn\nalways: true\n---\n# Hard rules\n\nThese load into every bot on every turn. Any bot changes them when the owner says so; each change is a commit with the bot's name.\n",
  "Lessons/general.md": "---\ntype: lesson\ntitle: Lessons: general\nsummary: anything that fits no other area\n---\n# Lessons: general\n\nWhat bots learnt doing the work. One line each, dated and signed. A lesson is a colleague's note; a rule outranks it.\n",
};

/** Makes `root` a brain: a git repository on `main` with a map, the hard rules and a lessons page, unless it is one already. */
export function isBrainScaffold(path: string, content: string): boolean {
  return Object.hasOwn(SCAFFOLD, path) && SCAFFOLD[path] === content;
}

export function ensureBrain(root: string): { created: boolean } {
  mkdirSync(root, { recursive: true });
  if (existsSync(join(root, ".git"))) return { created: false };
  gitOk(root, ["init", "-q", "-b", "main"]);
  for (const [path, body] of Object.entries(SCAFFOLD)) {
    const full = join(root, path);
    if (existsSync(full)) continue;
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  gitOk(root, ["add", "-A"]);
  gitOk(root, ["commit", "-q", "--no-verify", "--author", authorLine({ name: "OpenMausBot" }), "-m", "brain: start"]);
  return { created: true };
}

/** Commits exactly `paths`; false when they did not change. */
export function commitPaths(root: string, paths: readonly string[], author: BrainAuthor, message: string): boolean {
  gitOk(root, ["add", "-A", "--", ...paths]);
  if (git(root, ["diff", "--cached", "--quiet", "--", ...paths]).status === 0) return false;
  gitOk(root, ["commit", "-q", "--no-verify", "--author", authorLine(author), "-m", withoutControl(message).slice(0, 400), "--", ...paths]);
  return true;
}

const today = () => new Date().toISOString().slice(0, 10);

export interface LearnInput { area: string; text: string; author: BrainAuthor; ownEmailDomains?: readonly string[] }

export function learnLesson(root: string, input: LearnInput): { path: string; line: string } {
  const area = input.area.trim().toLowerCase();
  const lesson = input.text.split(/\s+/).join(" ").trim();
  const areas = lessonAreas(root).map((entry) => entry.area);
  if (!areas.includes(area)) throw new BrainRefusal(`"${area}" is not a lessons area. Nothing was saved. Use one of: ${areas.join(", ")}.`);
  if (lesson.length < LESSON_MIN_CHARS) throw new BrainRefusal("That is too short to help anyone. Say what happened and what to do about it. Nothing was saved.");
  if (/^(#|---)/.test(lesson)) throw new BrainRefusal("Plain text only. Nothing was saved.");
  const secret = secretProblem(lesson);
  if (secret) throw new BrainRefusal(secret);
  const own = (input.ownEmailDomains ?? []).map((domain) => domain.toLowerCase());
  for (const match of lesson.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
    if (!own.some((domain) => match[1]!.toLowerCase().endsWith(domain))) {
      throw new BrainRefusal("This contains an outside email address. Customers' and contacts' details do not go in the brain; describe the person by role. Nothing was saved.");
    }
  }
  for (const page of brainPages(root).filter((entry) => entry.path.startsWith(`${LESSONS}/`))) {
    for (const line of page.text.split("\n")) {
      const old = LESSON_LINE.exec(line);
      if (old && tooClose(lesson, old[3]!)) throw new BrainRefusal(`Already known. Nothing was saved. On record (${page.path}, ${old[1]}, ${old[2]}): ${old[3]}`);
    }
  }
  const path = `${LESSONS}/${area}.md`;
  const who = input.author.name.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 60) || "person";
  const line = `- ${today()} · ${who} · ${lesson}`;
  return withBrainLock(root, () => {
    const full = join(root, path);
    const before = readFileSync(full, "utf8");
    writeFileSync(full, `${before}${before.endsWith("\n") ? "" : "\n"}${line}\n`);
    commitPaths(root, [path], input.author, `lesson(${area}): ${lesson.slice(0, 64)}`);
    return { path, line };
  });
}

export type SaveMode = "replace" | "append" | "create";

export function saveBrainPage(root: string, input: { path: unknown; content: string; mode?: SaveMode; message?: string; author: BrainAuthor }): { path: string; changed: boolean } {
  const path = brainPagePath(root, input.path);
  const mode = input.mode ?? "replace";
  if (typeof input.content !== "string" || !input.content.trim()) throw new BrainRefusal("Give the page's content. Nothing was saved.");
  if (Buffer.byteLength(input.content) > SAVE_MAX_BYTES) throw new BrainRefusal(`A page holds at most ${SAVE_MAX_BYTES / 1024} KB. Split it. Nothing was saved.`);
  const secret = secretProblem(input.content);
  if (secret) throw new BrainRefusal(secret);
  return withBrainLock(root, () => {
    const full = join(root, path);
    const exists = existsSync(full);
    if (mode === "create" && exists) throw new BrainRefusal(`${path} already exists. Read it with brain_get and save with mode "replace" or "append". Nothing was saved.`);
    if (mode === "append" && !exists) throw new BrainRefusal(`There is no page at ${path} to add to. Nothing was saved.`);
    mkdirSync(dirname(full), { recursive: true });
    const before = exists ? readFileSync(full, "utf8") : "";
    const after = mode === "append" ? `${before}${before.endsWith("\n") ? "" : "\n"}${input.content.replace(/\n*$/, "\n")}` : input.content.replace(/\n*$/, "\n");
    writeFileSync(full, after);
    const changed = commitPaths(root, [path], input.author, input.message?.trim() || `brain: ${exists ? "update" : "add"} ${path}`);
    return { path, changed };
  });
}

export interface BrainCommit { sha: string; author: string; date: string; subject: string; paths: string[] }

export function brainHistory(root: string, options: { path?: string; limit?: number } = {}): BrainCommit[] {
  const args = ["log", `-n${Math.min(Math.max(options.limit ?? 20, 1), 200)}`, "--name-only", "--format=%x1e%H%x1f%an%x1f%aI%x1f%s"];
  if (options.path) args.push("--", brainPagePath(root, options.path));
  const result = git(root, args);
  if (result.status !== 0) return [];
  return result.stdout.split("\x1e").filter((chunk) => chunk.trim()).map((chunk) => {
    const [head, ...files] = chunk.split("\n");
    const [sha, author, date, subject] = head!.split("\x1f");
    return { sha: sha!, author: author!, date: date!, subject: subject ?? "", paths: files.filter(Boolean) };
  });
}

/** Undoes one commit with a new commit signed by `author`; the history keeps both. */
export function revertBrainCommit(root: string, sha: unknown, author: BrainAuthor): { sha: string } {
  if (typeof sha !== "string" || !/^[0-9a-f]{7,40}$/.test(sha)) throw new BrainRefusal("Give the commit's id from the brain's history.");
  return withBrainLock(root, () => {
    const full = gitOk(root, ["rev-parse", "--verify", `${sha}^{commit}`]).trim();
    if (git(root, ["diff", "--cached", "--quiet"]).status !== 0) throw new BrainRefusal("The brain folder has staged changes that were never committed. Commit or unstage them, then undo again.");
    const result = git(root, ["revert", "--no-edit", "--no-commit", full]);
    if (result.status !== 0) {
      git(root, ["revert", "--abort"]);
      throw new BrainRefusal("That change could not be undone cleanly: later changes touch the same lines. Edit the page instead.");
    }
    const subject = gitOk(root, ["log", "-1", "--format=%s", full]).trim();
    gitOk(root, ["commit", "-q", "--no-verify", "--author", authorLine(author), "-m", `revert: ${subject.slice(0, 200)}`]);
    return { sha: gitOk(root, ["rev-parse", "HEAD"]).trim() };
  });
}

/** The passages a turn's message matches well enough to put in front of it: pages that match two or more of its words. */
export function brainRecall(root: string, message: string, options: { limit?: number; minScore?: number } = {}): BrainHit[] {
  const query = message.slice(0, 600);
  const wanted = new Set(tokens(query)).size;
  if (wanted < 2) return [];
  return searchBrain(root, query, { limit: 12 }).filter((hit) => hit.type !== "area" && hit.matched >= 2 && hit.score >= (options.minScore ?? 3)).slice(0, options.limit ?? 3);
}
