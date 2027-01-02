import type { MessageBatchIndividualResponse, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";

/**
 * The Claude API, reached with the Message Batches API at half the price. The Mac uses `claudeOnThisMac`, and tests
 * use a stand-in with prepared answers, so that they never reach the real API.
 */
export interface Claude {
  /** Null when Claude can be used, or what the user has to do first, such as giving the editor an API key. */
  problem(): Promise<string | null>;

  /**
   * Sends the requests as one batch, and gives its id. Aborting the signal stops the sending, which then throws.
   * Rejects with a NotSentError when Claude surely didn't take the batch. After any other error it may have.
   */
  submit(requests: ClaudeRequest[], signal: AbortSignal): Promise<string>;

  /**
   * Waits until every request of the batch is done, which can take hours, and gives their answers in any order. It keeps
   * waiting while Claude can't be reached, and can be asked again after a restart. Gives null when Claude doesn't have
   * the batch or its answers any more. Aborting the signal stops the waiting, which then throws some error.
   */
  results(batchId: string, signal: AbortSignal): Promise<MessageBatchIndividualResponse[] | null>;
}

export interface ClaudeRequest {
  customId: string;
  params: MessageCreateParamsNonStreaming;
}

/** Claude can't be used right now. The message tells the user why. */
export class ClaudeError extends Error {}

/** Claude surely didn't take the batch, so it costs nothing. */
export class NotSentError extends ClaudeError {}
