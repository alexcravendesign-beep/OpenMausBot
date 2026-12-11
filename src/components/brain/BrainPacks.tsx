import { useState } from "react";

import { t } from "@/lib/i18n";
import { api } from "@/state/api";
import { KEY_FIELD } from "../keys/KeyRow";
import { SettingsTag, StatusDot } from "../SettingsPrimitives";

export interface ProgramCheck { name: string; ok: boolean; found?: string; install?: string }
export type ServiceState = "running" | "starting" | "stopped" | "failed" | "missing" | "unsupported";
export interface PackRuntimeInfo {
  requires: string[]; neededBy: string[]; programs: ProgramCheck[]; commands: string[];
  routines: Array<{ key: string; id: string; name: string; everyMinutes: number | null }>;
  services: Array<{ id: string; name: string; state: ServiceState; detail?: string }>;
  questions: Array<{ id: string; question: string; hint?: string; default?: string; secret?: boolean; saved?: boolean; answer: string }>;
}
interface Found { pack: string; id?: string; name?: string; version?: string | null; description?: string; requires?: string[]; installed?: string | null; error?: string }
interface Report { id: string; name: string; programs: ProgramCheck[]; needsAnswers?: string[]; services: Array<{ id: string; name: string; state: ServiceState }> }

type Run = (key: string, work: () => Promise<unknown>) => Promise<void>;

export function MissingPrograms({ programs }: { programs: ProgramCheck[] }) {
  const missing = programs.filter((program) => !program.ok);
  if (!programs.length) return null;
  if (!missing.length) return <p className="text-[12px] text-ink-secondary" data-pack-programs="ok"><StatusDot tone="success" />{t("brain.settings.programsOk")}</p>;
  return (
    <ul className="flex flex-col gap-1.5 rounded-lg bg-warning/10 px-3 py-2 text-[12px]" data-pack-programs="missing" role="status">
      {missing.map((program) => (
        <li key={program.name} className="flex flex-col gap-0.5">
          <span className="text-ink"><StatusDot tone="warning" />{t("brain.settings.programMissing", { name: program.name })}</span>
          {program.install
            ? <span className="text-ink-secondary">{t("brain.settings.programInstall")} <code className="select-all text-ink">{program.install}</code></span>
            : <span className="text-ink-secondary">{t("brain.settings.programNoCommand")}</span>}
        </li>
      ))}
    </ul>
  );
}

const stateTone = (state: ServiceState) => (state === "running" ? "success" : state === "failed" || state === "missing" ? "warning" : null);

export function PackRuntime({ id, info, busy, run, reload }: { id: string; info: PackRuntimeInfo; busy: string | null; run: Run; reload: () => Promise<void> }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const act = (service: string, action: "start" | "stop" | "restart") =>
    run(`${action}-${id}-${service}`, async () => { await api(`/api/packs/${id}/services/${service}/${action}`, { method: "POST", body: "{}" }); await reload(); });
  const saveAnswers = () => run(`answers-${id}`, async () => {
    await api(`/api/packs/${id}/answers`, { method: "POST", body: JSON.stringify({ answers }) });
    setAnswers({});
    await reload();
  });
  const changed = Object.keys(answers).length > 0;
  return (
    <div className="flex flex-col gap-2 text-[13px]">
      {(info.requires.length > 0 || info.neededBy.length > 0) && (
        <p className="text-[12px] text-ink-secondary">
          {info.requires.length > 0 && t("brain.settings.packNeeds", { packs: info.requires.join(", ") })}
          {info.requires.length > 0 && info.neededBy.length > 0 && " · "}
          {info.neededBy.length > 0 && t("brain.settings.packNeededBy", { packs: info.neededBy.join(", ") })}
        </p>
      )}
      <MissingPrograms programs={info.programs} />
      {info.services.length > 0 && (
        <div className="flex flex-col gap-1" data-pack-services={id}>
          <span className="text-[12px] font-medium text-ink-secondary">{t("brain.settings.services")}</span>
          {info.services.map((service) => (
            <div key={service.id} className="flex flex-wrap items-center gap-2" data-pack-service={service.id} data-pack-service-state={service.state}>
              <span className="min-w-0 flex-1 text-ink">{service.name}</span>
              <span className="text-[12px] text-ink-secondary" title={service.detail}><StatusDot tone={stateTone(service.state)} />{t(`brain.settings.serviceState.${service.state}`)}</span>
              {service.state !== "unsupported" && (
                <span className="flex gap-1">
                  {service.state === "running" || service.state === "starting"
                    ? <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void act(service.id, "stop")}>{t("brain.settings.serviceStop")}</button>
                    : <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void act(service.id, "start")}>{t("brain.settings.serviceStart")}</button>}
                  <button type="button" className="ui-button ui-button-sm" disabled={busy !== null} onClick={() => void act(service.id, "restart")}>{t("brain.settings.serviceRestart")}</button>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {info.routines.length > 0 && (
        <div className="flex flex-col gap-0.5" data-pack-routines={id}>
          <span className="text-[12px] font-medium text-ink-secondary">{t("brain.settings.routines")}</span>
          {info.routines.map((routine) => (
            <span key={routine.key} className="text-ink">{routine.name}{routine.everyMinutes ? <span className="text-ink-secondary"> · {t("brain.settings.everyMinutes", { count: routine.everyMinutes })}</span> : null}</span>
          ))}
        </div>
      )}
      {info.commands.length > 0 && (
        <div className="flex flex-col gap-1" data-pack-commands={id}>
          <span className="text-[12px] font-medium text-ink-secondary">{t("brain.settings.commands")}</span>
          <span className="flex flex-wrap gap-1">{info.commands.map((name) => <code key={name} className="rounded bg-ink/[0.05] px-1.5 py-0.5 text-[12px] text-ink">{name}</code>)}</span>
        </div>
      )}
      {info.questions.length > 0 && (
        <form className="flex flex-col gap-1.5" data-pack-setup={id} onSubmit={(event) => { event.preventDefault(); if (changed) void saveAnswers(); }}>
          <span className="text-[12px] font-medium text-ink-secondary">{t("brain.settings.setup")}</span>
          {info.questions.map((question) => (
            <label key={question.id} className="flex flex-col gap-0.5">
              <span className="text-ink">{question.question}{question.secret && question.saved && <> <SettingsTag>{t("brain.settings.secretSaved")}</SettingsTag></>}</span>
              <input className={KEY_FIELD} type={question.secret ? "password" : "text"} autoComplete="off" spellCheck={false}
                value={answers[question.id] ?? question.answer} placeholder={question.secret ? (question.saved ? t("brain.settings.secretReplace") : "") : question.default ?? ""}
                onChange={(event) => setAnswers({ ...answers, [question.id]: event.target.value })} />
              {question.hint && <span className="text-[12px] text-ink-secondary">{question.hint}</span>}
            </label>
          ))}
          <span><button type="submit" className="ui-button ui-button-sm" disabled={!changed || busy !== null}>{busy === `answers-${id}` ? t("brain.settings.saving") : t("brain.settings.saveAnswers")}</button></span>
        </form>
      )}
    </div>
  );
}

export function AddPacks({ busy, run, onInstalled }: { busy: string | null; run: Run; onInstalled: () => Promise<void> }) {
  const [source, setSource] = useState("");
  const [token, setToken] = useState("");
  const [found, setFound] = useState<Found[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [reports, setReports] = useState<Report[]>([]);
  const body = () => ({ source: source.trim(), ...(token.trim() ? { token: token.trim() } : {}) });
  const look = () => run("browse", async () => {
    setReports([]);
    setFound((await api<{ packs: Found[] }>("/api/packs/browse", { method: "POST", body: JSON.stringify(body()) })).packs);
    setChosen([]);
  });
  const withNeeds = (folder: string, into: string[]): string[] => {
    if (into.includes(folder)) return into;
    const entry = found?.find((pack) => pack.pack === folder);
    let next = [...into, folder];
    for (const need of entry?.requires ?? []) {
      const dep = found?.find((pack) => pack.id === need && !pack.installed);
      if (dep) next = withNeeds(dep.pack, next);
    }
    return next;
  };
  const toggle = (folder: string) => setChosen(chosen.includes(folder) ? chosen.filter((pack) => pack !== folder) : withNeeds(folder, chosen));
  const install = () => run("install", async () => {
    const result = await api<{ reports: Report[] }>("/api/packs/install", { method: "POST", body: JSON.stringify({ ...body(), packs: chosen }) });
    setReports(result.reports);
    setFound(null);
    setChosen([]);
    setToken("");
    await onInstalled();
  });
  return (
    <div className="flex flex-col gap-2 px-4 py-3" data-brain-add-packs="">
      <span className="text-[14px] text-ink">{t("brain.settings.addPacks")}</span>
      <span className="text-[12px] text-ink-secondary">{t("brain.settings.addPacksHint")}</span>
      <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); if (source.trim()) void look(); }}>
        <input className={`${KEY_FIELD} min-w-0 flex-[2]`} value={source} onChange={(event) => { setSource(event.target.value); setFound(null); setChosen([]); }} spellCheck={false}
          aria-label={t("brain.settings.packSource")} placeholder={t("brain.settings.packSource")} data-brain-pack-source="" />
        <input className={`${KEY_FIELD} min-w-0 flex-1`} type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)}
          aria-label={t("brain.settings.packSourceToken")} placeholder={t("brain.settings.packSourceToken")} />
        <button type="submit" className="ui-button ui-button-sm" disabled={!source.trim() || busy !== null}>{busy === "browse" ? t("brain.settings.looking") : t("brain.settings.look")}</button>
      </form>
      {found && (found.length ? (
        <div className="flex flex-col gap-1.5" data-brain-pack-choices="">
          {found.map((pack) => pack.error ? (
            <p key={pack.pack} className="text-[12px] text-danger">{pack.pack || "pack.json"}: {pack.error}</p>
          ) : (
            <label key={pack.pack} className="flex items-start gap-2 text-[13px]">
              <input type="checkbox" className="mt-1" checked={chosen.includes(pack.pack)} onChange={() => toggle(pack.pack)} data-brain-pack-choice={pack.id} />
              <span className="flex min-w-0 flex-col">
                <span className="text-ink">{pack.name}{pack.version && <> <SettingsTag>{pack.version}</SettingsTag></>}{pack.installed && <> <SettingsTag>{t("brain.settings.packInstalled", { version: pack.installed })}</SettingsTag></>}</span>
                {pack.description && <span className="text-[12px] text-ink-secondary">{pack.description}</span>}
                {pack.requires && pack.requires.length > 0 && <span className="text-[12px] text-ink-secondary">{t("brain.settings.packNeeds", { packs: pack.requires.join(", ") })}</span>}
              </span>
            </label>
          ))}
          <span><button type="button" className="ui-button ui-button-sm" disabled={!chosen.length || busy !== null} onClick={() => void install()} data-brain-pack-install="">
            {busy === "install" ? t("brain.settings.installing") : t("brain.settings.installCount", { count: chosen.length })}
          </button></span>
        </div>
      ) : <p className="text-[12px] text-ink-secondary">{t("brain.settings.noPacksFound")}</p>)}
      {reports.map((report) => (
        <div key={report.id} className="flex flex-col gap-1 text-[13px]" data-brain-pack-report={report.id}>
          <span className="text-ink">{t("brain.settings.packInstalledReport", { name: report.name })}</span>
          <MissingPrograms programs={report.programs} />
          {report.needsAnswers && report.needsAnswers.length > 0 && <span className="text-[12px] text-ink-secondary">{t("brain.settings.packNeedsAnswers")}</span>}
        </div>
      ))}
    </div>
  );
}
