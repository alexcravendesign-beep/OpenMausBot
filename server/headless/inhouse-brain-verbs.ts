import { EXIT, flag, HeadlessError, usageError } from "./args.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";
import { confirmPlan } from "./fleet.ts";

type Rec = Record<string, any>;

const done = (result: unknown, human: string[]): VerbOutcome => ({ result, exitCode: EXIT.done, human });
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

function tokenFrom(ctx: VerbContext): string | undefined {
  const name = flag(ctx.flags, "token-env");
  if (!name) return undefined;
  const value = ctx.env[name]?.trim();
  if (!value) throw usageError(`${name} is empty in this shell`);
  return value;
}

function positional(ctx: VerbContext, what: string): string {
  const value = ctx.positionals[0]?.trim();
  if (!value) throw usageError(`give the ${what}`, `run openmausbot help ${ctx.verb}`);
  return value;
}

export async function brainVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const client = await ctx.client();
  switch (ctx.verb) {
    case "brain status": {
      const status = await client.json<Rec>("/api/brain");
      return done(status, [
        `brain ${status.enabled ? (status.ready ? "on" : `on, not ready: ${status.error}`) : "off"} · ${status.pages} pages · rules ${status.rules.join(", ") || "none"}`,
        `remote ${status.remote ?? "none"}${status.remote ? ` (${status.branch ?? "main"}, ${status.hasToken ? "token saved" : "no token"})` : ""} · last sync ${status.lastSync ? `${status.lastSync.state} at ${status.lastSync.at}` : "never"}`,
      ]);
    }
    case "brain search": {
      const { hits } = await client.json<{ hits: Rec[] }>(`/api/brain/search?q=${encodeURIComponent(positional(ctx, "words to search for"))}`);
      return done({ hits }, hits.length ? hits.map((hit) => `${hit.path} · ${hit.title}\n  ${hit.snippets[0] ?? ""}`) : ["nothing in the brain matches"]);
    }
    case "brain page": {
      const page = await client.json<Rec>(`/api/brain/page?path=${encodeURIComponent(positional(ctx, "page's path, for example Rules/hard-rules.md"))}`);
      return done(page, [page.content]);
    }
    case "brain history": {
      const query = new URLSearchParams({ limit: flag(ctx.flags, "limit") ?? "30", ...(flag(ctx.flags, "path") ? { path: flag(ctx.flags, "path")! } : {}) });
      const { history } = await client.json<{ history: Rec[] }>(`/api/brain/history?${query}`);
      return done({ history }, history.map((commit) => `${commit.sha.slice(0, 10)} ${commit.date} ${commit.author} · ${commit.subject}`));
    }
    case "brain undo": {
      const undone = await client.json<Rec>("/api/brain/undo", post({ commit: positional(ctx, "commit to undo (brain history lists them)") }));
      return done(undone, [`undone in ${undone.sha}`]);
    }
    case "brain sync": {
      const synced = await client.json<Rec>("/api/brain/sync", post({}));
      return { result: synced, exitCode: synced.state === "pending" ? EXIT.failed : EXIT.done, human: [`sync ${synced.state}${synced.detail ? `: ${synced.detail}` : ""}`] };
    }
    case "brain set": {
      if (ctx.flags.on && ctx.flags.off) throw usageError("choose --on or --off");
      const none = (value: string | undefined) => (value === undefined ? undefined : value === "none" ? null : value);
      const minutes = flag(ctx.flags, "sync-minutes");
      const domains = flag(ctx.flags, "email-domains");
      const token = tokenFrom(ctx);
      const patch: Rec = {
        ...(ctx.flags.on ? { enabled: true } : ctx.flags.off ? { enabled: false } : {}),
        ...(flag(ctx.flags, "remote") !== undefined ? { remote: none(flag(ctx.flags, "remote")) } : {}),
        ...(flag(ctx.flags, "branch") !== undefined ? { branch: none(flag(ctx.flags, "branch")) } : {}),
        ...(flag(ctx.flags, "dir") !== undefined ? { dir: none(flag(ctx.flags, "dir")) } : {}),
        ...(token ? { token } : ctx.flags["forget-token"] ? { token: null } : {}),
        ...(minutes !== undefined ? { syncMinutes: Number.parseInt(minutes, 10) } : {}),
        ...(domains !== undefined ? { emailDomains: domains === "none" ? null : domains.split(",").map((domain) => domain.trim()).filter(Boolean) } : {}),
      };
      if (!Object.keys(patch).length) throw usageError("say what to change", "run openmausbot help brain set");
      const status = await client.json<Rec>("/api/brain/settings", { method: "PUT", body: JSON.stringify(patch) });
      return done(status, [`brain ${status.enabled ? "on" : "off"} · remote ${status.remote ?? "none"}${status.error ? ` · ${status.error}` : ""}`]);
    }
  }
  throw usageError(`unknown verb "${ctx.verb}"`);
}

export async function packVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const client = await ctx.client();
  const reportLines = (report: Rec) => [
    `${report.name} ${report.version ?? ""}`.trim(),
    `brain: ${report.brain.added.length} added, ${report.brain.updated.length} updated, ${report.brain.kept.length} kept as you changed them`,
    `skills: ${report.skills.added.length} added, ${report.skills.updated.length} updated, ${report.skills.kept.length} kept${report.skills.failed.length ? `, ${report.skills.failed.length} failed` : ""}`,
    ...(report.teams as Rec[]).map((team) => `team ${team.path}: ${team.added ? `${team.bots} bots added in ${team.section || "no department"}` : "already added"}`),
    `tools: ${report.tools.join(", ") || "none"}`,
    ...(report.browserProfiles?.failed ?? []).map((line: string) => `browser profile not set: ${line}`),
    ...(report.questions ? [`${report.questions} setup questions: openmausbot pack answer ${report.id} --set ID=TEXT`] : []),
  ];
  switch (ctx.verb) {
    case "pack list": {
      const { packs } = await client.json<{ packs: Rec[] }>("/api/packs");
      return done({ packs }, packs.length ? packs.map((pack) => `${pack.id} · ${pack.name} ${pack.version ?? ""} · ${pack.source}${pack.hasToken ? " · token saved" : ""}`) : ["no packs installed"]);
    }
    case "pack install": {
      const token = tokenFrom(ctx);
      const report = await client.json<Rec>("/api/packs/install", post({ source: positional(ctx, "pack's folder or git address"), ...(flag(ctx.flags, "branch") ? { branch: flag(ctx.flags, "branch") } : {}), ...(token ? { token } : {}) }));
      return done(report, reportLines(report));
    }
    case "pack update": {
      const token = tokenFrom(ctx);
      const report = await client.json<Rec>(`/api/packs/${encodeURIComponent(positional(ctx, "pack id (pack list shows them)"))}/update`, post(token ? { token } : {}));
      return done(report, reportLines(report));
    }
    case "pack remove": {
      const id = positional(ctx, "pack id (pack list shows them)");
      const { packs } = await client.json<{ packs: Rec[] }>("/api/packs");
      const pack = packs.find((candidate) => candidate.id === id);
      if (!pack) throw new HeadlessError(`no pack ${id} is installed`, EXIT.notFound, "pack list shows them");
      const stop = await confirmPlan(ctx, client, { doing: `Remove pack ${id}`, note: "its bots, brain pages, skills and topics stay",
        lines: [`  ${pack.name} ${pack.version ?? ""} · ${pack.source}`.trimEnd()], result: { action: "remove", pack: { id, name: pack.name, version: pack.version ?? null } } });
      if (stop) return stop;
      await client.json<Rec>(`/api/packs/${encodeURIComponent(id)}`, { method: "DELETE" });
      return done({ removed: id }, [`removed ${id}: its bots, brain pages and skills stay`]);
    }
    case "pack answer": {
      const pairs = ctx.flags.set;
      const answers = Object.fromEntries((Array.isArray(pairs) ? pairs : typeof pairs === "string" ? [pairs] : []).map((pair) => {
        const at = pair.indexOf("=");
        if (at < 1) throw usageError(`--set ${pair}: write it as ID=TEXT`);
        return [pair.slice(0, at), pair.slice(at + 1)];
      }));
      if (!Object.keys(answers).length) throw usageError("give at least one --set ID=TEXT");
      const saved = await client.json<Rec>(`/api/packs/${encodeURIComponent(positional(ctx, "pack id"))}/answers`, post({ answers }));
      return done(saved, [`saved to the brain page ${saved.path}`]);
    }
  }
  throw usageError(`unknown verb "${ctx.verb}"`);
}
