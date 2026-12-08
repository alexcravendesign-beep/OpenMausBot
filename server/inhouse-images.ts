// In-house (8zero8): a bot makes images in any turn, not only one a person's own message started. Upstream refuses a
// routine, a webhook, an app, a guest and work handed on from one; here the mail alert's jobs need pictures as much as
// a typed request does. The images per reply and the day's cap still hold. OMB_IMAGES_PERSON_ONLY=1 restores upstream's
// rule: server/testing/setup.ts sets it, so upstream's own tests keep proving upstream's behaviour unchanged.

/** Whether a turn no person started may make images, with generate_image and with the engine's own picture tool. */
export function imagesInAnyTurn(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMB_IMAGES_PERSON_ONLY !== "1";
}
