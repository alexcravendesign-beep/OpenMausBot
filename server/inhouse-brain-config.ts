import { z } from "zod";

/** In-house: config.json `brain`, the team brain. `dir` defaults to <data>/brain; `remote` is a git address (a private
 * GitHub repository, say) and `token` the HTTPS token that reaches it, write-only; `syncMinutes` how often both copies
 * are brought level, 0 for never; `emailDomains` the company's own domains a lesson may name; `recall` off keeps brain
 * pages out of auto-recall; `promptOff` the bot ids whose prompt leaves out the always-loaded block; `alwaysPages` the
 * pages in that block, in place of the hard rules and every page marked `always: true`; `rulesPeopleOnly` keeps bots'
 * brain tools from changing anything under Rules/; `packTokens` each installed pack's HTTPS token by pack id, with the repo it
 * reaches, write-only, and only ever sent to that repo; `packSecrets` the keys and passwords a pack's setup questions asked for, by
 * pack id and question id, write-only, read by the pack's commands, routines and services when they start. */
export const brainConfigSchema = z.object({
  enabled: z.boolean().optional(),
  dir: z.string().trim().max(1024).optional(),
  remote: z.string().trim().max(2048).optional(),
  branch: z.string().trim().max(100).optional(),
  token: z.string().trim().max(1024).optional(),
  syncMinutes: z.number().int().min(0).max(1440).optional(),
  emailDomains: z.array(z.string().trim().min(1).max(253)).max(20).optional(),
  recall: z.boolean().optional(),
  promptOff: z.array(z.string().trim().min(1).max(100)).max(500).optional(),
  alwaysPages: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
  rulesPeopleOnly: z.boolean().optional(),
  packTokens: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), z.object({ repo: z.string().trim().min(1).max(2048), token: z.string().trim().min(1).max(1024) })).optional(),
  packSecrets: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), z.record(z.string().regex(/^[a-z0-9-]{1,40}$/), z.string().min(1).max(4000))).optional(),
});

export type BrainConfig = z.output<typeof brainConfigSchema>;
export interface PackToken { repo: string; token: string }
