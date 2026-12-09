// In-house guard: every surface a bot can be given still tells it flowctl runs from its own shell on this server. If an
// upstream sync moves the surface wording out of surfacePrompt, this fails during the sync instead of on the box.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hostToolsSentence } from "./inhouse-host-tools.ts";
import { surfacePrompt } from "./surface.ts";

describe("in-house host tools", () => {
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.OMB_SURFACE_STRICT; delete process.env.OMB_SURFACE_STRICT; });
  afterEach(() => { if (saved === undefined) delete process.env.OMB_SURFACE_STRICT; else process.env.OMB_SURFACE_STRICT = saved; });

  it("names flowctl and the shell on this server", () => {
    expect(hostToolsSentence()).toMatch(/flowctl/);
    expect(hostToolsSentence()).toMatch(/own shell on this server/);
    expect(hostToolsSentence({ OMB_SURFACE_STRICT: "1" })).toBe("");
  });

  it("follows the no-substitute line on every surface", () => {
    const cases = [
      surfacePrompt({ computer: "vm", browser: false }, { pinned: "vm" }),
      surfacePrompt({ computer: "vm", browser: true }, { botOpened: true }),
      surfacePrompt({ computer: null, browser: true }),
      surfacePrompt({ computer: null, browser: false }),
      surfacePrompt({ computer: null, browser: false }, { note: " This bot's \"Works on\" setting is Off." }),
    ];
    for (const text of cases) {
      expect(text).toContain(hostToolsSentence());
      const ban = text.indexOf("a shell-launched browser, or another automation path");
      if (ban >= 0) expect(text.indexOf("flowctl")).toBeGreaterThan(ban);
    }
  });
});
