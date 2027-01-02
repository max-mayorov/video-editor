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

/** When one of these fails, the connection was never made, so nothing can have arrived. */
const CONNECTING = new Set(["getaddrinfo", "connect"]);

/** The app stopped during a pause between two tries, so nothing was under way. */
class StoppedWaiting extends Error {}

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
      throw new ClaudeError(NO_KEY);
    }
  };
  /** Tries again after growing pauses, as long as `canRetry` says so. Otherwise throws what went wrong. */
  const patiently = async <T>(
    work: () => Promise<T>,
    canRetry: (error: unknown, tries: number) => boolean,
    signal: AbortSignal,
  ): Promise<T> => {
    for (let tries = 1; ; tries += 1) {
      try {
        return await work();
      } catch (error) {
        if (signal.aborted || !canRetry(error, tries)) throw error;
        const pause = msBetweenLooks * Math.min(2 ** (tries - 1), LONGEST_PAUSE);
        await setTimeout(pause, undefined, { signal }).catch(() => {
          throw new StoppedWaiting();
        });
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
      try {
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
      } catch (error) {
        const reason = explained(error);
        if (isSurelyNotTaken(error)) throw new NotSentError(reason instanceof Error ? reason.message : NO_KEY);
        throw reason;
      }
    },

    async results(batchId, signal) {
      // Each look starts its own pauses again, so that one bad minute doesn't slow down the whole night.
      const look = <T>(work: () => Promise<T>) => patiently(work, isPassing, signal);
      try {
        const { batches } = clientOrProblem().messages;
        let batch = await look(() => batches.retrieve(batchId, {}, { signal }));
        while (batch.processing_status !== "ended") {
          await setTimeout(msBetweenLooks, undefined, { signal });
          batch = await look(() => batches.retrieve(batchId, {}, { signal }));
        }
        if (batch.results_url === null) return null;
        return await look(async () => {
          const results = [];
          for await (const result of await batches.results(batchId, {}, { signal })) results.push(result);
          return results;
        });
      } catch (error) {
        if (statusOf(error) === 404) return null;
        throw explained(error);
      }
    },
  };
}

/** With words for the user, when it is known what went wrong. */
function explained(error: unknown): unknown {
  if (error instanceof AuthenticationError || error instanceof PermissionDeniedError) {
    return new ClaudeError("Claude didn't accept the editor's API key. Check it, then start the editor again.");
  }
  if (error instanceof APIConnectionError) return new ClaudeError("Claude can't be reached. Is this Mac online?");
  const status = statusOf(error);
  if (status === 429 || (status !== undefined && status >= 500)) {
    return new ClaudeError("Claude is too busy right now. Try again later.");
  }
  if (isApiError(error)) return new ClaudeError(`Claude didn't accept what the editor sent: ${reasonIn(error)}`);
  if (isWithoutKey(error)) return new ClaudeError(NO_KEY);
  return error;
}

/** Whether Claude can't have taken a batch whose sending ended with this error. */
function isSurelyNotTaken(error: unknown): boolean {
  const status = statusOf(error);
  return (
    error instanceof ClaudeError ||
    error instanceof StoppedWaiting ||
    isWithoutKey(error) ||
    isNeverConnected(error) ||
    // After a timeout or a conflict, it isn't sure that nothing was taken.
    (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409)
  );
}

/** The SDK finds out that there is no key before it sends anything. */
const isWithoutKey = (error: unknown) => error instanceof Anthropic.AnthropicError && !isApiError(error);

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

/** `instanceof` alone would make everything in it `any`. */
const isApiError = (error: unknown): error is APIError => error instanceof APIError;

/** What Claude says is wrong, such as that the account has no credit left. */
function reasonIn(error: APIError): string {
  const body: { error?: { message?: unknown } } | undefined = error.error;
  const message = body?.error?.message;
  return typeof message === "string" ? message : error.message;
}

/** A host can also become unreachable while the answer is read, and then the request has arrived. */
function isNeverConnected(error: unknown): boolean {
  if (!(error instanceof APIConnectionError)) return false;
  for (let cause: unknown = error.cause; cause instanceof Error; cause = cause.cause) {
    // One for each address of the host.
    if (cause instanceof AggregateError) return cause.errors.length > 0 && cause.errors.every(isConnecting);
    if (isConnecting(cause)) return true;
  }
  return false;
}

const isConnecting = (cause: unknown) =>
  cause instanceof Error && "syscall" in cause && typeof cause.syscall === "string" && CONNECTING.has(cause.syscall);
