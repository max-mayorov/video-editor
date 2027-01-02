/**
 * The Claude models that find Moments, with their Message Batches API prices in dollars per million tokens, from
 * https://platform.claude.com/docs/en/about-claude/pricing on 2027-01-02. Change them here.
 */
export interface Model {
  id: string;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** A prompt of more tokens than this pays the higher prices of `longPrompt`. */
  longPrompt: { overTokens: number; inputUsdPerMillion: number; outputUsdPerMillion: number } | null;
}

/** Scans all stills that are sent. */
export const FIRST_PASS: Model = {
  id: "claude-haiku-5-5",
  inputUsdPerMillion: 0.05,
  outputUsdPerMillion: 0.25,
  longPrompt: { overTokens: 100_000, inputUsdPerMillion: 0.25, outputUsdPerMillion: 1.25 },
};

/** Checks only the most promising Moments of the first pass. */
export const SHORTLIST: Model = {
  id: "claude-sonnet-5-6",
  inputUsdPerMillion: 1,
  outputUsdPerMillion: 5,
  longPrompt: null,
};

/**
 * The most that finding the Moments of one Outing may ever cost, for both passes together. The cap is €1, but Claude
 * bills in dollars. Counting €1 as $1 stays under the cap as long as a euro is worth more than a dollar.
 */
export const CAP_USD = 1;

/** What a request costs with this many tokens, or the most it can cost when they are the most it can use. */
export function costOf(model: Model, inputTokens: number, outputTokens: number): number {
  const prices = model.longPrompt && inputTokens > model.longPrompt.overTokens ? model.longPrompt : model;
  return (inputTokens * prices.inputUsdPerMillion + outputTokens * prices.outputUsdPerMillion) / 1_000_000;
}
