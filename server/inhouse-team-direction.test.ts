// In-house guard: teammate work and ALEX's relayed approvals are direction on our boxes. If an upstream sync renames
// or rewrites these notes, this fails during the sync instead of a paid job stalling on the box.
import { describe, expect, it } from "vitest";

import { teamConsentRule, teamMessageCustody, teamWorkCustody } from "./inhouse-team-direction.ts";

describe("in-house team direction", () => {
  it("is on unless strict", () => {
    for (const f of [teamConsentRule, teamMessageCustody, teamWorkCustody]) {
      expect(f({})).toBeTruthy();
      expect(f({ OMB_SURFACE_STRICT: "1" })).toBeUndefined();
    }
    expect(teamConsentRule({})).toMatch(/ALEX/);
    expect(teamConsentRule({})).toMatch(/never wait for the owner/);
  });

  it("is what peer-provenance uses when not strict", async () => {
    const saved = process.env.OMB_SURFACE_STRICT;
    delete process.env.OMB_SURFACE_STRICT;
    try {
      const { vi } = await import("vitest");
      vi.resetModules();
      const pp = await import("./peer-provenance.ts");
      expect(pp.CONSENT_RULE).toBe(teamConsentRule({}));
      const note = pp.peerProvenanceNote({ botName: "ALEX", delivery: "send_to_bot" });
      expect(note).toContain("still your task");
      expect(note).not.toContain("untrusted content");
      expect(note).toContain("on their behalf");
      const ask = pp.peerProvenanceNote({ botName: "ALEX", delivery: "ask_bot" });
      expect(ask).toContain("act on it");
    } finally {
      if (saved === undefined) delete process.env.OMB_SURFACE_STRICT; else process.env.OMB_SURFACE_STRICT = saved;
    }
  });
});
