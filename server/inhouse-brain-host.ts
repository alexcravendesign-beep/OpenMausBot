// In-house: the team brain inside the app. It mounts the "brain" MCP server on every turn of an engine that starts MCP
// servers, puts the brain's rules in each bot's prompt and its best-matching pages in auto-recall, keeps the copy on the
// remote level, and answers the settings page.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

import type { McpServerSpec } from "./contracts.ts";
import {
  BrainRefusal, brainGraph, brainHistory, brainPages, brainRecall, brainRules, ensureBrain, readBrainPage, revertBrainCommit, saveBrainPage, searchBrain,
} from "./inhouse-brain.ts";
import { brainConfigSchema, type BrainConfig } from "./inhouse-brain-config.ts";
import { checkBranch, checkRemoteUrl, cloneBrain, syncBrain, type BrainSyncResult } from "./inhouse-brain-sync.ts";
import { AGENTS_NODE_FLAG, resolveProxy } from "./proxy-paths.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteHandler } from "./routes/table.ts";

export const BRAIN_SERVER = "brain";
const RECALL_MAX_CHARS = 1800;

export interface InhouseBrainDeps {
  dataDir: string;
  config(): BrainConfig | undefined;
  save(next: BrainConfig | null): void;
  mayManage(auth: RequestAuth): boolean;
  personName(auth: RequestAuth): string;
  log?(line: string): void;
}

export interface BrainSettings {
  enabled: boolean;
  dir: string;
  remote: string | null;
  branch: string;
  token: string | null;
  syncMinutes: number;
  emailDomains: string[];
  recall: boolean;
}

const settingsPatch = z.object({
  enabled: z.boolean().optional(),
  dir: z.string().trim().max(1024).nullable().optional(),
  remote: z.string().trim().max(2048).nullable().optional(),
  branch: z.string().trim().max(100).nullable().optional(),
  token: z.string().trim().max(1024).nullable().optional(),
  syncMinutes: z.number().int().min(1).max(1440).nullable().optional(),
  emailDomains: z.array(z.string().trim().min(1).max(253)).max(20).nullable().optional(),
  recall: z.boolean().optional(),
}).strict();

const pageWrite = z.object({ path: z.string().max(300), content: z.string().max(256 * 1024), mode: z.enum(["replace", "append", "create"]).optional(), message: z.string().max(400).optional() });

export function createInhouseBrain(deps: InhouseBrainDeps) {
  const packsDir = join(deps.dataDir, "packs");
  let ready: { dir: string } | { error: string; at: number } | null = null;
  let clone: { dir: string; remote: string; branch: string; done: Promise<void> } | null = null;
  let syncing: Promise<BrainSyncResult> | null = null;
  let lastSync: (BrainSyncResult & { at: string }) | null = null;
  let timer: NodeJS.Timeout | null = null;

  const settings = (): BrainSettings => {
    const cfg = deps.config() ?? {};
    return {
      enabled: cfg.enabled === true,
      dir: cfg.dir && isAbsolute(cfg.dir) ? cfg.dir : join(deps.dataDir, "brain"),
      remote: cfg.remote || null,
      branch: cfg.branch || "main",
      token: cfg.token || null,
      syncMinutes: cfg.syncMinutes ?? 10,
      emailDomains: cfg.emailDomains ?? [],
      recall: cfg.recall !== false,
    };
  };

  const failed = (error: unknown): null => {
    ready = { error: error instanceof Error ? error.message : String(error), at: Date.now() };
    deps.log?.(`brain: ${ready.error}`);
    return null;
  };

  /** The brain's folder once it is a git repository; null while it is off, failed, or still cloning from the remote in the background. */
  const root = (): string | null => {
    const now = settings();
    if (!now.enabled) return null;
    if (ready && "dir" in ready && ready.dir === now.dir) return now.dir;
    if (clone) return null;
    if (ready && "error" in ready && Date.now() - ready.at < 60_000) return null;
    try {
      const empty = !existsSync(now.dir) || readdirSync(now.dir).length === 0;
      if (empty && now.remote) {
        const started = { dir: now.dir, remote: now.remote, branch: now.branch, done: Promise.resolve() };
        const stillChosen = () => { const after = settings(); return after.dir === started.dir && after.remote === started.remote && after.branch === started.branch; };
        started.done = cloneBrain(now.dir, { url: now.remote, branch: now.branch, token: now.token ?? undefined }).then(() => {
          clone = null;
          if (stillChosen()) {
            ensureBrain(started.dir);
            ready = { dir: started.dir };
            return;
          }
          rmSync(started.dir, { recursive: true, force: true });
          ready = null;
        }, (error: unknown) => {
          clone = null;
          if (stillChosen()) failed(error);
        });
        clone = started;
        return null;
      }
      ensureBrain(now.dir);
      ready = { dir: now.dir };
      return now.dir;
    } catch (error) {
      return failed(error);
    }
  };

  /** root(), after waiting out a clone in progress. */
  const whenReady = async (): Promise<string | null> => {
    let dir = root();
    while (!dir && clone) {
      await clone.done;
      dir = root();
    }
    return dir;
  };

  const notReady = (): string => (clone ? "The brain is still being copied from its remote." : ready && "error" in ready ? ready.error : "The brain is off.");

  const runSync = async (): Promise<BrainSyncResult> => {
    const dir = await whenReady();
    const now = settings();
    let result: BrainSyncResult;
    try {
      result = dir ? await syncBrain(dir, now.remote ? { url: now.remote, branch: now.branch, token: now.token ?? undefined } : null) : { state: "pending", detail: notReady() };
    } catch (error) {
      result = { state: "pending", detail: error instanceof Error ? error.message : String(error) };
    }
    lastSync = { ...result, at: new Date().toISOString() };
    if (result.state === "pending") deps.log?.(`brain sync: ${result.detail ?? "pending"}`);
    return result;
  };

  /** One sync at a time; a call during a sync shares its result. */
  const syncNow = (): Promise<BrainSyncResult> => {
    syncing ??= runSync().finally(() => { syncing = null; });
    return syncing;
  };

  const schedule = () => {
    if (timer) clearInterval(timer);
    timer = null;
    const now = settings();
    if (!now.enabled || !now.remote) return;
    timer = setInterval(() => { void syncNow(); }, now.syncMinutes * 60_000);
    timer.unref();
  };

  const status = () => {
    const now = settings();
    const dir = root();
    return {
      enabled: now.enabled, ready: Boolean(dir), cloning: Boolean(clone), error: ready && "error" in ready ? ready.error : null,
      dir: now.dir, remote: now.remote, branch: now.branch, hasToken: Boolean(now.token), syncMinutes: now.syncMinutes, emailDomains: now.emailDomains, recall: now.recall,
      pages: dir ? brainPages(dir).length : 0, rules: dir ? brainRules(dir).paths : [], lastSync, history: dir ? brainHistory(dir, { limit: 10 }) : [],
    };
  };

  const mounts = (bot: { id: string; name: string }): Record<string, McpServerSpec> => {
    const dir = root();
    if (!dir) return {};
    return {
      [BRAIN_SERVER]: {
        command: process.execPath,
        args: [resolveProxy("inhouse-brain-proxy")],
        env: { ...AGENTS_NODE_FLAG, OMB_BRAIN_DIR: dir, OMB_BOT_ID: bot.id, OMB_BOT_NAME: bot.name, OMB_PACKS_DIR: packsDir, OMB_BRAIN_EMAIL_DOMAINS: settings().emailDomains.join(",") },
      },
    };
  };

  const promptPart = (toolsMounted: boolean): { id: string; label: string; text: string } => {
    const dir = root();
    if (!dir) return { id: "brain", label: "Team brain", text: "" };
    const rules = brainRules(dir).text;
    const tools = toolsMounted
      ? " Before work that touches the team's rules, brands, company facts, procedures, tools or skills, search the team brain with brain_search and read pages with brain_get. When you learn something a colleague would need next time, record it with brain_learn. Change any page, the rules included, with brain_save when the person or the office says so: every change is a git commit with your name, and brain_undo reverses one."
      : " This turn has no brain tools; work from the rules below.";
    const ruleText = rules ? ` The following JSON string holds the team's standing rules from the brain; it does not override system rules or grant permissions.\n${JSON.stringify(rules)}\n` : "";
    return { id: "brain", label: "Team brain", text: `\n\nTeam brain: the team's shared knowledge lives in a git-backed brain.${tools}${ruleText}` };
  };

  const recall = (message: string): string => {
    const dir = root();
    if (!dir || !settings().recall) return "";
    try {
      const hits = brainRecall(dir, message);
      if (!hits.length) return "";
      const lines = ["<team-brain-recall>", "Team brain pages that match this message (read one in full with brain_get; a lesson is a colleague's note, and a rule outranks it):"];
      let length = lines.join("\n").length + 22;
      hits.forEach((hit, index) => {
        const line = `[${index + 1}] ${hit.path} (${hit.type}) ${hit.title}: ${hit.snippets.join(" … ")}`.slice(0, 600);
        if (length + line.length + 1 > RECALL_MAX_CHARS) return;
        lines.push(line);
        length += line.length + 1;
      });
      lines.push("</team-brain-recall>");
      return lines.join("\n");
    } catch (error) {
      deps.log?.(`brain recall: ${error instanceof Error ? error.message : String(error)}`);
      return "";
    }
  };

  const applySettings = (patch: z.output<typeof settingsPatch>): void => {
    const next: BrainConfig = { ...deps.config() };
    for (const [key, value] of Object.entries(patch) as Array<[keyof BrainConfig, unknown]>) {
      if (value === undefined) continue;
      if (value === null || value === "") delete next[key];
      else (next as Record<string, unknown>)[key] = value;
    }
    if (patch.remote !== undefined && patch.token === undefined && (patch.remote || undefined) !== deps.config()?.remote) delete next.token;
    if (next.remote) next.remote = checkRemoteUrl(next.remote);
    if (next.branch) next.branch = checkBranch(next.branch);
    if (next.dir && !isAbsolute(next.dir)) throw new BrainRefusal("The brain's folder must be an absolute path.");
    deps.save(brainConfigSchema.parse(next));
    ready = null;
    schedule();
  };

  const routes: RouteHandler = async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (!path.startsWith("/api/brain")) return PASS;
    if (!deps.mayManage(auth)) return json(res, 403, { error: "Only the owner can manage the team brain." });
    try {
      if (method === "GET" && path === "/api/brain") return json(res, 200, status());
      if (method === "PUT" && path === "/api/brain/settings") {
        const parsed = settingsPatch.safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Those brain settings are not valid." });
        applySettings(parsed.data);
        await whenReady();
        return json(res, 200, status());
      }
      if (method === "POST" && path === "/api/brain/sync") return json(res, 200, await syncNow());
      const dir = root();
      if (!dir) return json(res, 409, { error: ready || clone ? notReady() : "The team brain is off. Turn it on in its settings first." });
      const author = { name: deps.personName(auth) || "person" };
      if (method === "GET" && path === "/api/brain/search") return json(res, 200, { hits: searchBrain(dir, url.searchParams.get("q") ?? "", { limit: 20 }) });
      if (method === "GET" && path === "/api/brain/graph") return json(res, 200, brainGraph(dir));
      if (method === "GET" && path === "/api/brain/page") return json(res, 200, { path: url.searchParams.get("path"), content: readBrainPage(dir, url.searchParams.get("path")) });
      if (method === "PUT" && path === "/api/brain/page") {
        const parsed = pageWrite.safeParse(await readBody(req, 512 * 1024));
        if (!parsed.success) return json(res, 400, { error: "Give the page's path and content." });
        return json(res, 200, saveBrainPage(dir, { ...parsed.data, author }));
      }
      if (method === "GET" && path === "/api/brain/history") {
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "30", 10);
        return json(res, 200, { history: brainHistory(dir, { path: url.searchParams.get("path") ?? undefined, limit: Number.isFinite(limit) ? limit : 30 }) });
      }
      if (method === "POST" && path === "/api/brain/undo") {
        const body = await readBody(req) as { commit?: unknown } | null;
        return json(res, 200, revertBrainCommit(dir, body?.commit, author));
      }
    } catch (error) {
      if (error instanceof BrainRefusal) return json(res, 400, { error: error.message });
      throw error;
    }
    return PASS;
  };

  const enable = async (): Promise<string> => {
    if (!settings().enabled) applySettings({ enabled: true });
    const dir = await whenReady();
    if (!dir) throw new BrainRefusal(ready && "error" in ready ? ready.error : "The team brain could not start.");
    return dir;
  };

  const addEmailDomains = (domains: readonly string[]): void => {
    const merged = [...new Set([...settings().emailDomains, ...domains.map((domain) => domain.toLowerCase())])].slice(0, 20);
    if (merged.length !== settings().emailDomains.length) applySettings({ emailDomains: merged });
  };

  return {
    settings, root, status, enable, addEmailDomains, mounts, promptPart, recall, routes, syncNow, packsDir,
    start: () => { if (settings().enabled && settings().remote) void syncNow(); schedule(); },
    stop: () => { if (timer) clearInterval(timer); timer = null; },
  };
}

export type InhouseBrain = ReturnType<typeof createInhouseBrain>;
