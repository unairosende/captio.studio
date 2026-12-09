/**
 * The Claude model every call uses: translation, and what a project learns
 * from its corrections.
 *
 * Chosen for how its subtitles read (Unai's call, 2026-12-09), knowing it costs
 * several times what Gemini does per batch. Thinking cannot be turned off on
 * this model; effort is the only dial, and `low` keeps short work from paying
 * for reasoning it does not need.
 */
export const CLAUDE_MODEL = 'claude-opus-5-5'
