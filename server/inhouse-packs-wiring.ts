// In-house: how a pack's team, browser profiles, rules and skills switch reach the running app.
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { loadConfig, saveConfig, setBrowserProfileCdpUrls, type AppConfig } from "./config.ts";
import { BrainRefusal } from "./inhouse-brain.ts";
import { detectServiceHost, packBinDir } from "./inhouse-pack-runtime.ts";
import { botFolderName, type PackDeps, type PackRuntimeDeps } from "./inhouse-packs.ts";
import type { RoutineManager } from "./routines.ts";
import { importPackageDocument, type PackageImportDeps } from "./package-import.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { ensureWorkspace, syncMemoryIndex } from "./workspace.ts";

export interface PackAppDeps {
  cfg: () => AppConfig;
  importDeps: () => Promise<PackageImportDeps>;
  bots: () => readonly BotRecord[];
  patchBrowserProfile: (id: string, profileId: string) => BotRecord | null;
  announceBot: (bot: BotRecord) => void;
  announceGroup: (group: GroupRecord) => void;
  skillsLibraryEnabled: (cfg: AppConfig) => boolean;
}

export function packAppDeps(app: PackAppDeps): Pick<PackDeps, "importTeam" | "botMemory" | "botId" | "addBrowserProfiles" | "setBrowserCdpUrls" | "assignBrowserProfile" | "everyBotRules" | "setEveryBotRules" | "enableSkillsLibrary"> {
  return {
    importTeam: async (folder) => {
      if (folder.kind !== "package") throw new BrainRefusal("A pack's team is an OpenMaus package or a template folder with a team.md or bot.md.");
      const imported = importPackageDocument(folder.document, { trust: "file", mode: "add", ...(folder.scope === "bot" ? { noDepartment: true } : {}) }, await app.importDeps());
      if (imported.alreadyAdded) return { section: "", bots: 0 };
      for (const bot of imported.bots) app.announceBot(bot);
      for (const group of imported.groups) app.announceGroup(group);
      const agents = folder.document.package.agents;
      const agentKeyOf = (bot: BotRecord) => (app.bots().find((candidate) => candidate.id === bot.id) ?? bot).installedPackage?.agentKey;
      const agentOf = (bot: BotRecord) => agents.find((agent) => agent.key === agentKeyOf(bot)) ?? agents.find((agent) => agent.name === bot.name);
      return {
        section: imported.section, bots: imported.bots.length,
        botIds: imported.bots.map((bot) => { const agent = agentOf(bot); return { id: bot.id, name: bot.name, ...(agent ? { folder: botFolderName(agent.name) } : {}) }; }),
      };
    },
    botMemory: (folder, botId) => {
      const bot = app.bots().find((candidate) => !candidate.hidden && (botId ? candidate.id === botId : botFolderName(candidate.name) === folder));
      if (!bot) return null;
      return { dir: join(ensureWorkspace(bot.id), "memory"), written: () => syncMemoryIndex(bot.id) };
    },
    botId: (folder) => app.bots().find((candidate) => !candidate.hidden && botFolderName(candidate.name) === folder)?.id ?? null,
    addBrowserProfiles: (profiles) => {
      const cfg = app.cfg(), existing = cfg.browserProfiles ?? [];
      const added = profiles.filter((profile) => !existing.some((have) => have.id === profile.id));
      if (!added.length) return [];
      saveConfig({ browserProfiles: [...existing.map(({ id, name, browser }) => ({ id, name, ...(browser ? { browser } : {}) })), ...added.map(({ id, name }) => ({ id, name, browser: "chrome" as const }))] });
      const cdpUrls = Object.fromEntries(added.flatMap((profile) => (profile.cdpUrl ? [[profile.id, profile.cdpUrl]] : [])));
      if (Object.keys(cdpUrls).length) setBrowserProfileCdpUrls(cdpUrls);
      cfg.browserProfiles = loadConfig().browserProfiles;
      return added.map((profile) => profile.id);
    },
    setBrowserCdpUrls: (cdpUrls) => {
      setBrowserProfileCdpUrls(cdpUrls);
      app.cfg().browserProfiles = loadConfig().browserProfiles;
    },
    assignBrowserProfile: (botName, profileId) => {
      const bot = app.bots().find((candidate) => !candidate.hidden && candidate.name.toLowerCase() === botName.toLowerCase());
      if (!bot) return "no bot has that name";
      if (bot.busy) return "the bot is working; choose the profile in its settings";
      const patched = app.patchBrowserProfile(bot.id, profileId);
      if (!patched) return "the profile could not be set";
      app.announceBot(patched);
      return null;
    },
    everyBotRules: () => app.cfg().everyBotRules ?? "",
    setEveryBotRules: (text) => { saveConfig({ everyBotRules: text }); app.cfg().everyBotRules = text; },
    enableSkillsLibrary: () => {
      const cfg = app.cfg();
      if (app.skillsLibraryEnabled(cfg)) return;
      saveConfig({ features: { skillsLibrary: true } });
      cfg.features = { ...cfg.features, skillsLibrary: true };
    },
  };
}

/** Puts the packs' commands on the PATH every engine and shell this server starts inherits; on macOS also Homebrew's
 * folders, which a Finder-launched app's PATH lacks. */
export function packRuntime(app: { dataDir: string; appUrl: () => string; routines: () => RoutineManager | null; secrets: PackRuntimeDeps["secrets"] }): PackRuntimeDeps {
  const extra = process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : [];
  const have = (process.env.PATH ?? "").split(delimiter);
  process.env.PATH = [packBinDir(app.dataDir), ...have.filter((dir) => dir !== packBinDir(app.dataDir)), ...extra.filter((dir) => !have.includes(dir))].filter(Boolean).join(delimiter);
  const manager = () => {
    const routines = app.routines();
    if (!routines) throw new BrainRefusal("Routines are still starting. Try again in a moment.");
    return routines;
  };
  return {
    node: process.env.APPIMAGE || process.execPath, appUrl: app.appUrl, services: detectServiceHost({ home: homedir() }), secrets: app.secrets,
    putRoutine: (id, routine) => {
      const fields = {
        name: routine.name, prompt: routine.prompt, botId: routine.botId,
        schedule: { type: "interval" as const, everyMinutes: routine.everyMinutes, anchorAt: Date.now() },
        script: { code: routine.code },
      };
      const updated = id ? manager().update(id, fields) : null;
      return (updated ?? manager().create({ ...fields, enabled: !routine.paused })).id;
    },
    removeRoutine: (id) => { app.routines()?.remove(id); },
    routineExists: (id) => Boolean(app.routines()?.routineById(id)),
    setRoutineCode: (id, code) => Boolean(app.routines()?.update(id, { script: { code } })),
  };
}
