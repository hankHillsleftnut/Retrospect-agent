/**
 * Who gets the story call. A list of user ids in STORY_USERS, and nobody by default.
 * There is no "everyone" value on purpose: turning this on for all is a decision, made in code.
 */
export function storyOn(userId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.STORY_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean).includes(userId);
}
