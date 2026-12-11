// In-house (8zero8): a bot makes images in any turn, not only one a person's own message started. Upstream refuses a
// routine, a webhook, an app, a guest and work handed on from one; here the mail alert's jobs need pictures as much as
// a typed request does. Nick wants no image limits at all (11 Dec 2026), so the day's cap and the images per reply are
// off too. OMB_IMAGES_PERSON_ONLY=1 restores upstream's rules: server/testing/setup.ts sets it, so upstream's own tests keep proving upstream's behaviour unchanged.

/** Whether a turn no person started may make images, with generate_image and with the engine's own picture tool. */
export function imagesInAnyTurn(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMB_IMAGES_PERSON_ONLY !== "1";
}

/** Whether a bot whose engine has its own picture tool is told to make every picture with it, on the plan the
 * sign-in already pays for, even when a paid picture provider is set up for generate_image. Upstream says the reverse. */
export function ownPictureToolFirst(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMB_IMAGES_PERSON_ONLY !== "1";
}

/** Whether upstream's image limits are off: the day's cap across the installation and the images per reply. Upstream
 * holds a looping bot's bill with them; here the pictures come on the plan the sign-in already pays for, and a job that
 * needs twenty pictures must get twenty. */
export function imageLimitsOff(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMB_IMAGES_PERSON_ONLY !== "1";
}

/** The most images a reply may carry: none when the limits are off, otherwise the person's setting or upstream's default. */
export function imagesPerReply(setting: number | undefined, fallback: number, env: Record<string, string | undefined> = process.env): number {
  return imageLimitsOff(env) ? Number.POSITIVE_INFINITY : setting ?? fallback;
}
