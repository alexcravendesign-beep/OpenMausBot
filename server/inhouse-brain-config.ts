import { z } from "zod";

/** In-house: config.json `brain`, the team brain. `dir` defaults to <data>/brain; `remote` is a git address (a private
 * GitHub repository, say) and `token` the HTTPS token that reaches it, write-only; `syncMinutes` how often both copies
 * are brought level; `emailDomains` the company's own domains a lesson may name; `recall` off keeps brain pages out of
 * auto-recall. */
export const brainConfigSchema = z.object({
  enabled: z.boolean().optional(),
  dir: z.string().trim().max(1024).optional(),
  remote: z.string().trim().max(2048).optional(),
  branch: z.string().trim().max(100).optional(),
  token: z.string().trim().max(1024).optional(),
  syncMinutes: z.number().int().min(1).max(1440).optional(),
  emailDomains: z.array(z.string().trim().min(1).max(253)).max(20).optional(),
  recall: z.boolean().optional(),
});

export type BrainConfig = z.output<typeof brainConfigSchema>;
