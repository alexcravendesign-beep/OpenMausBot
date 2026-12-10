import { useCallback, useEffect, useMemo, useState } from "react";

import { t } from "@/lib/i18n";
import { formatBytes, relativeTime } from "@/lib/memory";
import { api } from "@/state/api";
import { useStoreSelector } from "@/state/store-select";
import { ConfirmDialog } from "../ConfirmDialog";
import { KEY_FIELD } from "../keys/KeyRow";
import { AddPacks, PackRuntime, type PackRuntimeInfo } from "./BrainPacks";
import { Segmented, SettingRow, SettingsEmptyRow, SettingsGroup, SettingsLook, SettingsRows, SettingsTag, StatusDot, Switch } from "../SettingsPrimitives";

interface SyncResult { state: string; detail?: string; at: string }
interface Commit { sha: string; author: string; date: string; subject: string; paths: string[] }
export interface BrainStatus {
  enabled: boolean; ready: boolean; cloning: boolean; error: string | null; remote: string | null; branch: string; syncMinutes: number;
  rules: string[]; lastGoodSync: SyncResult | null; lastError: { at: string; detail: string } | null; history: Commit[];
  promptOff: string[]; alwaysPages: string[] | null; rulesPeopleOnly: boolean; block: { bytes: number; limit: number; cut: boolean };
  search: { mode: "semantic" | "keyword"; reason: string }; lock: { held: boolean; since: string | null };
}
interface Pack extends PackRuntimeInfo {
  id: string; name: string; version: string | null; source: string; remote: boolean; hasToken: boolean; offerBrainToken: boolean;
  teams: Array<{ path: string; section: string; bots: number; botIds?: Array<{ id: string; name: string }> }>;
}
type Confirm = { kind: "remove"; pack: Pack } | { kind: "restore"; commit: Commit } | null;

const INTERVALS = [0, 5, 10, 15, 30, 60];
const when = (iso: string) => relativeTime(Date.parse(iso));
const SYNC_WORDS = ["up-to-date", "pushed", "pulled", "pulled-and-pushed", "no-remote"] as const;
const syncWord = (state: string) => {
  const known = SYNC_WORDS.find((word) => word === state);
  return known ? t(`brain.settings.state.${known}`) : state;
};

export function BrainSettings({ status, onStatus }: { status: BrainStatus; onStatus: (next: BrainStatus) => void }) {
  const bots = useStoreSelector((state) => state.bots);
  const [pages, setPages] = useState<Array<{ path: string; title: string }>>([]);
  const [packs, setPacks] = useState<Pack[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [tokenFor, setTokenFor] = useState<string | null>(null);
  const [draft, setDraft] = useState("");

  const refresh = useCallback(async () => onStatus(await api<BrainStatus>("/api/brain")), [onStatus]);
  const loadPacks = useCallback(async () => setPacks((await api<{ packs: Pack[] }>("/api/packs")).packs), []);
  useEffect(() => {
    void api<{ pages: Array<{ path: string; title: string }> }>("/api/brain/graph").then((graph) => setPages(graph.pages), () => setPages([]));
    void loadPacks().catch(() => setPacks([]));
  }, [loadPacks]);

  const run = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key);
    setProblem(null);
    try { await work(); } catch (error) { setProblem(error instanceof Error ? error.message : t("brain.settings.failed")); } finally { setBusy(null); }
  };
  const setToken = (id: string, body: Record<string, unknown> | null) => run(`token-${id}`, async () => {
    await api(`/api/packs/${id}/token`, body ? { method: "PUT", body: JSON.stringify(body) } : { method: "DELETE" });
    setTokenFor(null);
    setDraft("");
    await loadPacks();
  });
  const save = (patch: Record<string, unknown>) => run("settings", async () => onStatus(await api<BrainStatus>("/api/brain/settings", { method: "PUT", body: JSON.stringify(patch) })));

  const shown = useMemo(() => bots.filter((bot) => !bot.hidden), [bots]);
  const chosen = status.alwaysPages ?? status.rules;
  const togglePage = (path: string) => save({ alwaysPages: chosen.includes(path) ? chosen.filter((page) => page !== path) : [...chosen, path] });
  const share = Math.min(100, Math.round((status.block.bytes / status.block.limit) * 100));
  const intervals = INTERVALS.includes(status.syncMinutes) ? INTERVALS : [...INTERVALS, status.syncMinutes].sort((a, b) => a - b);

  return (
    <SettingsLook.Provider value={true}>
      <div className="min-h-0 flex-1 overflow-y-auto" data-brain-settings="">
        <div className="mx-auto flex max-w-[680px] flex-col gap-6 px-4 py-6">
          {problem && <p role="alert" className="px-4 text-[13px] text-danger">{problem}</p>}

          <SettingsGroup label={t("brain.settings.sync")} block="sync">
            <SettingsRows>
              <SettingRow title={t("brain.settings.remote")} subtitle={status.remote ? `${status.remote} · ${status.branch}` : t("brain.settings.noRemote")}>
                <button type="button" className="ui-button ui-button-sm" disabled={!status.remote || busy !== null} data-brain-sync-now=""
                  onClick={() => void run("sync", async () => { await api("/api/brain/sync", { method: "POST" }); await refresh(); })}>
                  {busy === "sync" ? t("brain.settings.syncing") : t("brain.settings.syncNow")}
                </button>
              </SettingRow>
              <SettingRow title={t("brain.settings.lastGood")} subtitle={status.lastGoodSync ? `${when(status.lastGoodSync.at)} · ${syncWord(status.lastGoodSync.state)}` : t("brain.settings.never")}>{null}</SettingRow>
              <SettingRow title={t("brain.settings.lastError")} subtitle={status.lastError ? `${when(status.lastError.at)} · ${status.lastError.detail}` : t("brain.settings.noError")}>
                {status.lastError && <StatusDot tone="warning" />}
              </SettingRow>
              <SettingRow title={t("brain.settings.interval")} subtitle={t("brain.settings.intervalHint")}>
                <select aria-label={t("brain.settings.interval")} className="h-7 rounded-lg bg-app px-2 text-[13px] text-ink" value={status.syncMinutes} disabled={!status.remote || busy !== null}
                  onChange={(event) => save({ syncMinutes: Number(event.target.value) })}>
                  {intervals.map((minutes) => <option key={minutes} value={minutes}>{minutes === 0 ? t("brain.settings.off") : t("brain.settings.everyMinutes", { count: minutes })}</option>)}
                </select>
              </SettingRow>
            </SettingsRows>
          </SettingsGroup>

          <SettingsGroup label={t("brain.settings.bots")} block="bots" description={t("brain.settings.botsHint")}>
            <SettingsRows>
              {shown.length ? shown.map((bot) => {
                const on = !status.promptOff.includes(bot.id);
                return (
                  <SettingRow key={bot.id} title={bot.name}>
                    <Switch checked={on} disabled={busy !== null} aria-label={t("brain.settings.botSwitch", { name: bot.name })} data-brain-bot={bot.id}
                      onClick={() => save({ promptOff: on ? [...status.promptOff, bot.id] : status.promptOff.filter((id) => id !== bot.id) })} />
                  </SettingRow>
                );
              }) : <SettingsEmptyRow>{t("brain.settings.noBots")}</SettingsEmptyRow>}
            </SettingsRows>
          </SettingsGroup>

          <SettingsGroup label={t("brain.settings.always")} block="always" description={t("brain.settings.alwaysHint")}
            actions={status.alwaysPages && <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => save({ alwaysPages: null })}>{t("brain.settings.alwaysReset")}</button>}>
            <SettingsRows>
              <div className="flex flex-col gap-2 px-4 py-3" data-brain-block-size="">
                <div className="flex items-baseline justify-between gap-3 text-[13px]">
                  <span className="text-ink">{t("brain.settings.blockSize", { size: formatBytes(status.block.bytes), limit: formatBytes(status.block.limit), share })}</span>
                  <span className="text-ink-secondary">{t("brain.settings.tokens", { count: Math.round(status.block.bytes / 4) })}</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-ink/[0.06]" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share} aria-label={t("brain.settings.always")}>
                  <div className={status.block.cut ? "h-full bg-warning" : "h-full bg-accent"} style={{ width: `${share}%` }} />
                </div>
                {status.block.cut && <p className="text-[12px] text-ink-secondary">{t("brain.settings.blockCut")}</p>}
              </div>
              <div className="max-h-72 overflow-y-auto">
                {pages.map((page) => (
                  <SettingRow key={page.path} title={page.title} subtitle={page.path}>
                    <Switch compact checked={chosen.includes(page.path)} disabled={busy !== null} aria-label={t("brain.settings.pageSwitch", { page: page.path })} data-brain-always={page.path}
                      onClick={() => togglePage(page.path)} />
                  </SettingRow>
                ))}
              </div>
            </SettingsRows>
          </SettingsGroup>

          <SettingsGroup label={t("brain.settings.who")} block="who">
            <SettingsRows>
              <SettingRow title={t("brain.settings.rules")} subtitle={status.rulesPeopleOnly ? t("brain.settings.peopleOnlyHint") : t("brain.settings.botsMayHint")}>
                <Segmented label={t("brain.settings.rules")} value={status.rulesPeopleOnly ? "people" : "bots"} disabled={busy !== null}
                  options={[{ value: "bots", label: t("brain.settings.botsMay") }, { value: "people", label: t("brain.settings.peopleOnly") }]}
                  onChange={(value) => save({ rulesPeopleOnly: value === "people" })} />
              </SettingRow>
              <SettingRow title={t("brain.settings.secretCheck")} subtitle={t("brain.settings.secretCheckHint")}><SettingsTag>{t("brain.settings.alwaysOn")}</SettingsTag></SettingRow>
              <SettingRow title={t("brain.settings.lock")} subtitle={t("brain.settings.lockHint")}>
                <span className="text-[13px] text-ink-secondary" data-brain-lock={status.lock.held ? "held" : "free"}>
                  <StatusDot tone={status.lock.held ? "warning" : "success"} />
                  {status.lock.held && status.lock.since ? t("brain.settings.lockHeld", { since: when(status.lock.since) }) : t("brain.settings.lockFree")}
                </span>
              </SettingRow>
            </SettingsRows>
          </SettingsGroup>

          <SettingsGroup label={t("brain.settings.packs")} block="packs">
            <SettingsRows>
              <AddPacks busy={busy} run={run} onInstalled={async () => { await loadPacks(); await refresh(); }} />
              {packs.length ? packs.map((pack) => {
                const created = pack.teams.flatMap((team) => team.botIds ?? []);
                return (
                  <div key={pack.id} className="flex flex-col gap-2 px-4 py-3" data-brain-pack={pack.id}>
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[14px] text-ink">{pack.name}{pack.version && <SettingsTag>{pack.version}</SettingsTag>}</div>
                        <div className="truncate text-[13px] text-ink-secondary">{pack.source}</div>
                      </div>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null}
                        onClick={() => void run(`update-${pack.id}`, async () => { await api(`/api/packs/${pack.id}/update`, { method: "POST", body: "{}" }); await loadPacks(); await refresh(); })}>
                        {busy === `update-${pack.id}` ? t("brain.settings.updating") : t("brain.settings.update")}
                      </button>
                      <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => setConfirm({ kind: "remove", pack })}>{t("brain.settings.remove")}</button>
                    </div>
                    {pack.remote && (tokenFor === pack.id ? (
                      <form className="flex flex-col gap-1.5" data-brain-pack-token-form={pack.id}
                        onSubmit={(event) => { event.preventDefault(); if (draft.trim()) void setToken(pack.id, { token: draft.trim() }); }}>
                        <div className="flex items-center gap-2">
                          <input type="password" autoComplete="off" spellCheck={false} autoFocus className={KEY_FIELD} value={draft}
                            aria-label={t("brain.settings.tokenLabel", { name: pack.name })} placeholder={t("brain.settings.tokenPlaceholder")}
                            onChange={(event) => setDraft(event.target.value)} />
                          <button type="submit" className="ui-button ui-button-sm" disabled={!draft.trim() || busy !== null}>{busy === `token-${pack.id}` ? t("brain.settings.tokenChecking") : t("brain.settings.tokenSave")}</button>
                          <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => { setTokenFor(null); setDraft(""); }}>{t("common.cancel")}</button>
                        </div>
                        <p className="text-[12px] text-ink-secondary">{t("brain.settings.tokenHint")}</p>
                      </form>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 text-[13px]" data-brain-pack-token={pack.hasToken ? "saved" : "none"}>
                        <span className="min-w-0 flex-1 text-ink-secondary">{pack.hasToken ? <SettingsTag>{t("brain.settings.tokenSaved")}</SettingsTag> : t("brain.settings.noToken")}</span>
                        {pack.offerBrainToken && (
                          <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void setToken(pack.id, { useBrainToken: true })}>{t("brain.settings.useBrainToken")}</button>
                        )}
                        <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => { setTokenFor(pack.id); setDraft(""); }}>
                          {pack.hasToken ? t("brain.settings.tokenReplace") : t("brain.settings.tokenAdd")}
                        </button>
                        {pack.hasToken && <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void setToken(pack.id, null)}>{t("brain.settings.tokenRemove")}</button>}
                      </div>
                    ))}
                    <PackRuntime id={pack.id} info={pack} busy={busy} run={run} reload={loadPacks} />
                    {created.length > 0 && (
                      <ul className="flex flex-col gap-0.5 text-[12px]" aria-label={t("brain.settings.packBots", { name: pack.name })}>
                        {created.map((bot) => <li key={bot.id} className="flex gap-2"><span className="text-ink">{bot.name}</span><code className="text-ink-secondary">{bot.id}</code></li>)}
                      </ul>
                    )}
                  </div>
                );
              }) : <SettingsEmptyRow>{t("brain.settings.noPacks")}</SettingsEmptyRow>}
            </SettingsRows>
          </SettingsGroup>

          <SettingsGroup label={t("brain.settings.history")} block="history">
            <SettingsRows>
              {status.history.length ? status.history.slice(0, 20).map((commit, index) => (
                <SettingRow key={commit.sha} title={commit.subject} subtitle={`${commit.author} · ${when(commit.date)}`}>
                  {index < status.history.length - 1 && (
                    <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} data-brain-restore={commit.sha} onClick={() => setConfirm({ kind: "restore", commit })}>{t("brain.settings.restore")}</button>
                  )}
                </SettingRow>
              )) : <SettingsEmptyRow>{t("brain.settings.noHistory")}</SettingsEmptyRow>}
            </SettingsRows>
          </SettingsGroup>

          <SettingsGroup label={t("brain.settings.search")} block="search">
            <SettingsRows>
              <SettingRow title={status.search.mode === "semantic" ? t("brain.settings.semantic") : t("brain.settings.keyword")} subtitle={status.search.reason}>
                <StatusDot tone={status.search.mode === "semantic" ? "success" : null} />
              </SettingRow>
            </SettingsRows>
          </SettingsGroup>
        </div>
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.kind === "remove" ? t("brain.settings.removeTitle", { name: confirm.pack.name }) : t("brain.settings.restoreTitle")}
        body={confirm?.kind === "remove" ? t("brain.settings.removeBody") : confirm?.kind === "restore" ? t("brain.settings.restoreBody", { subject: confirm.commit.subject }) : ""}
        confirmLabel={confirm?.kind === "remove" ? t("brain.settings.remove") : t("brain.settings.restore")}
        tone={confirm?.kind === "remove" ? "danger" : "neutral"}
        pending={busy !== null}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const current = confirm;
          setConfirm(null);
          if (current?.kind === "remove") void run(`remove-${current.pack.id}`, async () => { await api(`/api/packs/${current.pack.id}`, { method: "DELETE" }); await loadPacks(); });
          if (current?.kind === "restore") void run("restore", async () => { await api("/api/brain/undo", { method: "POST", body: JSON.stringify({ commit: current.commit.sha }) }); await refresh(); });
        }}
      />
    </SettingsLook.Provider>
  );
}
