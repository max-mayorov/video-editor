import type {
  ContentBlockParam,
  Message,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/messages";
import { randomUUID } from "node:crypto";
import { MOMENT_KINDS, type MomentKind } from "../api.ts";
import { costOf, type Model } from "../claude/models.ts";

/** A still of the Outing, by its Recording and its time in it. */
export interface StillRef {
  recording: string;
  /** Tells another file with the same name apart, because its stills show something else. */
  version: string;
  seconds: number;
}

/** A part of a Recording, by the times of its first and last still. */
export interface Stretch {
  recording: string;
  /** As in `StillRef`. */
  version: string;
  firstSeconds: number;
  lastSeconds: number;
}

/** A Moment that Claude found, before it becomes a Proposal. */
export interface FoundMoment extends Stretch {
  id: string;
  subject: string;
  kind: MomentKind;
  /** Where the Subject is in the still, from 0 to 1, from the left and from the top. */
  x: number;
  y: number;
  /** From 1 to 10. */
  interest: number;
}

/** A still as it is sent: its picture, or null while only the cost is worked out. */
export interface Shown extends StillRef {
  picture: Uint8Array | null;
  /** The most tokens its picture can cost. */
  tokens: number;
}

const UNREADABLE = "An answer couldn't be read";

/** The longest answers, which include Claude's thinking. They count in full until the real cost is known. */
const MAX_ANSWER_TOKENS = 8000;

/** Room for what Claude adds to a prompt, such as the rules for answering with the schema. */
const PROMPT_OVERHEAD_TOKENS = 1500;

const ABOUT_STILLS = `You help edit the footage of a 360° camera into a short video. You see stills taken from the footage \
in time order, with gaps between them. Each still shows everything around the camera: from left to right the full 360°, \
with the direction the camera faced in the middle, and from top to bottom everything from straight up to straight down.

A Moment is a stretch of time with one Subject that is worth showing in the video. These are the kinds of Moment:
- scenery: a view worth taking in
- action: something happening fast, such as a jump, a descent or a game
- reaction: people reacting, such as laughing, cheering or being surprised
- speech: someone talking to the camera or to the others
- animal: an animal worth looking at
- arrival and landmark: arriving somewhere, such as a summit, a hut or a town, or a landmark such as a sign, a cross or \
a famous building

Leave out uneventful stretches, such as walking, riding or driving where nothing changes. When two Subjects at the same \
time are both worth showing, such as a person laughing and the dog they laugh at, give them as two Moments.

For each Moment, give the numbers of its first and last still (the same one when it is seen in only one), a short \
description of its Subject, its kind, and where its Subject is in the still: x from 0 at the left edge to 1 at the \
right edge, and y from 0 at the top to 1 at the bottom. Rate how interesting it is from 1 to 10. Answer with an empty \
list when nothing is worth showing.`;

const FIRST_PASS_TASK = "Find the Moments in these stills.";

const SHORTLIST_TASK = `A quicker model found the Moments below. Check each one against its stills, which go from \
just before it to just after it, with gaps when it is long. Give only those worth showing, with their Subject, kind, first and last still and place corrected where \
needed. When a Moment has two Subjects worth showing, give two Moments.`;

const SCHEMA = {
  type: "object",
  properties: {
    moments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          first: { type: "integer" },
          last: { type: "integer" },
          subject: { type: "string" },
          kind: { type: "string", enum: [...MOMENT_KINDS] },
          x: { type: "number" },
          y: { type: "number" },
          interest: { type: "integer" },
        },
        required: ["first", "last", "subject", "kind", "x", "y", "interest"],
        additionalProperties: false,
      },
    },
  },
  required: ["moments"],
  additionalProperties: false,
};

/** Asks the first model for the Moments in evenly spread stills. */
export function firstPassRequest(model: Model, stills: Shown[], recordings: string[]): MessageCreateParamsNonStreaming {
  return request(model, [{ type: "text", text: FIRST_PASS_TASK }, ...stillBlocks(stills, recordings)]);
}

/** Asks the stronger model to check Moments, each with the stills that belong to it. */
export function shortlistRequest(
  model: Model,
  moments: { found: FoundMoment; stills: Shown[] }[],
  recordings: string[],
): MessageCreateParamsNonStreaming {
  const blocks: ContentBlockParam[] = [{ type: "text", text: SHORTLIST_TASK }];
  let shown = 0;
  for (const [index, { found, stills }] of moments.entries()) {
    blocks.push({
      type: "text",
      text: `Moment ${index + 1} (${found.kind}): ${found.subject}. Stills ${shown + 1} to ${shown + stills.length}.`,
    });
    blocks.push(...stillBlocks(stills, recordings, shown));
    shown += stills.length;
  }
  return request(model, blocks);
}

/** The most a request can cost: everything in it, and the longest answer. */
export function mostCostOf(model: Model, params: MessageCreateParamsNonStreaming, stills: Shown[]): number {
  return costOf(model, mostPromptTokens(params, stills), params.max_tokens);
}

/** The most tokens of a prompt with these stills, to keep it below the size that costs more. */
export function mostPromptTokens(params: MessageCreateParamsNonStreaming, stills: Shown[]): number {
  const withoutPictures = JSON.stringify(params, (key, value: unknown) => (key === "data" ? "" : value));
  // A token is never shorter than a byte.
  return (
    new TextEncoder().encode(withoutPictures).length +
    stills.reduce((sum, { tokens }) => sum + tokens, 0) +
    PROMPT_OVERHEAD_TOKENS
  );
}

/** What a request with a Message as its answer really cost. */
export function costOfAnswer(model: Model, message: Message): number {
  const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } = message.usage;
  // Nothing is cached, but if it were, writing to the cache costs up to twice as much, and reading from it less.
  const input = input_tokens + 2 * (cache_creation_input_tokens ?? 0) + (cache_read_input_tokens ?? 0);
  return costOf(model, input, output_tokens);
}

/** Claude answered, and is paid for it, but the answer doesn't say which Moments there are. */
export class UnusableAnswer extends Error {}

/**
 * The Moments in an answer to a request that showed these stills. A Moment that doesn't make sense is left out. Throws
 * an UnusableAnswer when the answer isn't complete, so that it isn't taken for one without Moments.
 */
export function foundIn(message: Message, stills: StillRef[]): FoundMoment[] {
  if (message.stop_reason === "refusal") throw new UnusableAnswer("Claude refused to look at some of the stills");
  if (message.stop_reason === "max_tokens") throw new UnusableAnswer("An answer was too long and was cut off");
  if (message.stop_reason !== "end_turn") throw new UnusableAnswer(UNREADABLE);
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new UnusableAnswer(UNREADABLE);
  }
  if (!isRecord(answer) || !Array.isArray(answer.moments)) throw new UnusableAnswer(UNREADABLE);
  return (answer.moments as unknown[]).flatMap((moment): FoundMoment[] => {
    if (!isRecord(moment)) return [];
    const { first, last, subject, kind, x, y, interest } = moment;
    if (typeof first !== "number" || typeof last !== "number" || !stills[first - 1] || !stills[last - 1]) return [];
    if (typeof subject !== "string" || subject.trim() === "") return [];
    const knownKind = MOMENT_KINDS.find((known) => known === kind);
    if (!knownKind) return [];
    return perRecording(stills.slice(first - 1, last)).map((stretch) => ({
      id: randomUUID(),
      ...stretch,
      subject: subject.trim().slice(0, 200),
      kind: knownKind,
      x: between(0, 1, x, 0.5),
      y: between(0, 1, y, 0.5),
      interest: between(1, 10, interest, 5),
    }));
  });
}

/** The camera can have started another Recording during a Moment, which then becomes one for each. */
function perRecording(stills: StillRef[]): Stretch[] {
  const names = [...new Set(stills.map(({ recording }) => recording))];
  return names.flatMap((name): Stretch[] => {
    const own = stills.filter(({ recording }) => recording === name);
    const [from] = own;
    const to = own.at(-1);
    if (!from || !to || to.seconds < from.seconds) return [];
    return [{ recording: name, version: from.version, firstSeconds: from.seconds, lastSeconds: to.seconds }];
  });
}

function request(model: Model, content: ContentBlockParam[]): MessageCreateParamsNonStreaming {
  return {
    model: model.id,
    max_tokens: MAX_ANSWER_TOKENS,
    system: ABOUT_STILLS,
    messages: [{ role: "user", content }],
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
  };
}

/** Each still with what it is, but not the name of its Recording: only stills leave the Mac. */
function stillBlocks(stills: Shown[], recordings: string[], before = 0): ContentBlockParam[] {
  return stills.flatMap(({ recording, seconds, picture }, index): ContentBlockParam[] => [
    {
      type: "text",
      text: `Still ${before + index + 1}: Recording ${recordings.indexOf(recording) + 1} at ${clock(seconds)}`,
    },
    {
      type: "image",
      source: {
        type: "base64",
        media_type: "image/jpeg",
        data: picture ? Buffer.from(picture).toString("base64") : "",
      },
    },
  ]);
}

/** As in 1:02:03 or 4:05. */
function clock(seconds: number): string {
  const whole = Math.round(seconds);
  const minutes = Math.floor(whole / 60) % 60;
  const hours = Math.floor(whole / 3600);
  const rest = String(whole % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

function between(lowest: number, highest: number, value: unknown, otherwise: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(highest, Math.max(lowest, value)) : otherwise;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
