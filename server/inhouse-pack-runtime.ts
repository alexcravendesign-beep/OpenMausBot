// In-house: what a pack runs on the machine beside the app. Its commands go on the bots' PATH through one runner, its
// routines run that runner from an upstream routine script, and its services are launchd agents on macOS and systemd
// user units on Linux. The runner reads the pack's run file and the app's config.json each time, so a changed setup
// answer or key reaches the next run without rewriting any unit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { z } from "zod";

export type Platform = "darwin" | "linux";
const platformSchema = z.array(z.enum(["darwin", "linux"])).min(1).max(2).optional();
const commandName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,47}$/);

/** A program a pack needs: found when any of `commands` is on PATH, any of `fonts` is in the system's font folders, or
 * any of `paths` (such as a macOS app bundle) exists. */
export const programSchema = z.object({
  name: z.string().trim().min(1).max(60),
  commands: z.array(commandName).min(1).max(5).optional(),
  fonts: z.array(z.string().regex(/^[\w][\w .-]{0,99}\.(ttf|otf|ttc)$/i)).min(1).max(5).optional(),
  paths: z.array(z.string().regex(/^\/[^\0]{1,300}$/)).min(1).max(5).optional(),
  platforms: platformSchema,
  install: z.object({
    brew: z.string().trim().max(200).optional(),
    apt: z.string().trim().max(200).optional(),
    dnf: z.string().trim().max(200).optional(),
    npm: z.string().trim().max(200).optional(),
    note: z.string().trim().max(400).optional(),
  }).strict(),
}).strict().refine((program) => Boolean(program.commands?.length || program.fonts?.length || program.paths?.length), "needs commands, fonts or paths");
export type PackProgram = z.output<typeof programSchema>;

export interface ProgramCheck { name: string; ok: boolean; found?: string; install?: string }

export const currentPlatform = (): Platform | null => (process.platform === "darwin" || process.platform === "linux" ? process.platform : null);

function onPath(command: string, path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, command);
    try { accessSync(full, constants.X_OK); if (statSync(full).isFile()) return full; } catch { continue; }
  }
  return null;
}

function fontDirs(platform: Platform, home: string): string[] {
  return platform === "darwin"
    ? ["/System/Library/Fonts", "/Library/Fonts", join(home, "Library/Fonts"), "/opt/homebrew/share/fonts", "/usr/local/share/fonts"]
    : ["/usr/share/fonts", "/usr/local/share/fonts", join(home, ".local/share/fonts"), join(home, ".fonts")];
}

function findFile(roots: readonly string[], names: ReadonlySet<string>): string | null {
  const walk = (dir: string, depth: number): string | null => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const entry of entries) if (entry.isFile() && names.has(entry.name.toLowerCase())) return join(dir, entry.name);
    if (depth >= 6) return null;
    for (const entry of entries) if (entry.isDirectory()) { const found = walk(join(dir, entry.name), depth + 1); if (found) return found; }
    return null;
  };
  for (const root of roots) { const found = walk(root, 0); if (found) return found; }
  return null;
}

/** The command that installs `program` here, or its note when no package manager on this machine has it. */
export function installCommand(program: PackProgram, platform: Platform, path: string): string | undefined {
  const { brew, apt, dnf, npm, note } = program.install;
  if (platform === "darwin" && brew) return `brew install ${brew}`;
  if (platform === "linux") {
    if (apt && (onPath("apt-get", path) || !onPath("dnf", path))) return `sudo apt-get install -y ${apt}`;
    if ((dnf ?? apt) && onPath("dnf", path)) return `sudo dnf install -y ${dnf ?? apt}`;
  }
  if (npm) return `npm install -g ${npm}`;
  return note;
}

export function checkPrograms(programs: readonly PackProgram[], options: { platform?: Platform | null; path?: string; home?: string } = {}): ProgramCheck[] {
  const platform = options.platform === undefined ? currentPlatform() : options.platform;
  const path = options.path ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.HOME ?? "";
  if (!platform) return [];
  return programs.filter((program) => !program.platforms || program.platforms.includes(platform)).map((program) => {
    const found = program.commands?.map((command) => onPath(command, path)).find(Boolean)
      ?? (program.fonts ? findFile(fontDirs(platform, home), new Set(program.fonts.map((font) => font.toLowerCase()))) : null)
      ?? program.paths?.find((file) => existsSync(file));
    if (found) return { name: program.name, ok: true, found };
    const install = installCommand(program, platform, path);
    return { name: program.name, ok: false, ...(install ? { install } : {}) };
  });
}

/** What the runner reads for one pack: its environment, and the argv of each command, service and routine. */
export interface RunSpec {
  pack: string;
  binDir: string;
  path: string;
  env: Record<string, string>;
  /** Environment variable to the pack and question whose secret answer fills it, read from config.json at run time. */
  secrets: Record<string, { pack: string; key: string }>;
  commands: Record<string, string>;
  services: Record<string, { argv: string[]; cwd: string; repeatSeconds?: number }>;
  routines: Record<string, { argv: string[]; cwd: string }>;
  /** The commands bots call as brain tools; `argv` runs the command through the runner. */
  tools: Array<{ name: string; description: string; argv: string[]; timeoutSeconds?: number }>;
  toolsFolder?: string;
}

export const runSpecPath = (dataDir: string, pack: string) => join(dataDir, "pack-state", `${pack}.run.json`);
export const runtimeDir = (dataDir: string) => join(dataDir, "packs", ".runtime");
export const runnerPath = (dataDir: string) => join(runtimeDir(dataDir), "run.mjs");
export const packBinDir = (dataDir: string) => join(dataDir, "packs", ".bin");
export const packLogDir = (dataDir: string, pack: string) => join(dataDir, "pack-logs", pack);
export const packDataDir = (dataDir: string, pack: string) => join(dataDir, "pack-data", pack);

const RUNNER = String.raw`#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [dataDir, mode, pack, name, ...rest] = process.argv.slice(2);
const fail = (text) => { console.error(text); process.exit(2); };
let spec;
try { spec = JSON.parse(fs.readFileSync(path.join(dataDir, "pack-state", pack + ".run.json"), "utf8")); } catch { fail("The pack " + pack + " is not installed in this app."); }
let stored = {};
try { stored = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).brain?.packSecrets ?? {}; } catch {}
const env = { ...process.env, ...spec.env, PATH: [spec.binDir, path.dirname(process.execPath), spec.path].join(path.delimiter) };
delete env.ELECTRON_RUN_AS_NODE;
for (const [variable, from] of Object.entries(spec.secrets)) { const value = stored[from.pack]?.[from.key]; if (value) env[variable] = value; }
const entry = mode === "exec" ? (spec.commands[name] ? { argv: [spec.commands[name], ...rest], cwd: process.cwd() } : null)
  : mode === "service" ? spec.services[name] : mode === "routine" ? spec.routines[name] : null;
if (!entry) fail("The pack " + pack + " has no " + (mode === "exec" ? "command" : mode) + " " + name + ".");
fs.mkdirSync(env.OMB_PACK_DATA, { recursive: true });
function startOf(pid) {
  const shown = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", windowsHide: true });
  return shown.status === 0 ? shown.stdout.trim() : "";
}
function lastRun(file) {
  let last;
  try {
    if (fs.statSync(file).mtimeMs < Date.now() - os.uptime() * 1000) return 0;
    last = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch { return 0; }
  const pid = typeof last === "number" ? last : last?.pid;
  if (!(pid > 0)) return 0;
  try { process.kill(pid, 0); } catch { return 0; }
  return !last.start || startOf(pid) === last.start ? pid : 0;
}
if (mode === "routine") {
  const logs = path.join(dataDir, "pack-logs", pack);
  fs.mkdirSync(logs, { recursive: true });
  const pidFile = path.join(logs, name + ".pid");
  const running = lastRun(pidFile);
  if (running) { console.log(name + " is still running (pid " + running + ")"); process.exit(0); }
  const log = fs.openSync(path.join(logs, name + ".log"), "a");
  fs.writeSync(log, "== " + new Date().toISOString() + " " + name + " started\n");
  const child = spawn(entry.argv[0], entry.argv.slice(1), { cwd: entry.cwd, env, detached: true, stdio: ["ignore", log, log], windowsHide: true });
  child.on("error", (error) => { fs.writeSync(log, name + " could not start: " + error.message + "\n"); process.exit(1); });
  if (child.pid) { fs.writeFileSync(pidFile, JSON.stringify({ pid: child.pid, start: startOf(child.pid) })); child.unref(); console.log("started " + name + " (pid " + child.pid + ")"); process.exit(0); }
} else if (mode === "service" && entry.repeatSeconds) {
  let child = null, stopping = false;
  const again = () => { child = null; if (!stopping) setTimeout(tick, entry.repeatSeconds * 1000); };
  const tick = () => {
    if (stopping) return;
    child = spawn(entry.argv[0], entry.argv.slice(1), { cwd: entry.cwd, env, stdio: "inherit", windowsHide: true });
    child.on("error", (error) => { console.error(name + " could not start: " + error.message); again(); });
    child.on("exit", again);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => { stopping = true; if (child) child.on("exit", () => process.exit(0)).kill(signal); else process.exit(0); });
  tick();
} else {
  const child = spawn(entry.argv[0], entry.argv.slice(1), { cwd: entry.cwd, env, stdio: "inherit", windowsHide: true });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => fail(name + " could not start: " + error.message));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
`;

/** The app's Node may be Electron's binary, which runs a script as plain Node only with this set (Electron 30+). */
export const RUN_AS_NODE_ENV = { ELECTRON_RUN_AS_NODE: "1" } as const;
const RUN_AS_NODE = "ELECTRON_RUN_AS_NODE=1";

const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Writes the runner, once per start, and keeps it executable. */
export function writeRunner(dataDir: string): string {
  mkdirSync(runtimeDir(dataDir), { recursive: true });
  const file = runnerPath(dataDir);
  if (!existsSync(file) || readFileSync(file, "utf8") !== RUNNER) writeFileSync(file, RUNNER, { mode: 0o755 });
  return file;
}

/** The argv that runs one of the pack's entries through the runner. */
export const runnerArgv = (dataDir: string, node: string, mode: "exec" | "service" | "routine", pack: string, name: string) => [node, runnerPath(dataDir), dataDir, mode, pack, name];

/** Writes the pack's run file and its commands' wrappers on the bots' PATH; drops wrappers it no longer has. */
export function writeRunSpec(dataDir: string, node: string, spec: RunSpec, previous: readonly string[] = []): void {
  writeRunner(dataDir);
  mkdirSync(dirname(runSpecPath(dataDir, spec.pack)), { recursive: true });
  writeFileSync(runSpecPath(dataDir, spec.pack), JSON.stringify(spec, null, 2), { mode: 0o600 });
  mkdirSync(spec.binDir, { recursive: true });
  for (const name of previous) if (!(name in spec.commands)) dropWrapper(spec.binDir, spec.pack, name);
  for (const [name, file] of Object.entries(spec.commands)) {
    try { chmodSync(file, statSync(file).mode | 0o111); } catch { /* a missing command fails when it is run */ }
    const wrapper = join(spec.binDir, name);
    writeFileSync(wrapper, `#!/bin/sh\n# openmausbot pack ${spec.pack}\n${RUN_AS_NODE} exec ${runnerArgv(dataDir, node, "exec", spec.pack, name).map(shQuote).join(" ")} "$@"\n`, { mode: 0o755 });
  }
}

function dropWrapper(binDir: string, pack: string, name: string): void {
  const wrapper = join(binDir, name);
  try { if (readFileSync(wrapper, "utf8").includes(`# openmausbot pack ${pack}\n`)) rmSync(wrapper, { force: true }); } catch { /* already gone */ }
}

export function dropRunSpec(dataDir: string, pack: string): void {
  let spec: RunSpec | null = null;
  try { spec = JSON.parse(readFileSync(runSpecPath(dataDir, pack), "utf8")) as RunSpec; } catch { /* nothing written */ }
  for (const name of Object.keys(spec?.commands ?? {})) dropWrapper(spec!.binDir, pack, name);
  rmSync(runSpecPath(dataDir, pack), { force: true });
}

export type ServiceState = "running" | "starting" | "stopped" | "failed" | "missing" | "unsupported";
export interface ServiceStatus { state: ServiceState; detail?: string; pid?: number }
export interface ServiceUnit { label: string; description: string; argv: string[]; cwd: string; log: string; env?: Record<string, string> }
export interface ServiceHost {
  kind: "systemd" | "launchd" | "none";
  install(unit: ServiceUnit, options?: { start?: boolean }): ServiceStatus;
  start(label: string): ServiceStatus;
  stop(label: string): ServiceStatus;
  restart(label: string): ServiceStatus;
  remove(label: string): void;
  status(label: string): ServiceStatus;
}

export type Exec = (command: string, args: readonly string[]) => { code: number; stdout: string; stderr: string };
const runCommand: Exec = (command, args) => {
  const runtimeDir = process.platform === "linux" && !process.env.XDG_RUNTIME_DIR && typeof process.getuid === "function" ? { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` } : {};
  const done = spawnSync(command, args, { encoding: "utf8", timeout: 20_000, windowsHide: true, env: { ...process.env, ...runtimeDir } });
  return { code: done.status ?? (done.error ? 127 : 1), stdout: done.stdout ?? "", stderr: done.stderr ?? (done.error?.message ?? "") };
};

/** Unit labels carry a hash of the data folder, so two apps on one machine (or a test copy) never share a service. */
export const serviceLabel = (kind: ServiceHost["kind"], dataDir: string, pack: string, id: string) => {
  const tag = createHash("sha256").update(dataDir).digest("hex").slice(0, 6);
  return kind === "launchd" ? `com.openmausbot.${tag}.${pack}.${id}` : `omb-${tag}-${pack}-${id}`;
};

const systemdArg = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const tail = (file: string) => { try { return readFileSync(file, "utf8").trim().split("\n").slice(-3).join("\n").slice(-600); } catch { return undefined; } };

export function systemdHost(options: { home: string; exec?: Exec; configHome?: string }): ServiceHost {
  const runCtl = options.exec ?? runCommand;
  const unitDir = join(options.configHome ?? join(options.home, ".config"), "systemd", "user");
  const unitFile = (label: string) => join(unitDir, `${label}.service`);
  const ctl = (...args: string[]) => runCtl("systemctl", ["--user", ...args]);
  const logs = new Map<string, string>();
  const status = (label: string): ServiceStatus => {
    if (!existsSync(unitFile(label))) return { state: "missing" };
    const shown = ctl("show", `${label}.service`, "-p", "LoadState", "-p", "ActiveState", "-p", "SubState", "-p", "MainPID", "-p", "Result");
    const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(shown.stdout)?.[1]?.trim() ?? "";
    const loaded = field("LoadState"), active = field("ActiveState"), pid = Number(field("MainPID")) || undefined;
    if (loaded && loaded !== "loaded") return { state: "failed", detail: `systemd did not load the unit (${loaded}); see systemd-analyze --user verify ${unitFile(label)}` };
    const log = logs.get(label) ?? /StandardOutput=append:(.*)/.exec(readFileSync(unitFile(label), "utf8"))?.[1];
    const detail = tail(log ?? "");
    const state: ServiceState = active === "active" ? "running" : active === "activating" ? "starting" : active === "failed" ? "failed" : "stopped";
    return { state, ...(pid ? { pid } : {}), ...(state !== "running" && detail ? { detail } : {}) };
  };
  return {
    kind: "systemd",
    install(unit, options) {
      mkdirSync(unitDir, { recursive: true });
      mkdirSync(dirname(unit.log), { recursive: true });
      logs.set(unit.label, unit.log);
      writeFileSync(unitFile(unit.label), [
        "[Unit]", `Description=${unit.description.replace(/\n/g, " ")}`, "",
        "[Service]", `ExecStart=${unit.argv.map(systemdArg).join(" ")}`, `WorkingDirectory=${unit.cwd.replace(/%/g, "%%")}`,
        ...Object.entries(unit.env ?? {}).map(([key, value]) => `Environment=${systemdArg(`${key}=${value}`)}`),
        `StandardOutput=append:${unit.log}`, `StandardError=append:${unit.log}`, "Restart=on-failure", "RestartSec=5", "",
        "[Install]", "WantedBy=default.target", "",
      ].join("\n"));
      ctl("daemon-reload");
      ctl("enable", `${unit.label}.service`);
      if (options?.start !== false) ctl("restart", `${unit.label}.service`);
      return status(unit.label);
    },
    start(label) { ctl("start", `${label}.service`); return status(label); },
    stop(label) { ctl("stop", `${label}.service`); return status(label); },
    restart(label) { ctl("restart", `${label}.service`); return status(label); },
    remove(label) {
      ctl("disable", "--now", `${label}.service`);
      rmSync(unitFile(label), { force: true });
      ctl("daemon-reload");
      ctl("reset-failed", `${label}.service`);
    },
    status,
  };
}

const sleepSync = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function launchdHost(options: { home: string; uid: number; exec?: Exec; pause?: (ms: number) => void }): ServiceHost {
  const runCtl = options.exec ?? runCommand, pause = options.pause ?? sleepSync;
  const agentDir = join(options.home, "Library", "LaunchAgents");
  const plist = (label: string) => join(agentDir, `${label}.plist`);
  const domain = `gui/${options.uid}`;
  const status = (label: string): ServiceStatus => {
    if (!existsSync(plist(label))) return { state: "missing" };
    const shown = runCtl("launchctl", ["print", `${domain}/${label}`]);
    const log = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(readFileSync(plist(label), "utf8"))?.[1];
    const detail = tail(log ?? "");
    if (shown.code !== 0) return { state: "stopped", ...(detail ? { detail } : {}) };
    const state = /^\s*state = (.+?)\s*$/m.exec(shown.stdout)?.[1], pid = Number(/^\s*pid = (\d+)/m.exec(shown.stdout)?.[1]) || undefined;
    const exit = Number(/last exit code = (-?\d+)/.exec(shown.stdout)?.[1] ?? 0);
    const running = state === "running", starting = !running && (state?.startsWith("spawn") === true || pid !== undefined);
    return { state: running ? "running" : starting ? "starting" : exit ? "failed" : "stopped", ...(pid ? { pid } : {}), ...(!running && !starting && detail ? { detail } : {}) };
  };
  const loaded = (label: string) => runCtl("launchctl", ["print", `${domain}/${label}`]).code === 0;
  // launchctl bootout returns before the job has left the domain, and bootstrap fails until it has.
  const unload = (label: string) => {
    runCtl("launchctl", ["bootout", `${domain}/${label}`]);
    for (let wait = 0; wait < 30 && loaded(label); wait++) pause(100);
  };
  const load = (label: string) => {
    for (let attempt = 0; attempt < 10; attempt++) {
      if (runCtl("launchctl", ["bootstrap", domain, plist(label)]).code === 0 || loaded(label)) return;
      pause(200);
    }
  };
  return {
    kind: "launchd",
    install(unit, options) {
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(dirname(unit.log), { recursive: true });
      writeFileSync(plist(unit.label), [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        `<key>Label</key><string>${xml(unit.label)}</string>`,
        `<key>ProgramArguments</key><array>${unit.argv.map((part) => `<string>${xml(part)}</string>`).join("")}</array>`,
        `<key>WorkingDirectory</key><string>${xml(unit.cwd)}</string>`,
        ...(unit.env && Object.keys(unit.env).length ? [`<key>EnvironmentVariables</key><dict>${Object.entries(unit.env).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("")}</dict>`] : []),
        "<key>RunAtLoad</key><true/>",
        "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
        "<key>ThrottleInterval</key><integer>5</integer>",
        `<key>StandardOutPath</key><string>${xml(unit.log)}</string>`,
        `<key>StandardErrorPath</key><string>${xml(unit.log)}</string>`,
        "</dict></plist>", "",
      ].join("\n"));
      unload(unit.label);
      if (options?.start !== false) load(unit.label);
      return status(unit.label);
    },
    start(label) { if (!loaded(label)) load(label); else runCtl("launchctl", ["kickstart", `${domain}/${label}`]); return status(label); },
    stop(label) { unload(label); return status(label); },
    restart(label) {
      if (!loaded(label)) load(label);
      else runCtl("launchctl", ["kickstart", "-k", `${domain}/${label}`]);
      return status(label);
    },
    remove(label) { unload(label); rmSync(plist(label), { force: true }); },
    status,
  };
}

const NO_SERVICES = "This computer has no launchd or systemd user session, so the app can't run the pack's services.";
export const noServiceHost: ServiceHost = {
  kind: "none",
  install: () => ({ state: "unsupported", detail: NO_SERVICES }),
  start: () => ({ state: "unsupported", detail: NO_SERVICES }),
  stop: () => ({ state: "unsupported", detail: NO_SERVICES }),
  restart: () => ({ state: "unsupported", detail: NO_SERVICES }),
  remove: () => {},
  status: () => ({ state: "unsupported", detail: NO_SERVICES }),
};

/** launchd on macOS, systemd's user manager on Linux when it answers, otherwise none. */
export function detectServiceHost(options: { home: string; exec?: Exec } = { home: process.env.HOME ?? "" }): ServiceHost {
  const runCtl = options.exec ?? runCommand;
  if (process.platform === "darwin" && typeof process.getuid === "function") return launchdHost({ home: options.home, uid: process.getuid(), exec: runCtl });
  if (process.platform === "linux" && runCtl("systemctl", ["--user", "show-environment"]).code === 0) return systemdHost({ home: options.home, exec: runCtl, ...(process.env.XDG_CONFIG_HOME ? { configHome: process.env.XDG_CONFIG_HOME } : {}) });
  return noServiceHost;
}
