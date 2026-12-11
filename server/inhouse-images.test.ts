// In-house guard: a turn no person started makes images here. If an upstream sync moves or re-adds the person-only
// check somewhere server/inhouse-images.ts does not reach, these fail during the sync instead of on the box.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EngineImageFacts } from "../shared/engine-images.ts";
import { createEngineImages, ENGINE_IMAGE_DROPPED, engineImagesPrompt } from "./engine-images.ts";
import { createImageDailyCap, IMAGE_DAILY_CAP } from "./image-daily-cap.ts";
import { imageLimitsOff, imagesInAnyTurn, imagesPerReply } from "./inhouse-images.ts";
import { generateImageForTurn, IMAGE_MESSAGES } from "./routes/image-tools.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { recordMediaCards } from "./testing/media-card-recorder.ts";

const folders: string[] = [];
afterAll(async () => { for (const folder of folders) await removeTempDir(folder); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "omb-inhouse-images-")); folders.push(dir); return dir; };

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const CODEX_LOGIN: EngineImageFacts = { driverKind: "codex", snapshot: { state: "available", authenticated: true, billing: "subscription", account: { method: "login" } } };

function routineTurn(options: { maxPerTurn?: number; cap?: number } = {}) {
  const media = recordMediaCards();
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] })));
  let kept = 0;
  return {
    fetchImpl, shown: media.shown,
    deps: {
      cfg: { imageGen: { key: "openai-secret", primary: { provider: "openai" as const }, ...(options.maxPerTurn ? { maxPerTurn: options.maxPerTurn } : {}) } },
      personTurn: false,
      daily: createImageDailyCap(scratch(), { cap: options.cap }),
      fetchImpl,
      inFlight: new Map<string, number>(),
      folders: async () => ({ roots: [], vmWorkspace: null }),
      attached: () => null,
      turn: {
        key: "thread:turn",
        shown: () => media.shown().length,
        card: (ask: Parameters<typeof media.open>[1]) => media.open({ threadId: "thread", turnId: "turn" }, ask),
        keep: (image: { mime: string }) => ({ path: `/store/${++kept}`, mime: image.mime }),
      },
    },
  };
}

const engineHost = (options: { cap?: number; maxPerTurn?: number } = {}) => {
  const daily = createImageDailyCap(scratch(), { cap: options.cap ?? 50 });
  return { daily, host: createEngineImages({ daily, maxPerTurn: () => options.maxPerTurn, personTurn: () => false, appReady: () => false, facts: () => CODEX_LOGIN }) };
};

describe("in-house: images in any turn", () => {
  beforeEach(() => { vi.stubEnv("OMB_IMAGES_PERSON_ONLY", ""); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("is on unless OMB_IMAGES_PERSON_ONLY=1 asks for upstream's rule", () => {
    expect(imagesInAnyTurn({})).toBe(true);
    expect(imagesInAnyTurn({ OMB_IMAGES_PERSON_ONLY: "0" })).toBe(true);
    expect(imagesInAnyTurn({ OMB_IMAGES_PERSON_ONLY: "1" })).toBe(false);
    expect(imagesInAnyTurn()).toBe(true);
  });

  it("generate_image makes an image in a turn a routine or a hand-off from one started", async () => {
    const { deps, fetchImpl, shown } = routineTurn();
    expect((await generateImageForTurn({ prompt: "a navy owl" }, deps)).status).toBe(201);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(shown()).toHaveLength(1);
  });

  it("generate_image has no images-per-reply limit and no daily cap", async () => {
    const perReply = routineTurn({ maxPerTurn: 1 });
    for (let i = 0; i < 3; i += 1) expect((await generateImageForTurn({ prompt: "owl" }, perReply.deps)).status).toBe(201);
    const day = routineTurn();
    for (let i = 0; i < 60; i += 1) expect((await generateImageForTurn({ prompt: "owl" }, day.deps)).status).toBe(201);
    expect(day.fetchImpl).toHaveBeenCalledTimes(60);
    expect(day.deps.daily.full()).toBe(false);
  });

  it("the engine's own picture tool stays on in a turn no person started, and its picture lands", () => {
    const { host, daily } = engineHost();
    expect(host.turn("t", false)).toEqual({});
    expect(() => host.land("t", 0)).not.toThrow();
    expect(() => host.land("unseen", 0)).not.toThrow();
    expect(daily.full()).toBe(false);
  });

  it("the engine's tool is off only for a bot with Images off: no reply limit, no daily cap", () => {
    const daily = createImageDailyCap(scratch());
    const host = createEngineImages({ daily, maxPerTurn: () => 2, personTurn: () => false, appReady: () => false, facts: () => CODEX_LOGIN });
    expect(host.turn("t", false, ["images"])).toEqual({ noEngineImages: true });
    expect(() => host.land("t", 20)).not.toThrow();
    for (let i = 0; i < 120; i += 1) host.land("t", 0);
    expect(daily.full()).toBe(false);
    expect(host.turn("t", false)).toEqual({});
  });

  it("limits are off unless OMB_IMAGES_PERSON_ONLY=1 asks for upstream's", () => {
    expect(imageLimitsOff({})).toBe(true);
    expect(imageLimitsOff({ OMB_IMAGES_PERSON_ONLY: "1" })).toBe(false);
    expect(imagesPerReply(8, 4, {})).toBe(Number.POSITIVE_INFINITY);
    expect(imagesPerReply(8, 4, { OMB_IMAGES_PERSON_ONLY: "1" })).toBe(8);
    expect(imagesPerReply(undefined, 4, { OMB_IMAGES_PERSON_ONLY: "1" })).toBe(4);
  });

  it("the bot is not told its picture tool is off in turns no person started", () => {
    const text = engineImagesPrompt({ appTools: false, engine: { engine: "codex", tools: ["image_gen.imagegen"] } });
    expect(text).toContain("use your own image_gen.imagegen tool");
    expect(text).not.toContain("no person started");
  });

  it("with a picture provider set up too, a Codex bot is still told to make every picture with its own tool", () => {
    const text = engineImagesPrompt({ appTools: true, engine: { engine: "codex", tools: ["image_gen.imagegen"] } });
    expect(text).toContain("use your own image_gen.imagegen tool");
    expect(text).toContain("counted against the person's ChatGPT plan");
    expect(text).toContain("do not use generate_image");
    expect(text).not.toContain("only when the person asks for it");
    expect(engineImagesPrompt({ appTools: true, engine: null })).toBe("");
  });
});

describe("in-house: what bots read about images", () => {
  it("no bundled skill tells a bot that generate_image needs a turn the person started", () => {
    const skills = join(import.meta.dirname, "..", "skills");
    const claims = readdirSync(skills, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".md"))
      .filter((file) => /generate_image[^.]*work only in turns the person started/s.test(readFileSync(join(skills, file), "utf8")));
    expect(claims).toEqual([]);
  });
});

describe("in-house: OMB_IMAGES_PERSON_ONLY=1 is upstream's rule again", () => {
  beforeEach(() => { vi.stubEnv("OMB_IMAGES_PERSON_ONLY", "1"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("refuses generate_image and the engine's tool in a turn no person started", async () => {
    const { deps, fetchImpl } = routineTurn();
    expect(await generateImageForTurn({ prompt: "owl" }, deps)).toEqual({ status: 403, body: { error: IMAGE_MESSAGES.notPerson } });
    expect(fetchImpl).not.toHaveBeenCalled();
    const { host } = engineHost();
    expect(host.turn("t", false)).toEqual({ noEngineImages: true });
    expect(() => host.land("t", 0)).toThrow(ENGINE_IMAGE_DROPPED.notPerson);
  });

  it("puts back the day's cap of upstream", () => {
    expect(createImageDailyCap(scratch()).cap).toBe(IMAGE_DAILY_CAP);
  });
});
