import Anthropic, { APIConnectionError, APIError, AuthenticationError, PermissionDeniedError } from "@anthropic-ai/sdk";
import { setTimeout } from "node:timers/promises";
import { FIRST_PASS } from "./models.ts";
import { type Claude, ClaudeError, NotSentError } from "./claude.ts";

/** How often to look whether a batch has ended. Batches take minutes to hours. */
const MS_BETWEEN_LOOKS = 60_000;

/** While Claude can't be reached, each pause is twice as long as the one before, up to this many times the first. */
const LONGEST_PAUSE = 30;

/** How often to try to send a batch that Claude is too busy to take. */
const MOST_TRIES_TO_SEND = 5;

const NO_KEY =
  "The editor has no Claude API key. Set ANTHROPIC_API_KEY, or sign in with “ant auth login”, then start the editor again.";

/** The connection was never made, so nothing can have arrived. */
const NEVER_CONNECTED = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"]);

/**
 * The real Claude API, with the key that the official SDK finds on this Mac: ANTHROPIC_API_KEY, or the sign-in of
 * `ant auth login`. The editor never saves, shows or logs it.
 */
export function claudeOnThisMac({ msBetweenLooks = MS_BETWEEN_LOOKS } = {}): Claude {
  let client: Anthropic | null = null;
  let isUsable = false;
  const clientOrProblem = (): Anthropic => {
    try {
      client ??= new Anthropic({ logLevel: "off" });
      return client;
    } catch {
      throw new NotSentError(NO_KEY);
    }
  };
  /** Tries again after growing pauses, as long as `isPassing` says that waiting can help. */
  const patiently = async <T>(
    work: () => Promise<T>,
    isPassing: (error: unknown, tries: number) => boolean,
    signal: AbortSignal,
  ): Promise<T> => {
    for (let tries = 1; ; tries += 1) {
      try {
        return await work();
      } catch (error) {
        signal.throwIfAborted();
        if (!isPassing(error, tries)) throw explained(error);
        await setTimeout(msBetweenLooks * Math.min(2 ** (tries - 1), LONGEST_PAUSE), undefined, { signal });
      }
    }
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
        const reason = explained(error);
        return reason instanceof ClaudeError ? reason.message : "Claude can't be used right now. Try again later.";
      }
    },

    async submit(requests, signal) {
      const batch = await patiently(
        () =>
          clientOrProblem().messages.batches.create(
            { requests: requests.map(({ customId, params }) => ({ custom_id: customId, params })) },
            // The SDK would also send it again when the first one may have arrived, and both would be billed.
            { signal, maxRetries: 0 },
          ),
        (error, tries) => tries < MOST_TRIES_TO_SEND && (statusOf(error) === 429 || isNeverConnected(error)),
        signal,
      );
      return batch.id;
    },

    async results(batchId, signal) {
      // Each look starts its own pauses again, so that one bad minute doesn't slow down the whole night.
      const look = <T>(work: () => Promise<T>) => patiently(work, isPassing, signal);
      const { batches } = clientOrProblem().messages;
      while ((await look(() => batches.retrieve(batchId, {}, { signal }))).processing_status !== "ended") {
        await setTimeout(msBetweenLooks, undefined, { signal });
      }
      return look(async () => {
        const results = [];
        for await (const result of await batches.results(batchId, {}, { signal })) results.push(result);
        return results;
      });
    },
  };
}

/** What to tell the user, and whether Claude surely didn't take what was sent. */
function explained(error: unknown): unknown {
  if (error instanceof ClaudeError) return error;
  const status = statusOf(error);
  // After a timeout or a conflict, it isn't sure that nothing was taken.
  const isRefused = status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409;
  const Kind = isRefused || isNeverConnected(error) ? NotSentError : ClaudeError;
  if (error instanceof AuthenticationError || error instanceof PermissionDeniedError) {
    return new Kind("Claude didn't accept the editor's API key. Check it, then start the editor again.");
  }
  if (error instanceof APIConnectionError) return new Kind("Claude can't be reached. Is this Mac online?");
  if (status === 429 || (status !== undefined && status >= 500)) {
    return new Kind("Claude is too busy right now. Try again later.");
  }
  if (isApiError(error)) return new Kind(`Claude didn't accept what the editor sent: ${reasonIn(error)}`);
  if (error instanceof Anthropic.AnthropicError) return new NotSentError(NO_KEY);
  return error;
}

/** Waiting can fix it: Claude can't be reached, is too busy, or the connection broke off halfway an answer. */
function isPassing(error: unknown): boolean {
  const status = statusOf(error);
  return (
    error instanceof APIConnectionError ||
    (status !== undefined && (status === 408 || status === 409 || status === 429 || status >= 500)) ||
    (error instanceof TypeError && error.cause !== undefined)
  );
}

function statusOf(error: unknown): number | undefined {
  return isApiError(error) ? error.status : undefined;
}

/** With its type's own defaults, which `instanceof` forgets. */
const isApiError = (error: unknown): error is APIError => error instanceof APIError;

/** What Claude says is wrong, such as that the account has no credit left. */
function reasonIn(error: APIError): string {
  const body: { error?: { message?: unknown } } | undefined = error.error;
  const message = body?.error?.message;
  return typeof message === "string" ? message : error.message;
}

function isNeverConnected(error: unknown): boolean {
  if (!(error instanceof APIConnectionError)) return false;
  for (let cause: unknown = error.cause; cause instanceof Error; cause = cause.cause) {
    if ("code" in cause && typeof cause.code === "string" && NEVER_CONNECTED.has(cause.code)) return true;
  }
  return false;
}
