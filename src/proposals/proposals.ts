import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CostEstimate, Proposal, Proposing, Still } from "../api.ts";
import type { Analyses } from "../analysis/analyses.ts";
import { type Claude, ClaudeError, type ClaudeRequest } from "../claude/claude.ts";
import { CAP_USD, FIRST_PASS, type Model, SHORTLIST } from "../claude/models.ts";
import { isCode, saveFile } from "../files.ts";
import { OutingStore } from "../outings/outingStore.ts";
import { MOST_TOKENS_PER_PICTURE, tokensOfPicture } from "./jpeg.ts";
import {
  costOfAnswer,
  firstPassRequest,
  type FoundMoment,
  foundIn,
  mostCostOf,
  mostPromptTokens,
  type Shown,
  shortlistRequest,
  type StillRef,
} from "./requests.ts";

/** Kept back from the first pass for the stronger model, which checks the most promising Moments. */
const SHORTLIST_SHARE_USD = 0.4;

/** The most Moments that the stronger model checks. */
const MOST_CHECKED = 40;

const CHECKED_PER_REQUEST = 5;

/** The stills that the stronger model sees of each Moment it checks. */
const STILLS_PER_CHECK = 4;

/** Batches are sent in parts, because one batch can't be larger than 256 MB. */
const MOST_BYTES_PER_BATCH = 100_000_000;

/** How long the last still of a Recording counts for, as the time between stills. */
const SECONDS_AFTER_LAST_STILL = 2;

const NOTHING_LEFT = "What is left to spend on this Outing isn't enough to find Moments in it";

/** What is saved about finding the Moments of an Outing. */
interface SavedProposing {
  /** What is under way goes on by itself when the app starts again. */
  state: "under way" | "finished" | "failed";
  startedAt: string;
  /** What the user agreed that this Outing may cost in all, never more than the cap. */
  limitUsd: number;
  error: string | null;
  firstPass: SavedRequest[] | null;
  /** Planned once the first pass is done. */
  shortlist: SavedRequest[] | null;
  proposals: Proposal[] | null;
}

interface SavedRequest {
  customId: string;
  stills: StillRef[];
  /** The Moments of the first pass that it checks, each with the number of stills that belong to it. */
  checks: { found: FoundMoment; stills: number }[];
  /** Its entry in the spending, once it was counted as spent. */
  spending: string | null;
  /** The batch it was sent in. */
  batch: string | null;
  /** Null until it is answered. Empty when it wasn't sent because it would have cost too much. */
  found: FoundMoment[] | null;
}

/** Every request ever sent for an Outing, with the most it could cost, and what it really cost once that is known. */
interface Spending {
  requests: { id: string; mostUsd: number; costUsd: number | null }[];
}

/** It can't go on. The message tells the user why. */
class ProposingProblem extends Error {}

interface Job {
  control: AbortController;
  work: Promise<void> | null;
}

/**
 * Finds the Moments of Outings with Claude, one Outing after the other, and never spends more on one than the cap.
 * Each request is counted as spent before it's sent, with the most it can cost, and corrected once its answer is in.
 */
export class Proposals {
  private readonly folder: string;
  private readonly outings: OutingStore;
  private readonly analyses: Analyses;
  private readonly claude: Claude;
  private readonly jobs = new Map<string, Job>();
  /** Why finding Moments failed when that couldn't be saved, such as on a full disk. */
  private readonly unsavedFailures = new Map<string, string>();
  private isWorking = false;
  private isInterrupted = false;
  private lastCommand: Promise<unknown> = Promise.resolve();

  constructor(dataFolder: string, analyses: Analyses, claude: Claude) {
    this.folder = join(dataFolder, "analyses");
    this.outings = new OutingStore(dataFolder);
    this.analyses = analyses;
    this.claude = claude;
  }

  async get(outingId: string): Promise<Proposing> {
    const saved = await this.read(outingId);
    const spentUsd = total(await this.spending(outingId));
    const base = { spentUsd, capUsd: CAP_USD, claudeProblem: null, estimate: null, error: null, proposals: [] };
    if (!saved) {
      const stills = await this.stillsToChooseFrom(outingId);
      if (stills.length === 0) return { ...base, state: "not ready" };
      return {
        ...base,
        state: "not started",
        claudeProblem: await this.claude.problem(),
        estimate: await this.estimate(outingId, stills, spentUsd),
      };
    }
    const job = this.jobs.get(outingId);
    const unsavedFailure = job ? undefined : this.unsavedFailures.get(outingId);
    const state =
      unsavedFailure !== undefined
        ? "failed"
        : job?.work
          ? "running"
          : job || saved.state === "under way"
            ? "waiting"
            : saved.state;
    return {
      ...base,
      state,
      claudeProblem: state === "failed" ? await this.claude.problem() : null,
      error: unsavedFailure ?? saved.error,
      proposals: saved.proposals ?? [],
    };
  }

  /**
   * Starts once the user agreed to the estimate, or tries again after a failure with what they agreed to then.
   * Rejects with a ClaudeError when Claude can't be used, or the estimate is more than they agreed to.
   */
  start(outingId: string, agreedUsd: unknown): Promise<void> {
    return this.inTurn(async () => {
      if (this.jobs.has(outingId)) return;
      const problem = await this.claude.problem();
      if (problem !== null) throw new ClaudeError(problem);
      const saved = await this.read(outingId);
      if (saved?.state === "finished") return;
      if (saved) {
        await this.save(outingId, { ...saved, state: "under way", error: null });
        this.unsavedFailures.delete(outingId);
      } else {
        const stills = await this.stillsToChooseFrom(outingId);
        if (stills.length === 0) throw new ClaudeError("The stills have to be taken first");
        const spentUsd = total(await this.spending(outingId));
        const estimate = await this.estimate(outingId, stills, spentUsd);
        if (estimate.stillsSent === 0) throw new ClaudeError(NOTHING_LEFT);
        if (typeof agreedUsd !== "number" || !(estimate.mostUsd <= agreedUsd)) {
          throw new ClaudeError("The cost has changed. Look at it again before you agree.");
        }
        await this.save(outingId, {
          state: "under way",
          startedAt: new Date().toISOString(),
          limitUsd: Math.min(CAP_USD, spentUsd + agreedUsd),
          error: null,
          firstPass: null,
          shortlist: null,
          proposals: null,
        });
      }
      this.queue(outingId);
    });
  }

  /** Goes on with what was under way when the app stopped. */
  resume(): Promise<void> {
    return this.inTurn(async () => {
      const interrupted: { id: string; startedAt: string }[] = [];
      for (const { id } of await this.outings.list()) {
        const saved = await this.read(id);
        if (saved?.state === "under way") interrupted.push({ id, startedAt: saved.startedAt });
      }
      interrupted.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const { id } of interrupted) if (!this.jobs.has(id)) this.queue(id);
    });
  }

  /** Stops all work because the app stops. `resume` goes on with it. */
  interrupt(): Promise<void> {
    this.isInterrupted = true;
    return this.inTurn(async () => {
      for (const job of this.jobs.values()) job.control.abort();
      await Promise.all([...this.jobs.values()].map(({ work }) => work ?? Promise.resolve()));
    });
  }

  private inTurn<T>(command: () => Promise<T>): Promise<T> {
    const result = this.lastCommand.then(command);
    this.lastCommand = result.catch(() => undefined);
    return result;
  }

  private queue(outingId: string): void {
    if (this.isInterrupted) return;
    this.jobs.set(outingId, { control: new AbortController(), work: null });
    if (!this.isWorking) void this.workThroughJobs();
  }

  private async workThroughJobs(): Promise<void> {
    this.isWorking = true;
    while (!this.isInterrupted) {
      const [next] = this.jobs;
      if (!next) break;
      const [outingId, job] = next;
      job.work = this.work(outingId, job.control.signal);
      await job.work;
    }
    this.isWorking = false;
  }

  /** Never rejects, so that one Outing can't keep the next from its turn. */
  private async work(outingId: string, signal: AbortSignal): Promise<void> {
    try {
      await this.propose(outingId, signal);
    } catch (error) {
      if (!signal.aborted) {
        const isExplained = error instanceof ProposingProblem || error instanceof ClaudeError;
        if (!isExplained) console.error("Finding Moments failed", error);
        const message = isCode(error, "ENOSPC")
          ? "There isn't enough room on this Mac"
          : isExplained
            ? error.message
            : "Something went wrong in the editor";
        await this.read(outingId)
          .then((saved) => saved && this.save(outingId, { ...saved, state: "failed", error: message }))
          .catch((error: unknown) => {
            console.error("That finding Moments failed can't be saved", error);
            this.unsavedFailures.set(outingId, message);
          });
      }
    } finally {
      this.jobs.delete(outingId);
    }
  }

  private async propose(outingId: string, signal: AbortSignal): Promise<void> {
    let saved = await this.read(outingId);
    if (!saved) return;
    const stills = await this.stillsToChooseFrom(outingId);
    const recordings = [...new Set(stills.map(({ recording }) => recording))];

    if (!saved.firstPass) {
      const tokens = await this.tokensPerStill(outingId, stills);
      const left = saved.limitUsd - total(await this.spending(outingId));
      const chosen = chooseStills(stills, tokens, recordings, firstPassBudget(left, stills, tokens, recordings));
      if (chosen.length === 0) throw new ProposingProblem(NOTHING_LEFT);
      saved = { ...saved, firstPass: firstPassPlan(chosen, tokens, recordings) };
      await this.save(outingId, saved);
    }
    saved = await this.runPass(outingId, saved, "firstPass", recordings, signal);

    if (!saved.shortlist) {
      const found = (saved.firstPass ?? []).flatMap((request) => request.found ?? []);
      const budget = saved.limitUsd - total(await this.spending(outingId));
      const tokens = await this.tokensPerStill(outingId, stills);
      saved = { ...saved, shortlist: shortlistPlan(found, stills, tokens, recordings, budget) };
      await this.save(outingId, saved);
    }
    saved = await this.runPass(outingId, saved, "shortlist", recordings, signal);

    const checked = (saved.shortlist ?? []).flatMap((request) => request.found ?? []);
    await this.save(outingId, { ...saved, state: "finished", proposals: proposalsOf(checked, stills, recordings) });
  }

  /** Sends what hasn't been sent, and waits for what hasn't been answered. */
  private async runPass(
    outingId: string,
    before: SavedProposing,
    pass: "firstPass" | "shortlist",
    recordings: string[],
    signal: AbortSignal,
  ): Promise<SavedProposing> {
    const model = pass === "firstPass" ? FIRST_PASS : SHORTLIST;
    const saved: SavedProposing = structuredClone(before);
    const requests = saved[pass] ?? [];
    const save = () => this.save(outingId, saved);

    let batch: { request: SavedRequest; params: MessageCreateParamsNonStreaming; mostUsd: number }[] = [];
    let bytes = 0;
    const send = async () => {
      if (batch.length === 0) return;
      const spending = await this.spending(outingId);
      for (const part of batch) {
        part.request.spending = randomUUID();
        spending.requests.push({ id: part.request.spending, mostUsd: part.mostUsd, costUsd: null });
      }
      // Counted as spent before it's sent, so that an app that dies while sending it can't go over the cap.
      await this.saveSpending(outingId, spending);
      await save();
      signal.throwIfAborted();
      const batchId = await this.claude.submit(
        batch.map(({ request, params }): ClaudeRequest => ({ customId: request.customId, params })),
        signal,
      );
      for (const { request } of batch) request.batch = batchId;
      await save();
      batch = [];
      bytes = 0;
    };

    const unsent = requests.filter(({ batch, found }) => batch === null && found === null);
    const tooCostly: SavedRequest[] = [];
    for (const request of unsent) {
      signal.throwIfAborted();
      const shown = await this.show(outingId, request.stills);
      const params = paramsOf(model, request, shown, recordings);
      const mostUsd = mostCostOf(model, params, shown);
      const planned = batch.reduce((sum, part) => sum + part.mostUsd, 0);
      // Checked before each request, with everything that was spent before, also before a restart.
      if (total(await this.spending(outingId)) + planned + mostUsd > saved.limitUsd) {
        tooCostly.push(request);
        continue;
      }
      const size = shown.reduce((sum, { picture }) => sum + (picture?.length ?? 0), 0) * 1.4;
      if (bytes + size > MOST_BYTES_PER_BATCH) await send();
      batch.push({ request, params, mostUsd });
      bytes += size;
    }
    await send();
    // Left to be sent again when it is tried again, rather than taken for an answer without Moments.
    if (unsent.length > 0 && tooCostly.length === unsent.length) throw new ProposingProblem(NOTHING_LEFT);
    for (const request of tooCostly) request.found = [];

    let errors: string[] = [];
    for (const batchId of new Set(requests.flatMap(({ batch, found }) => (batch !== null && found === null ? [batch] : [])))) {
      const results = await this.claude.results(batchId, signal);
      const spending = await this.spending(outingId);
      for (const { custom_id, result } of results) {
        const request = requests.find((one) => one.batch === batchId && one.customId === custom_id);
        if (!request || request.found !== null) continue;
        const entry = spending.requests.find(({ id }) => id === request.spending);
        if (result.type === "succeeded") {
          if (entry) entry.costUsd = costOfAnswer(model, result.message);
          request.found = foundIn(result.message, request.stills);
          continue;
        }
        // Requests that fail aren't billed, and are sent again when it is tried again.
        if (entry) entry.costUsd = 0;
        request.batch = null;
        request.spending = null;
        errors = [...errors, result.type === "errored" ? result.error.error.message : `A request was ${result.type}`];
      }
      await this.saveSpending(outingId, spending);
      await save();
    }
    if (errors.length > 0) throw new ProposingProblem(`Claude couldn't answer: ${errors[0] ?? ""}`);
    return saved;
  }

  private async estimate(outingId: string, stills: Still[], spentUsd: number): Promise<CostEstimate> {
    const recordings = [...new Set(stills.map(({ recording }) => recording))];
    const tokens = await this.tokensPerStill(outingId, stills);
    const left = CAP_USD - spentUsd;
    const chosen = chooseStills(stills, tokens, recordings, firstPassBudget(left, stills, tokens, recordings));
    const firstPass = mostCostOfPlan(FIRST_PASS, firstPassPlan(chosen, tokens, recordings), tokens, recordings);
    const shortlist = mostCostOfShortlist(stills, tokens, recordings);
    return {
      stillsSent: chosen.length,
      stillsTaken: stills.length,
      mostUsd: chosen.length === 0 ? 0 : Math.min(left, firstPass + shortlist),
    };
  }

  /** The stills of an analysis that has finished. */
  private async stillsToChooseFrom(outingId: string): Promise<Still[]> {
    const { state } = await this.analyses.get(outingId);
    return state === "finished" ? this.analyses.stills(outingId) : [];
  }

  /** What one still costs, judged by the first, because they are all as large. */
  private async tokensPerStill(outingId: string, stills: Still[]): Promise<number> {
    const [first] = stills;
    const picture = first && (await this.analyses.picture(outingId, first.recording, first.seconds));
    return picture ? tokensOfPicture(picture) : MOST_TOKENS_PER_PICTURE;
  }

  private async show(outingId: string, stills: StillRef[]): Promise<Shown[]> {
    return Promise.all(
      stills.map(async (still) => {
        const picture = await this.analyses.picture(outingId, still.recording, still.seconds);
        if (!picture) throw new ProposingProblem("Some stills are missing. Analyse the Outing again.");
        return { ...still, picture, tokens: tokensOfPicture(picture) };
      }),
    );
  }

  /** A damaged file counts as the whole cap spent, because what was spent can't be known any more. */
  private async spending(outingId: string): Promise<Spending> {
    let file: string;
    try {
      file = await readFile(this.fileOf(outingId, "spending.json"), "utf8");
    } catch (error) {
      if (isCode(error, "ENOENT")) return { requests: [] };
      throw error;
    }
    try {
      const spending = JSON.parse(file) as Partial<Spending> | null;
      if (Array.isArray(spending?.requests)) return spending as Spending;
    } catch {
      // Falls through to the same answer as for a file with something else in it.
    }
    console.error(`What was spent on Outing ${outingId} can't be read, so it counts as the whole cap`);
    return { requests: [{ id: "unknown", mostUsd: CAP_USD, costUsd: null }] };
  }

  private saveSpending(outingId: string, spending: Spending): Promise<void> {
    return saveFile(this.fileOf(outingId, "spending.json"), JSON.stringify(spending, null, 2));
  }

  private async read(outingId: string): Promise<SavedProposing | null> {
    let file: string;
    try {
      file = await readFile(this.fileOf(outingId, "proposals.json"), "utf8");
    } catch (error) {
      if (isCode(error, "ENOENT")) return null;
      throw error;
    }
    try {
      const saved = JSON.parse(file) as Partial<SavedProposing> | null;
      if (typeof saved?.limitUsd === "number") return saved as SavedProposing;
    } catch {
      // Falls through.
    }
    // Starting over costs at most what is left, because what was spent is saved apart.
    console.error(`The saved Proposals of Outing ${outingId} are damaged`);
    return null;
  }

  private save(outingId: string, proposing: SavedProposing): Promise<void> {
    return saveFile(this.fileOf(outingId, "proposals.json"), JSON.stringify(proposing, null, 2));
  }

  private fileOf(outingId: string, name: string): string {
    return join(this.folder, outingId, name);
  }
}

/**
 * What the first pass may spend of what is left, keeping enough back for the stronger model. The estimate and the
 * work use the same, so that the work sends as many stills as the estimate said.
 */
function firstPassBudget(leftUsd: number, stills: Still[], tokens: number, recordings: string[]): number {
  return leftUsd - Math.min(SHORTLIST_SHARE_USD, mostCostOfShortlist(stills, tokens, recordings));
}

/** The most that checking as many Moments as ever are checked can cost. */
function mostCostOfShortlist(stills: Still[], tokens: number, recordings: string[]): number {
  const checks = Array.from({ length: MOST_CHECKED }, () => ({ stills: STILLS_PER_CHECK }));
  return mostCostOfChecks(checks, stills, tokens, recordings);
}

function total({ requests }: Spending): number {
  return requests.reduce((sum, { mostUsd, costUsd }) => sum + (costUsd ?? mostUsd), 0);
}

/** As many stills as the budget allows, spread evenly over the Outing. */
function chooseStills(stills: Still[], tokens: number, recordings: string[], budgetUsd: number): StillRef[] {
  const costOfSending = (count: number) =>
    mostCostOfPlan(FIRST_PASS, firstPassPlan(spread(stills, count), tokens, recordings), tokens, recordings);
  if (costOfSending(stills.length) <= budgetUsd) return spread(stills, stills.length);
  let fits = 0;
  let tooMany = stills.length;
  while (tooMany - fits > 1) {
    const middle = Math.floor((fits + tooMany) / 2);
    if (costOfSending(middle) <= budgetUsd) fits = middle;
    else tooMany = middle;
  }
  return spread(stills, fits);
}

function spread(stills: Still[], count: number): StillRef[] {
  if (count >= stills.length) return stills.map(({ recording, seconds }) => ({ recording, seconds }));
  if (count <= 0) return [];
  const step = count === 1 ? 0 : (stills.length - 1) / (count - 1);
  return Array.from({ length: count }, (_, index) => {
    const { recording, seconds } = stills[Math.round(index * step)] as Still;
    return { recording, seconds };
  });
}

/** Stills in requests small enough that the first model's prompts stay below the size that costs more. */
function firstPassPlan(stills: StillRef[], tokens: number, recordings: string[]): SavedRequest[] {
  const limit = FIRST_PASS.longPrompt?.overTokens ?? Infinity;
  const fits = (count: number) => {
    const shown = stills.slice(0, count).map((still) => ({ ...still, picture: null, tokens }));
    return mostPromptTokens(firstPassRequest(FIRST_PASS, shown, recordings), shown) <= limit;
  };
  let perRequest = 1;
  while (perRequest < stills.length && fits(perRequest + 1)) perRequest += 1;
  const requests: SavedRequest[] = [];
  for (let at = 0; at < stills.length; at += perRequest) {
    requests.push(newRequest(`first-${requests.length + 1}`, stills.slice(at, at + perRequest), []));
  }
  return requests;
}

/** The most promising Moments, as many as the budget allows, each with stills closer together. */
function shortlistPlan(
  found: FoundMoment[],
  stills: Still[],
  tokens: number,
  recordings: string[],
  budgetUsd: number,
): SavedRequest[] {
  const promising = [...found]
    .sort((a, b) => b.interest - a.interest || order(a, recordings) - order(b, recordings))
    .slice(0, MOST_CHECKED);
  const requests: SavedRequest[] = [];
  let planned = 0;
  for (let at = 0; at < promising.length; at += CHECKED_PER_REQUEST) {
    const checks = promising.slice(at, at + CHECKED_PER_REQUEST).map((one) => ({ found: one, stills: stillsOf(one, stills) }));
    const request = newRequest(
      `check-${requests.length + 1}`,
      checks.flatMap(({ stills }) => stills),
      checks.map(({ found, stills }) => ({ found, stills: stills.length })),
    );
    const mostUsd = mostCostOfPlan(SHORTLIST, [request], tokens, recordings);
    if (planned + mostUsd > budgetUsd) break;
    planned += mostUsd;
    requests.push(request);
  }
  return requests;
}

/** What checking Moments costs at most, when each has this many stills. */
function mostCostOfChecks(checks: { stills: number }[], stills: Still[], tokens: number, recordings: string[]): number {
  const [anyStill] = stills;
  if (!anyStill) return 0;
  const found: FoundMoment = {
    recording: anyStill.recording,
    firstSeconds: 0,
    lastSeconds: 0,
    subject: "x".repeat(200),
    kind: "arrival and landmark",
    x: 0,
    y: 0,
    interest: 10,
  };
  const requests: SavedRequest[] = [];
  for (let at = 0; at < checks.length; at += CHECKED_PER_REQUEST) {
    const part = checks.slice(at, at + CHECKED_PER_REQUEST);
    const refs = part.flatMap(({ stills: count }) => Array.from({ length: count }, () => anyStill));
    requests.push(newRequest(`check-${requests.length + 1}`, refs, part.map(({ stills: count }) => ({ found, stills: count }))));
  }
  return mostCostOfPlan(SHORTLIST, requests, tokens, recordings);
}

function mostCostOfPlan(model: Model, requests: SavedRequest[], tokens: number, recordings: string[]): number {
  return requests.reduce((sum, request) => {
    const shown = request.stills.map((still) => ({ ...still, picture: null, tokens }));
    return sum + mostCostOf(model, paramsOf(model, request, shown, recordings), shown);
  }, 0);
}

/** A request of the first pass shows only stills, and one of the shortlist also the Moments it checks. */
function paramsOf(model: Model, request: SavedRequest, shown: Shown[], recordings: string[]) {
  return request.checks.length === 0
    ? firstPassRequest(model, shown, recordings)
    : shortlistRequest(model, checksWithStills(request, shown), recordings);
}

function checksWithStills(request: SavedRequest, shown: Shown[]): { found: FoundMoment; stills: Shown[] }[] {
  let at = 0;
  return request.checks.map(({ found, stills }) => {
    const part = shown.slice(at, at + stills);
    at += stills;
    return { found, stills: part };
  });
}

/** Stills of a Moment, spread evenly over it and one still more at each end. */
function stillsOf(found: FoundMoment, stills: Still[]): StillRef[] {
  const ofRecording = stills.filter(({ recording }) => recording === found.recording);
  const firstIndex = ofRecording.findIndex(({ seconds }) => seconds >= found.firstSeconds);
  const lastIndex = ofRecording.findLastIndex(({ seconds }) => seconds <= found.lastSeconds);
  const around = ofRecording.slice(Math.max(0, firstIndex - 1), Math.max(firstIndex, lastIndex) + 2);
  return spread(around, STILLS_PER_CHECK);
}

function proposalsOf(checked: FoundMoment[], stills: Still[], recordings: string[]): Proposal[] {
  return [...checked]
    .sort((a, b) => order(a, recordings) - order(b, recordings) || a.lastSeconds - b.lastSeconds)
    .map((found) => {
      const next = stills.find(({ recording, seconds }) => recording === found.recording && seconds > found.lastSeconds);
      return {
        id: randomUUID(),
        recording: found.recording,
        startSeconds: found.firstSeconds,
        endSeconds: next?.seconds ?? found.lastSeconds + SECONDS_AFTER_LAST_STILL,
        subject: found.subject,
        kind: found.kind,
        // The middle of a still is the camera's heading at the horizon.
        direction: { yaw: round((found.x - 0.5) * 360), pitch: round((0.5 - found.y) * 180) },
      };
    });
}

/** For sorting by when it happened. */
function order({ recording, firstSeconds }: FoundMoment, recordings: string[]): number {
  return recordings.indexOf(recording) * 1e7 + firstSeconds;
}

function newRequest(customId: string, stills: StillRef[], checks: SavedRequest["checks"]): SavedRequest {
  return { customId, stills, checks, spending: null, batch: null, found: null };
}

const round = (degrees: number) => Math.round(degrees * 10) / 10;
