import type { Message, MessageBatchIndividualResponse } from "@anthropic-ai/sdk/resources/messages";
import "./noRealClaude.ts";
import { type Claude, ClaudeError, type ClaudeRequest } from "../src/claude/claude.ts";
import { shownIn } from "./standInStitcher.ts";

/** A still that a request showed, in the order they were shown. */
export interface ShownStill {
  recording: string;
  seconds: number;
}

/** What a prepared answer looks like, with stills counted from 1 in the order they were shown. */
export interface AnsweredMoment {
  first: number;
  last: number;
  subject: string;
  kind: string;
  x: number;
  y: number;
  interest: number;
}

export interface StandInClaude extends Claude {
  /** Every batch that was sent, in order. */
  batches: { id: string; requests: ClaudeRequest[] }[];
}

export interface StandInOptions {
  /** What the user would have to do first, such as giving the editor an API key. */
  problem?: string;
  /** Answers a request of this model, which showed these stills. Without it, nothing may be sent. */
  answer?: (model: string, shown: ShownStill[]) => AnsweredMoment[];
  /** Never ends a batch, like one that takes hours, until the waiting for it is aborted. */
  isSlow?: boolean;
  /** Never finishes sending a batch, like an app that dies while it sends one. */
  isStuckSending?: boolean;
  /** Answers every request with an error, like Claude does when it is overloaded. */
  isOverloaded?: boolean;
  /** Makes the sending of a batch fail with this, before anything is taken. */
  failure?: Error;
  /** Stops the answers to requests that show this still for another reason than being done. */
  interrupted?: { still: ShownStill; reason: NonNullable<Message["stop_reason"]> };
  /** Makes the waiting for a batch of this model fail, like when the key was revoked. */
  lockedModel?: string;
  /** Doesn't have any batch any more, like Claude after some weeks. */
  isForgetful?: boolean;
  /** What the answers say instead of a list of Moments. */
  text?: string;
}

/**
 * Answers like Claude would, without reaching the API. Each still of a request is recognised by what it shows, and
 * the prepared answer says what Claude sees in those stills.
 */
export function standInClaude(options: StandInOptions = {}): StandInClaude {
  const claude: StandInClaude = {
    batches: [],
    problem: () => Promise.resolve(options.problem ?? null),
    async submit(requests, signal) {
      if (options.problem !== undefined) throw new Error("Nothing may be sent while Claude can't be used");
      if (!options.answer) throw new Error("This test may not send anything to Claude");
      if (options.isStuckSending) await untilAborted(signal);
      if (options.failure) throw options.failure;
      signal.throwIfAborted();
      const id = `msgbatch_${claude.batches.length + 1}`;
      claude.batches.push({ id, requests });
      return id;
    },
    async results(batchId, signal) {
      const batch = claude.batches.find(({ id }) => id === batchId);
      if (!batch || !options.answer) throw new Error(`There is no batch ${batchId}`);
      if (options.isSlow) await untilAborted(signal);
      signal.throwIfAborted();
      if (batch.requests.some(({ params }) => params.model === options.lockedModel)) throw new ClaudeError("Check the key");
      if (options.isForgetful) return null;
      const { answer } = options;
      return batch.requests.map(({ customId, params }): MessageBatchIndividualResponse => {
        if (options.isOverloaded) {
          const error = { type: "overloaded_error" as const, message: "Overloaded" };
          return { custom_id: customId, result: { type: "errored", error: { type: "error", error, request_id: null } } };
        }
        const stills = stillsIn(params);
        const text = options.text ?? JSON.stringify({ moments: answer(params.model, stills) });
        const { still, reason } = options.interrupted ?? {};
        const isInterrupted = stills.some((one) => one.recording === still?.recording && one.seconds === still.seconds);
        return succeeded(customId, params.model, stills.length, text, (isInterrupted && reason) || "end_turn");
      });
    },
  };
  return claude;
}

/** Like `standInClaude`, and knows the batches of another one, like the same account after a restart. */
export function sameAccountAs(before: StandInClaude, options: StandInOptions = {}): StandInClaude {
  const after = standInClaude(options);
  after.batches = before.batches;
  return after;
}

/** The stills in a request, in the order they are shown. */
export function stillsIn(params: ClaudeRequest["params"]): ShownStill[] {
  return params.messages.flatMap(({ content }) =>
    typeof content === "string"
      ? []
      : content.flatMap((block) =>
          block.type === "image" && block.source.type === "base64" ? [shownIn(Buffer.from(block.source.data, "base64"))] : [],
        ),
  );
}

function succeeded(
  customId: string,
  model: string,
  shown: number,
  text: string,
  stopReason: Message["stop_reason"],
): MessageBatchIndividualResponse {
  const message: Message = {
    id: `msg_${customId}`,
    container: null,
    content: [{ type: "text", text, citations: null }],
    diagnostics: null,
    model,
    role: "assistant",
    stop_details: null,
    stop_reason: stopReason,
    stop_sequence: null,
    type: "message",
    usage: {
      cache_creation: null,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      inference_geo: "global",
      // About what a still and the words around it take.
      input_tokens: 1000 + 1600 * shown,
      output_tokens: text.length,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: "batch",
      speed: "standard",
    },
  };
  return { custom_id: customId, result: { type: "succeeded", message } };
}

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener("abort", () => {
      resolve();
    });
  });
}
