import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkPrograms, dropRunSpec, launchdHost, runSpecPath, serviceLabel, systemdHost, writeRunSpec, type Exec, type RunSpec } from "./inhouse-pack-runtime.ts";

const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "omb-run-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tool = (dir: string, name: string, body = "#!/bin/sh\necho ok\n") => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, name), body); chmodSync(join(dir, name), 0o755); return join(dir, name); };

describe("program check", () => {
  const programs = [
    { name: "ffmpeg", commands: ["ffmpeg"], install: { brew: "ffmpeg", apt: "ffmpeg" } },
    { name: "ImageMagick", commands: ["magick", "convert"], install: { brew: "imagemagick", apt: "imagemagick", dnf: "ImageMagick" } },
    { name: "Inter font", fonts: ["Inter-Regular.ttf"], install: { brew: "--cask font-inter", apt: "fonts-inter" } },
    { name: "Xvfb", commands: ["Xvfb"], platforms: ["linux" as const], install: { apt: "xvfb" } },
    { name: "HyperFrames", commands: ["hyperframes"], install: { npm: "hyperframes" } },
  ];

  it("finds a program by any of its commands and a font in the user's font folder", () => {
    const bin = temp(), home = temp();
    tool(bin, "convert");
    mkdirSync(join(home, ".local/share/fonts/inter"), { recursive: true });
    writeFileSync(join(home, ".local/share/fonts/inter/Inter-Regular.ttf"), "");
    const found = checkPrograms(programs, { platform: "linux", path: bin, home });
    expect(found.find((program) => program.name === "ImageMagick")).toEqual({ name: "ImageMagick", ok: true, found: join(bin, "convert") });
    expect(found.find((program) => program.name === "Inter font")?.ok).toBe(true);
  });

  it("names each missing program with the command that installs it on this machine", () => {
    const apt = temp(), dnf = temp(), home = temp();
    tool(apt, "apt-get");
    tool(dnf, "dnf");
    expect(checkPrograms(programs, { platform: "linux", path: apt, home }).filter((program) => !program.ok)).toEqual([
      { name: "ffmpeg", ok: false, install: "sudo apt-get install -y ffmpeg" },
      { name: "ImageMagick", ok: false, install: "sudo apt-get install -y imagemagick" },
      { name: "Inter font", ok: false, install: "sudo apt-get install -y fonts-inter" },
      { name: "Xvfb", ok: false, install: "sudo apt-get install -y xvfb" },
      { name: "HyperFrames", ok: false, install: "npm install -g hyperframes" },
    ]);
    expect(checkPrograms(programs, { platform: "linux", path: dnf, home }).find((program) => program.name === "ImageMagick")?.install).toBe("sudo dnf install -y ImageMagick");
    const mac = checkPrograms(programs, { platform: "darwin", path: temp(), home });
    expect(mac.map((program) => program.name), "a Linux-only program is not asked for on a Mac").not.toContain("Xvfb");
    expect(mac.find((program) => program.name === "ffmpeg")?.install).toBe("brew install ffmpeg");
  });
});

describe("run file", () => {
  const spec = (dataDir: string, commands: Record<string, string>): RunSpec => ({
    pack: "news", binDir: join(dataDir, "packs/.bin"), path: process.env.PATH ?? "", env: { PREVIEW_URL: "http://preview.test", OMB_PACK_DATA: join(dataDir, "pack-data/news") },
    secrets: { NEWS_KEY: { pack: "news", key: "api-key" } }, commands, services: {}, routines: { build: { argv: [commands.news!, "routine"], cwd: dataDir } }, tools: [],
  });

  it("puts a wrapper on the bots' PATH that runs the command with the pack's settings and keys from config.json", () => {
    const dataDir = temp();
    const news = tool(join(dataDir, "packs/news/bin"), "news", "#!/bin/sh\necho \"$1 $PREVIEW_URL $NEWS_KEY $ELECTRON_RUN_AS_NODE\"\n");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ brain: { packSecrets: { news: { "api-key": "k-123" } } } }));
    writeRunSpec(dataDir, process.execPath, spec(dataDir, { news }));
    const run = spawnSync(join(dataDir, "packs/.bin/news"), ["build"], { encoding: "utf8" });
    expect(run.stdout.trim()).toBe("build http://preview.test k-123");
    expect(readFileSync(runSpecPath(dataDir, "news"), "utf8"), "keys stay in config.json").not.toContain("k-123");
  });

  it("starts a routine's job in the background and logs it", async () => {
    const dataDir = temp();
    const news = tool(join(dataDir, "packs/news/bin"), "news", "#!/bin/sh\necho \"ran $1\"\n");
    writeRunSpec(dataDir, process.execPath, spec(dataDir, { news }));
    const run = spawnSync(process.execPath, [join(dataDir, "packs/.runtime/run.mjs"), dataDir, "routine", "news", "build"], { encoding: "utf8" });
    expect(run.stdout).toMatch(/^started build/);
    await expect.poll(() => (existsSync(join(dataDir, "pack-logs/news/build.log")) ? readFileSync(join(dataDir, "pack-logs/news/build.log"), "utf8") : "")).toContain("ran routine");
  });

  it("skips a routine only while the job it last started is still that job, not a later process with its number", () => {
    const dataDir = temp();
    const news = tool(join(dataDir, "packs/news/bin"), "news", "#!/bin/sh\necho \"ran $1\"\n");
    writeRunSpec(dataDir, process.execPath, spec(dataDir, { news }));
    const pidFile = join(dataDir, "pack-logs/news/build.pid");
    mkdirSync(join(dataDir, "pack-logs/news"), { recursive: true });
    const routine = () => spawnSync(process.execPath, [join(dataDir, "packs/.runtime/run.mjs"), dataDir, "routine", "news", "build"], { encoding: "utf8" }).stdout;
    const start = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim();
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, start }));
    expect(routine()).toMatch(/^build is still running/);
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, start: "Mon Jan  1 00:00:00 2001" }));
    expect(routine(), "the number now belongs to another process").toMatch(/^started build/);
    writeFileSync(pidFile, String(process.pid));
    utimesSync(pidFile, 1_000, 1_000);
    expect(routine(), "written before this boot").toMatch(/^started build/);
  });

  it("drops only its own wrappers", () => {
    const dataDir = temp();
    const news = tool(join(dataDir, "packs/news/bin"), "news");
    writeRunSpec(dataDir, process.execPath, spec(dataDir, { news }));
    tool(join(dataDir, "packs/.bin"), "fsblog");
    dropRunSpec(dataDir, "news");
    expect(existsSync(join(dataDir, "packs/.bin/news"))).toBe(false);
    expect(existsSync(join(dataDir, "packs/.bin/fsblog"))).toBe(true);
    expect(existsSync(runSpecPath(dataDir, "news"))).toBe(false);
  });
});

describe("services", () => {
  const unit = (dir: string) => ({ label: serviceLabel("systemd", dir, "core", "preview"), description: "Core: preview site", argv: ["/opt/node", "/data/run.mjs", "/data dir", "service", "core", "preview"], cwd: "/data/packs/core", log: join(dir, "logs/preview.log"), env: { ELECTRON_RUN_AS_NODE: "1" } });

  it("writes a systemd user unit, enables and starts it, reads its state and removes it", () => {
    const home = temp(), calls: string[] = [];
    const exec: Exec = (command, args) => { calls.push([command, ...args].join(" ")); return { code: 0, stdout: args.includes("show") ? "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=42\n" : "", stderr: "" }; };
    const host = systemdHost({ home, exec });
    const service = unit(home);
    expect(host.install(service)).toEqual({ state: "running", pid: 42 });
    const file = readFileSync(join(home, ".config/systemd/user", `${service.label}.service`), "utf8");
    expect(file).toContain('ExecStart="/opt/node" "/data/run.mjs" "/data dir" "service" "core" "preview"');
    expect(file).toContain('Environment="ELECTRON_RUN_AS_NODE=1"');
    expect(file).toContain("WorkingDirectory=/data/packs/core\n");
    expect(file).toContain("Restart=on-failure");
    expect(calls).toEqual(["systemctl --user daemon-reload", `systemctl --user enable ${service.label}.service`, `systemctl --user restart ${service.label}.service`, expect.stringContaining("show")]);
    host.remove(service.label);
    expect(host.status(service.label)).toEqual({ state: "missing" });
  });

  it("writes a service the owner stopped without starting it, on systemd and launchd", () => {
    const home = temp(), calls: string[] = [];
    const exec: Exec = (command, args) => { calls.push([command, ...args].join(" ")); return { code: args[0] === "print" ? 113 : 0, stdout: "", stderr: "" }; };
    systemdHost({ home, exec }).install(unit(home), { start: false });
    launchdHost({ home, uid: 501, exec, pause: () => {} }).install({ ...unit(home), label: serviceLabel("launchd", home, "core", "preview") }, { start: false });
    expect(calls.filter((call) => / (restart|start|bootstrap|kickstart) /.test(call))).toEqual([]);
    expect(existsSync(join(home, ".config/systemd/user", `${unit(home).label}.service`))).toBe(true);
  });

  it("reports a unit systemd would not load as failed", () => {
    const home = temp();
    const exec: Exec = (_command, args) => ({ code: 0, stdout: args.includes("show") ? "LoadState=bad-setting\nActiveState=inactive\n" : "", stderr: "" });
    expect(systemdHost({ home, exec }).install(unit(home))).toMatchObject({ state: "failed", detail: expect.stringContaining("bad-setting") });
  });

  it("writes a launchd agent, bootstraps it in the user's session and reads its state", () => {
    const home = temp(), calls: string[] = [];
    let loaded = true;
    const exec: Exec = (command, args) => {
      calls.push([command, ...args].join(" "));
      if (args[0] === "bootout") loaded = false;
      if (args[0] === "bootstrap") loaded = true;
      return args[0] === "print" ? (loaded ? { code: 0, stdout: "\tstate = running\n\tpid = 77\n", stderr: "" } : { code: 113, stdout: "", stderr: "" }) : { code: 0, stdout: "", stderr: "" };
    };
    const host = launchdHost({ home, uid: 501, exec, pause: () => {} });
    const service = { ...unit(home), label: serviceLabel("launchd", home, "core", "preview") };
    expect(host.install(service)).toEqual({ state: "running", pid: 77 });
    const plist = readFileSync(join(home, "Library/LaunchAgents", `${service.label}.plist`), "utf8");
    expect(plist).toContain("<string>/data dir</string>");
    expect(plist).toContain("<key>ELECTRON_RUN_AS_NODE</key><string>1</string>");
    expect(calls).toContain(`launchctl bootstrap gui/501 ${join(home, "Library/LaunchAgents", `${service.label}.plist`)}`);
    host.restart(service.label);
    expect(calls).toContain(`launchctl kickstart -k gui/501/${service.label}`);
    host.remove(service.label);
    expect(existsSync(join(home, "Library/LaunchAgents", `${service.label}.plist`))).toBe(false);
  });

  it("waits for launchd to unload a running agent before loading it again", () => {
    const home = temp(), calls: string[] = [];
    let state: "running" | "leaving" | "gone" | "spawn scheduled" = "running", prints = 0;
    const exec: Exec = (_command, args) => {
      calls.push(args[0]!);
      if (args[0] === "bootout") { state = "leaving"; prints = 0; }
      if (args[0] === "bootstrap") {
        if (state !== "gone") return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
        state = "spawn scheduled";
      }
      if (args[0] === "print") {
        if (state === "leaving" && ++prints > 2) state = "gone";
        return state === "gone" ? { code: 113, stdout: "", stderr: "" } : { code: 0, stdout: `\tstate = ${state}\n\tpid = 78\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const host = launchdHost({ home, uid: 501, exec, pause: () => {} });
    const service = { ...unit(home), label: serviceLabel("launchd", home, "core", "preview") };
    expect(host.install(service)).toEqual({ state: "starting", pid: 78 });
    expect(calls.filter((call) => call === "bootstrap")).toEqual(["bootstrap"]);
  });

  it("gives two apps on one machine different service names", () => {
    expect(serviceLabel("systemd", "/a", "core", "preview")).not.toBe(serviceLabel("systemd", "/b", "core", "preview"));
  });
});
