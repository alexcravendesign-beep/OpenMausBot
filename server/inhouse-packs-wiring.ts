// In-house: how a pack's team, browser profiles, rules and skills switch reach the running app.
import { join } from "node:path";

import { loadConfig, saveConfig, setBrowserProfileCdpUrls, type AppConfig } from "./config.ts";
import { BrainRefusal } from "./inhouse-brain.ts";
import { botFolderName, type PackDeps } from "./inhouse-packs.ts";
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

export function packAppDeps(app: PackAppDeps): Pick<PackDeps, "importTeam" | "botMemory" | "addBrowserProfiles" | "assignBrowserProfile" | "everyBotRules" | "setEveryBotRules" | "enableSkillsLibrary"> {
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
