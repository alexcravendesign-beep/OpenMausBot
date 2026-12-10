import { z } from "zod";

/** In-house (10 Dec 2026): the web pages pinned beside the chat, kept here so every browser and computer that opens this
 * app shows the same ones. Each window still checks every entry itself (src/lib/web-panels.ts parseWebPanels). */
export const webPanelsSchema = z.array(z.object({
  id: z.string().min(1).max(64), name: z.string().max(80),
  url: z.string().max(4096).optional(),
  page: z.object({ botId: z.string().max(200), threadId: z.string().max(200), messageId: z.string().max(200) }).optional(),
})).max(6);
