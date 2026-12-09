// In-house (8zero8): bots run command-line tools installed on this server for a named service (flowctl, which drives
// the box's own signed-in Flow Chrome) from their own shell, whatever computer their turn has. Upstream's surface lines
// ("do not substitute ... a shell-launched browser, or another automation path", "Works on is Off ... you cannot open
// a page") read to a Codex bot as a ban on flowctl, so GPT Designer refused Flow work its owner had asked for (9 Dec
// 2026) while Claude bots carried on. OMB_SURFACE_STRICT=1 restores upstream's wording: server/testing/setup.ts sets it,
// so upstream's own tests keep proving upstream's behaviour unchanged.

/** The sentence added after a turn's computer and browser lines, or "" under upstream's strict wording. */
export function hostToolsSentence(env: Record<string, string | undefined> = process.env): string {
  if (env.OMB_SURFACE_STRICT === "1") return "";
  return " Command-line tools installed on this server for a named service are ordinary tools, not a substitute for your screen: above all flowctl, which drives this server's own signed-in Flow Chrome for Google Flow. Run them from your own shell on this server (not inside the Local VM or another computer), whatever computer, browser or Works on setting this turn has and whichever conversation the job came in; the lines above about substitute automation paths, shell-launched browsers and screens you cannot use do not cover them. Your mounted computer and browser stay yours for everything else.";
}
