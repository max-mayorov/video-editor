import Anthropic, { APIConnectionError, AuthenticationError, PermissionDeniedError } from "@anthropic-ai/sdk";
import { setTimeout } from "node:timers/promises";
import { FIRST_PASS } from "./models.ts";
import { type Claude, ClaudeError } from "./claude.ts";

/** How often to look whether a batch has ended. Batches take minutes to hours. */
const SECONDS_BETWEEN_LOOKS = 60;

const NO_KEY =
  "The editor has no Claude API key. Set ANTHROPIC_API_KEY, or sign in with “ant auth login”, then start the editor again.";

/**
 * The real Claude API, with the key that the official SDK finds on this Mac: ANTHROPIC_API_KEY, or the sign-in of
 * `ant auth login`. The editor never saves, shows or logs it.
 */
export function claudeOnThisMac(): Claude {
  let client: Anthropic | null = null;
  let isUsable = false;
  const clientOrProblem = (): Anthropic => {
    try {
      client ??= new Anthropic({ logLevel: "off" });
      return client;
    } catch {
      throw new ClaudeError(NO_KEY);
    }
  };
  const explain = (error: unknown): never => {
    if (error instanceof ClaudeError) throw error;
    if (error instanceof AuthenticationError || error instanceof PermissionDeniedError) {
      throw new ClaudeError("Claude didn't accept the editor's API key. Check it, then start the editor again.");
    }
    if (error instanceof APIConnectionError) throw new ClaudeError("Claude can't be reached. Is this Mac online?");
    if (error instanceof Anthropic.AnthropicError && !(error instanceof Anthropic.APIError)) throw new ClaudeError(NO_KEY);
    throw error;
  };

  return {
    async problem() {
      if (isUsable) return null;
      try {
        // Free, and sends nothing of the Outing.
        await clientOrProblem().models.retrieve(FIRST_PASS.id);
        isUsable = true;
        return null;
      } catch (error) {
        try {
          return explain(error);
        } catch (explained) {
          if (explained instanceof ClaudeError) return explained.message;
          return "Claude can't be used right now. Try again later.";
        }
      }
    },

    async submit(requests, signal) {
      try {
        const batch = await clientOrProblem().messages.batches.create(
          { requests: requests.map(({ customId, params }) => ({ custom_id: customId, params })) },
          { signal },
        );
        return batch.id;
      } catch (error) {
        signal.throwIfAborted();
        return explain(error);
      }
    },

    async results(batchId, signal) {
      try {
        const claude = clientOrProblem();
        while ((await claude.messages.batches.retrieve(batchId, {}, { signal })).processing_status !== "ended") {
          await setTimeout(SECONDS_BETWEEN_LOOKS * 1000, undefined, { signal });
        }
        const results = [];
        for await (const result of await claude.messages.batches.results(batchId, {}, { signal })) results.push(result);
        return results;
      } catch (error) {
        signal.throwIfAborted();
        return explain(error);
      }
    },
  };
}
