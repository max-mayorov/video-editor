import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { CostEstimate, Proposal, Proposing } from "../api.ts";
import { type Analyses, SECONDS_BETWEEN_STILLS } from "../analysis/analyses.ts";
import { type Claude, ClaudeError, NotSentError } from "../claude/claude.ts";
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
  type Stretch,
  UnusableAnswer,
} from "./requests.ts";

/** The part of what is left that is kept back for the stronger model, which checks the most promising Moments. */
const SHORTLIST_SHARE = 0.4;

/** When the money is enough for fewer than one in this many stills, too much would be missed between them. */
const MOST_STILLS_PER_SENT = 10;

/** The most Moments that the stronger model checks. */
const MOST_CHECKED = 40;

const CHECKED_PER_REQUEST = 5;

/** The stills that the stronger model sees of each Moment it checks. */
const STILLS_PER_CHECK = 4;

/** Batches are sent in parts, because one batch can't be larger than 256 MB. */
const MOST_BYTES_PER_BATCH = 100_000_000;

const MS_BETWEEN_CHECKS_OF_ANALYSIS = 1000;

const NOTHING_LEFT = "What is left to spend on this Outing isn't enough to look at the rest of it";

/** What is saved about finding the Moments of an Outing. What is left to do shows from what is done. */
interface SavedProposing {
  /** What is under way goes on by itself when the app starts again. */
  state: "under way" | "finished" | "failed";
  startedAt: string;
  /** What the user agreed that this Outing may cost in all, never more than the cap. */
  limitUsd: number;
  error: string | null;
  /** The requests that aren't answered yet. */
  sent: SentRequest[];
  /** What the first model has looked at. */
  lookedAt: Stretch[];
  /** What the first model found and the stronger one still has to check. */
  unchecked: FoundMoment[];
  proposals: SavedProposal[];
}

interface SavedProposal {
  /** As in `StillRef`. */
  version: string;
  proposal: Proposal;
}

interface PlannedRequest {
  customId: string;
  stills: StillRef[];
  /** What the first model has looked at once this is answered, also between the stills that it shows. */
  covers: Stretch[];
  /** The Moments of the first pass that it checks, each with the number of stills that belong to it. */
  checks: { found: FoundMoment; stills: number }[];
}

/** A request with its pictures, and the most it can cost. */
interface PreparedRequest {
  request: PlannedRequest;
  params: MessageCreateParamsNonStreaming;
  mostUsd: number;
}

interface SentRequest extends PlannedRequest {
  /** Its entry in the spending. */
  spending: string;
  /** Null until Claude said that it took the batch. */
  batch: string | null;
}

/** Every request ever sent for an Outing, with the most it could cost, and what it really cost once that is known. */
interface Spending {
  requests: { id: string; mostUsd: number; costUsd: number | null }[];
}

/** It can't go on. The message tells the user why. */
class ProposingProblem extends Error {}

/** The stills aren't those of the plan any more, because the Outing is being analysed again. */
class StillsChanged extends Error {}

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
        estimate: await this.estimate(outingId, null, stills, spentUsd),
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
    const isSettled = state === "failed" || state === "finished";
    const estimate = isSettled
      ? await this.estimate(outingId, saved, await this.stillsToChooseFrom(outingId), spentUsd)
      : null;
    return {
      ...base,
      state,
      estimate,
      claudeProblem: state === "failed" || estimate ? await this.claude.problem() : null,
      error: unsavedFailure ?? saved.error,
      proposals: await this.currentProposals(outingId, saved),
    };
  }

  /**
   * Starts once the user agreed to the estimate. After a failure it can also try again with what they agreed to before.
   * Rejects with a ClaudeError when Claude can't be used, or the estimate is more than they agreed to.
   */
  start(outingId: string, agreedUsd: unknown): Promise<void> {
    return this.inTurn(async () => {
      if (this.jobs.has(outingId)) return;
      const problem = await this.claude.problem();
      if (problem !== null) throw new ClaudeError(problem);
      const saved = await this.read(outingId);
      // A failure that couldn't be saved counts too, such as on a full disk.
      const isFailed = saved?.state === "failed" || this.unsavedFailures.has(outingId);
      let limitUsd = saved?.limitUsd ?? 0;
      if (!isFailed || typeof agreedUsd === "number") {
        const stills = await this.stillsToChooseFrom(outingId);
        if (!saved && stills.length === 0) throw new ClaudeError("The stills have to be taken first");
        const spentUsd = total(await this.spending(outingId));
        const estimate = await this.estimate(outingId, saved, stills, spentUsd);
        if (!estimate && !isFailed) return;
        if (estimate) {
          if (estimate.mostUsd === 0) throw new ClaudeError(NOTHING_LEFT);
          if (typeof agreedUsd !== "number" || !(estimate.mostUsd <= agreedUsd)) {
            throw new ClaudeError("The cost has changed. Look at it again before you agree.");
          }
          limitUsd = Math.min(CAP_USD, spentUsd + agreedUsd);
        }
      }
      await this.save(outingId, {
        sent: [],
        lookedAt: [],
        unchecked: [],
        proposals: [],
        ...saved,
        startedAt: saved?.startedAt ?? new Date().toISOString(),
        state: "under way",
        error: null,
        limitUsd,
      });
      this.unsavedFailures.delete(outingId);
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

  /**
   * Looks at what hasn't been looked at, and has the stronger model check what was found. What one request couldn't
   * answer doesn't keep the others from becoming Proposals, but it does fail in the end, so that the user can try again.
   */
  private async propose(outingId: string, signal: AbortSignal): Promise<void> {
    const saved = await this.read(outingId);
    if (!saved) return;
    // Whether Claude took a batch without an id can't be known, so it stays spent and its stills are planned again.
    saved.sent = saved.sent.filter(({ batch }) => batch !== null);
    const problems = new Set<string>();
    await this.collect(outingId, saved, problems, signal);

    await this.send(outingId, saved, FIRST_PASS, problems, signal, async (stills, tokens, leftUsd) => {
      const left = notLookedAt(stills, saved);
      const chosen = chooseStills(left, tokens, recordingsOf(stills), firstPassBudget(leftUsd, stills, tokens));
      if (left.length > 0 && chosen.length === 0) problems.add(NOTHING_LEFT);
      return Promise.resolve(firstPassPlan(left, chosen, tokens, recordingsOf(stills)));
    });
    await this.collect(outingId, saved, problems, signal);

    await this.send(outingId, saved, SHORTLIST, problems, signal, async (stills, tokens, leftUsd) => {
      const sent = new Set(saved.sent.flatMap(({ checks }) => checks.map(({ found }) => found.id)));
      const found = toCheck(saved, stills);
      const plan = shortlistPlan(found, stills, tokens, recordingsOf(stills), leftUsd);
      if (found.length > 0 && plan.length === 0) {
        problems.add(NOTHING_LEFT);
        return plan;
      }
      // The others are less promising than those the money is enough for, or their Recording is gone.
      for (const { checks } of plan) for (const check of checks) sent.add(check.found.id);
      saved.unchecked = saved.unchecked.filter(({ id }) => sent.has(id));
      await this.save(outingId, saved);
      return plan;
    });
    await this.collect(outingId, saved, problems, signal);

    const [problem] = problems;
    if (problem !== undefined) throw new ProposingProblem(problem);
    await this.save(outingId, { ...saved, state: "finished" });
  }

  /** Sends what `planFor` plans for the stills there are, and plans again when they change before all is sent. */
  private async send(
    outingId: string,
    saved: SavedProposing,
    model: Model,
    problems: Set<string>,
    signal: AbortSignal,
    planFor: (stills: StillRef[], tokens: number, leftUsd: number) => Promise<PlannedRequest[]>,
  ): Promise<void> {
    for (;;) {
      const stills = await this.stillsOnceTaken(outingId, signal);
      const tokens = await this.tokensPerStill(outingId, stills);
      const leftUsd = saved.limitUsd - total(await this.spending(outingId));
      const plan = await planFor(stills, tokens, leftUsd);
      try {
        if (!(await this.sendPlan(outingId, saved, model, plan, recordingsOf(stills), signal))) problems.add(NOTHING_LEFT);
        return;
      } catch (error) {
        if (!(error instanceof StillsChanged)) throw error;
      }
    }
  }

  /** Gives false when it stopped because the next request would cost too much. */
  private async sendPlan(
    outingId: string,
    saved: SavedProposing,
    model: Model,
    plan: PlannedRequest[],
    recordings: string[],
    signal: AbortSignal,
  ): Promise<boolean> {
    let batch: PreparedRequest[] = [];
    let bytes = 0;
    const sendBatch = async () => {
      if (batch.length > 0) await this.sendBatch(outingId, saved, batch, signal);
      batch = [];
      bytes = 0;
    };
    for (const request of plan) {
      signal.throwIfAborted();
      const shown = await this.show(outingId, request.stills);
      const params = paramsOf(model, request, shown, recordings);
      const mostUsd = mostCostOf(model, params, shown);
      const planned = batch.reduce((sum, part) => sum + part.mostUsd, 0);
      // Checked before each request, with everything that was spent before, also before a restart.
      if (total(await this.spending(outingId)) + planned + mostUsd > saved.limitUsd) {
        await sendBatch();
        return false;
      }
      const size = shown.reduce((sum, { picture }) => sum + (picture?.length ?? 0), 0) * 1.4;
      if (bytes + size > MOST_BYTES_PER_BATCH) await sendBatch();
      batch.push({ request, params, mostUsd });
      bytes += size;
    }
    await sendBatch();
    return true;
  }

  private async sendBatch(
    outingId: string,
    saved: SavedProposing,
    batch: PreparedRequest[],
    signal: AbortSignal,
  ): Promise<void> {
    const sent = batch.map(({ request }): SentRequest => ({ ...request, spending: randomUUID(), batch: null }));
    const spending = await this.spending(outingId);
    const entries = batch.map(({ mostUsd }, index) => ({ id: sent[index]?.spending ?? "", mostUsd, costUsd: null }));
    // Counted as spent before it's sent, so that an app that dies while sending it can't go over the cap.
    await this.saveSpending(outingId, { requests: [...spending.requests, ...entries] });
    saved.sent.push(...sent);
    await this.save(outingId, saved);
    try {
      if (signal.aborted) throw new NotSentError("The editor was stopped");
      const batchId = await this.claude.submit(
        batch.map(({ request, params }) => ({ customId: request.customId, params })),
        signal,
      );
      for (const request of sent) request.batch = batchId;
    } catch (error) {
      if (error instanceof NotSentError) await this.saveSpending(outingId, spending);
      throw error;
    }
    await this.save(outingId, saved);
  }

  /** Waits for the answers to everything that was sent, and keeps what they say. Adds what went wrong to `problems`. */
  private async collect(
    outingId: string,
    saved: SavedProposing,
    problems: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    for (const batchId of new Set(saved.sent.map(({ batch }) => batch))) {
      if (batchId === null) continue;
      const results = await this.claude.results(batchId, signal);
      // Not known what these requests cost, so they stay counted as the most they can cost.
      if (!results) problems.add("Claude doesn't have some of the answers any more. Try again to look at the rest.");
      const spending = await this.spending(outingId);
      for (const request of saved.sent.filter(({ batch }) => batch === batchId)) {
        const result = results?.find(({ custom_id }) => custom_id === request.customId)?.result;
        const entry = spending.requests.find(({ id }) => id === request.spending);
        if (result?.type === "succeeded") {
          if (entry) entry.costUsd = costOfAnswer(modelOf(request), result.message);
          try {
            keepAnswer(saved, request, foundIn(result.message, request.stills));
          } catch (error) {
            if (!(error instanceof UnusableAnswer)) throw error;
            problems.add(`${error.message}. Try again to look at the rest.`);
          }
        } else if (result) {
          // Requests that fail aren't billed.
          if (entry) entry.costUsd = 0;
          const reason = result.type === "errored" ? result.error.error.message : `A request was ${result.type}`;
          problems.add(`Claude couldn't answer: ${reason}`);
        } else if (results) {
          problems.add("Claude couldn't answer: An answer is missing");
        }
      }
      await this.saveSpending(outingId, spending);
      saved.sent = saved.sent.filter(({ batch }) => batch !== batchId);
      await this.save(outingId, saved);
    }
  }

  /**
   * What it costs to look at the stills that are left. Null when there is nothing left to do, and while answers that
   * are paid for can still be fetched, which has to be possible whatever is left of the cap.
   */
  private async estimate(
    outingId: string,
    saved: SavedProposing | null,
    stills: StillRef[],
    spentUsd: number,
  ): Promise<CostEstimate | null> {
    if (saved?.sent.some(({ batch }) => batch !== null)) return null;
    const left = saved ? notLookedAt(stills, saved) : stills;
    const unchecked = saved ? toCheck(saved, stills) : [];
    if (left.length === 0 && unchecked.length === 0) return null;
    const recordings = recordingsOf(stills);
    const tokens = await this.tokensPerStill(outingId, stills);
    const leftUsd = CAP_USD - spentUsd;
    const chosen = chooseStills(left, tokens, recordings, firstPassBudget(leftUsd, stills, tokens));
    const firstPass = mostCostOfPlan(FIRST_PASS, firstPassPlan(left, chosen, tokens, recordings), tokens, recordings);
    const shortlist = mostCostOfShortlist(stills, tokens);
    const canCheck = shortlistPlan(unchecked, stills, tokens, recordings, leftUsd - firstPass).length > 0;
    return {
      stillsSent: chosen.length,
      stillsLeft: left.length,
      mostUsd: chosen.length === 0 && !canCheck ? 0 : Math.min(leftUsd, firstPass + shortlist),
    };
  }

  /** Without those of files that are gone or were replaced by others, in the order they happened. */
  private async currentProposals(outingId: string, { proposals }: SavedProposing): Promise<Proposal[]> {
    const files = await this.analyses.files(outingId);
    const recordings = [...files.keys()];
    return proposals
      .flatMap(({ version, proposal }) => {
        const file = files.get(proposal.recording);
        if (file?.version !== version) return [];
        return [{ ...proposal, endSeconds: Math.min(proposal.endSeconds, file.durationSeconds) }];
      })
      .sort(
        (a, b) =>
          recordings.indexOf(a.recording) - recordings.indexOf(b.recording) ||
          a.startSeconds - b.startSeconds ||
          a.endSeconds - b.endSeconds,
      );
  }

  /** The stills of an analysis that has finished. */
  private async stillsToChooseFrom(outingId: string): Promise<StillRef[]> {
    return (await this.finishedStills(outingId)) ?? [];
  }

  /** Null unless the analysis has finished, also when another one starts while they are looked up. */
  private async finishedStills(outingId: string): Promise<StillRef[] | null> {
    const isFinished = async () => (await this.analyses.get(outingId)).state === "finished";
    if (!(await isFinished())) return null;
    const files = await this.analyses.files(outingId);
    const stills = await this.analyses.stills(outingId);
    if (!(await isFinished())) return null;
    return stills.map(({ recording, seconds }) => ({
      recording,
      seconds,
      version: files.get(recording)?.version ?? "",
    }));
  }

  /** Waits for an analysis that is under way, because it can add, replace and remove stills. */
  private async stillsOnceTaken(outingId: string, signal: AbortSignal): Promise<StillRef[]> {
    for (;;) {
      const stills = await this.finishedStills(outingId);
      if (stills) return stills;
      const { state } = await this.analyses.get(outingId);
      if (state === "not started" || state === "stopped" || state === "failed") {
        throw new ProposingProblem("The stills have to be taken first. Analyse the Outing again.");
      }
      await setTimeout(MS_BETWEEN_CHECKS_OF_ANALYSIS, undefined, { signal });
    }
  }

  /** What one still costs, judged by the first, because they are all as large. */
  private async tokensPerStill(outingId: string, stills: StillRef[]): Promise<number> {
    const [first] = stills;
    const picture = first && (await this.analyses.picture(outingId, first.recording, first.seconds));
    return picture ? tokensOfPicture(picture) : MOST_TOKENS_PER_PICTURE;
  }

  private async show(outingId: string, stills: StillRef[]): Promise<Shown[]> {
    const shown = await Promise.all(
      stills.map(async (still) => {
        const picture = await this.analyses.picture(outingId, still.recording, still.seconds);
        if (!picture) throw new StillsChanged();
        return { ...still, picture, tokens: tokensOfPicture(picture) };
      }),
    );
    // Looked up after the pictures, because the files of another version are only written once it is known.
    const files = await this.analyses.files(outingId);
    if (stills.some(({ recording, version }) => files.get(recording)?.version !== version)) throw new StillsChanged();
    return shown;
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
      if (typeof saved?.limitUsd === "number" && Array.isArray(saved.sent)) return saved as SavedProposing;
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

/** The first model only looks for Moments, and the stronger one only checks them. */
const modelOf = ({ checks }: PlannedRequest) => (checks.length === 0 ? FIRST_PASS : SHORTLIST);

/** Keeps what an answer says. */
function keepAnswer(saved: SavedProposing, request: PlannedRequest, found: FoundMoment[]): void {
  if (request.checks.length === 0) {
    saved.lookedAt.push(...request.covers);
    saved.unchecked.push(...found);
    return;
  }
  const checked = new Set(request.checks.map((check) => check.found.id));
  saved.unchecked = saved.unchecked.filter(({ id }) => !checked.has(id));
  saved.proposals.push(...found.map(proposalOf));
}

/** The stills that the first model hasn't looked at, and won't with what is already sent. */
function notLookedAt(stills: StillRef[], { lookedAt, sent }: SavedProposing): StillRef[] {
  const stretches = [...lookedAt, ...sent.flatMap(({ batch, covers }) => (batch === null ? [] : covers))];
  return stills.filter(
    ({ recording, version, seconds }) =>
      !stretches.some(
        (stretch) =>
          stretch.recording === recording &&
          stretch.version === version &&
          stretch.firstSeconds <= seconds &&
          seconds <= stretch.lastSeconds,
      ),
  );
}

/** What the first model found, wasn't sent to the stronger one, and can be, because its Recording is still there. */
function toCheck({ unchecked, sent }: SavedProposing, stills: StillRef[]): FoundMoment[] {
  const sentIds = new Set(sent.flatMap(({ batch, checks }) => (batch === null ? [] : checks.map(({ found }) => found.id))));
  return unchecked.filter((found) => !sentIds.has(found.id) && stillsOf(found, stills).length > 0);
}

const recordingsOf = (stills: StillRef[]) => [...new Set(stills.map(({ recording }) => recording))];

/**
 * What the first pass may spend of what is left, keeping enough back for the stronger model. The estimate and the
 * work use the same, so that the work sends as many stills as the estimate said.
 */
function firstPassBudget(leftUsd: number, stills: StillRef[], tokens: number): number {
  return leftUsd - Math.min(SHORTLIST_SHARE * leftUsd, mostCostOfShortlist(stills, tokens));
}

/** The most that checking as many Moments as ever are checked can cost. */
function mostCostOfShortlist(stills: StillRef[], tokens: number): number {
  const [anyStill] = stills;
  if (!anyStill) return 0;
  const { recording, version } = anyStill;
  const longest: FoundMoment = {
    id: "",
    recording,
    version,
    firstSeconds: 0,
    lastSeconds: 0,
    subject: "x".repeat(200),
    kind: "arrival and landmark",
    x: 0,
    y: 0,
    interest: 10,
  };
  const checks = Array.from({ length: MOST_CHECKED }, () => ({
    found: longest,
    stills: Array.from({ length: STILLS_PER_CHECK }, () => anyStill),
  }));
  return mostCostOfPlan(SHORTLIST, checkRequests(checks), tokens, recordingsOf(stills));
}

function total({ requests }: Spending): number {
  return requests.reduce((sum, { mostUsd, costUsd }) => sum + (costUsd ?? mostUsd), 0);
}

/** The places of as many stills as the budget allows, spread evenly over all. None when that is too few to be useful. */
function chooseStills(stills: StillRef[], tokens: number, recordings: string[], budgetUsd: number): number[] {
  const isAffordable = (count: number) => {
    const plan = firstPassPlan(stills, spread(stills.length, count), tokens, recordings);
    return mostCostOfPlan(FIRST_PASS, plan, tokens, recordings) <= budgetUsd;
  };
  if (isAffordable(stills.length)) return spread(stills.length, stills.length);
  let fits = 0;
  let tooMany = stills.length;
  while (tooMany - fits > 1) {
    const middle = Math.floor((fits + tooMany) / 2);
    if (isAffordable(middle)) fits = middle;
    else tooMany = middle;
  }
  return fits * MOST_STILLS_PER_SENT < stills.length ? [] : spread(stills.length, fits);
}

/** This many places out of all, spread evenly from the first to the last. */
function spread(all: number, count: number): number[] {
  if (count >= all) return Array.from({ length: all }, (_, index) => index);
  const step = count <= 1 ? 0 : (all - 1) / (count - 1);
  return Array.from({ length: count }, (_, index) => Math.round(index * step));
}

/** The chosen stills in requests small enough that the first model's prompts stay below the size that costs more. */
function firstPassPlan(stills: StillRef[], chosen: number[], tokens: number, recordings: string[]): PlannedRequest[] {
  const limit = FIRST_PASS.longPrompt?.overTokens ?? Infinity;
  const at = (places: number[]) => places.flatMap((place) => stills[place] ?? []);
  const fits = (count: number) => {
    const shown = at(chosen.slice(0, count)).map((still) => ({ ...still, picture: null, tokens }));
    return mostPromptTokens(firstPassRequest(FIRST_PASS, shown, recordings), shown) <= limit;
  };
  let perRequest = 1;
  while (perRequest < chosen.length && fits(perRequest + 1)) perRequest += 1;
  const requests: PlannedRequest[] = [];
  for (let from = 0; from < chosen.length; from += perRequest) {
    requests.push({
      customId: `first-${requests.length + 1}`,
      stills: at(chosen.slice(from, from + perRequest)),
      // Up to the next request's first still.
      covers: stretchesOf(stills.slice(chosen[from], chosen[from + perRequest])),
      checks: [],
    });
  }
  return requests;
}

/** These stills as stretches without holes, so that stills that are taken later in a hole count as new. */
function stretchesOf(stills: StillRef[]): Stretch[] {
  const stretches: Stretch[] = [];
  for (const { recording, version, seconds } of stills) {
    const last = stretches.at(-1);
    if (last?.recording === recording && seconds - last.lastSeconds <= SECONDS_BETWEEN_STILLS) last.lastSeconds = seconds;
    else stretches.push({ recording, version, firstSeconds: seconds, lastSeconds: seconds });
  }
  return stretches;
}

/** The most promising Moments, as many as the budget allows, each with the stills around its start and its end. */
function shortlistPlan(
  found: FoundMoment[],
  stills: StillRef[],
  tokens: number,
  recordings: string[],
  budgetUsd: number,
): PlannedRequest[] {
  for (let count = Math.min(MOST_CHECKED, found.length); count > 0; count -= 1) {
    const checks = mostPromising(found, count, recordings).map((one) => ({ found: one, stills: stillsOf(one, stills) }));
    const plan = checkRequests(checks);
    if (mostCostOfPlan(SHORTLIST, plan, tokens, recordings) <= budgetUsd) return plan;
  }
  return [];
}

/**
 * The most interesting ones, in the order they happened. Of those that are as interesting as the last one that fits,
 * it takes some from the whole Outing, so that its end isn't left out.
 */
function mostPromising(found: FoundMoment[], count: number, recordings: string[]): FoundMoment[] {
  const inOrder = [...found].sort((a, b) => order(a, recordings) - order(b, recordings));
  const lowest = inOrder.map(({ interest }) => interest).sort((a, b) => b - a)[count - 1] ?? 0;
  const better = inOrder.filter(({ interest }) => interest > lowest);
  const equal = inOrder.filter(({ interest }) => interest === lowest);
  const chosen = new Set([...better, ...spread(equal.length, count - better.length).map((place) => equal[place])]);
  return inOrder.filter((one) => chosen.has(one));
}

function checkRequests(checks: { found: FoundMoment; stills: StillRef[] }[]): PlannedRequest[] {
  const requests: PlannedRequest[] = [];
  for (let at = 0; at < checks.length; at += CHECKED_PER_REQUEST) {
    const part = checks.slice(at, at + CHECKED_PER_REQUEST);
    requests.push({
      customId: `check-${requests.length + 1}`,
      stills: part.flatMap(({ stills }) => stills),
      covers: [],
      checks: part.map(({ found, stills }) => ({ found, stills: stills.length })),
    });
  }
  return requests;
}

function mostCostOfPlan(model: Model, requests: PlannedRequest[], tokens: number, recordings: string[]): number {
  return requests.reduce((sum, request) => {
    const shown = request.stills.map((still) => ({ ...still, picture: null, tokens }));
    return sum + mostCostOf(model, paramsOf(model, request, shown, recordings), shown);
  }, 0);
}

/** A request of the first pass shows only stills, and one of the shortlist also the Moments it checks. */
function paramsOf(model: Model, request: PlannedRequest, shown: Shown[], recordings: string[]) {
  return request.checks.length === 0
    ? firstPassRequest(model, shown, recordings)
    : shortlistRequest(model, checksWithStills(request, shown), recordings);
}

function checksWithStills(request: PlannedRequest, shown: Shown[]): { found: FoundMoment; stills: Shown[] }[] {
  let at = 0;
  return request.checks.map(({ found, stills }) => {
    const part = shown.slice(at, at + stills);
    at += stills;
    return { found, stills: part };
  });
}

/**
 * The first and last still of a Moment and the ones just outside it, so that its start and end can be corrected, and
 * one from its middle when there is room. None when its Recording is gone.
 */
function stillsOf(found: FoundMoment, stills: StillRef[]): StillRef[] {
  const same = stills.filter(({ recording, version }) => recording === found.recording && version === found.version);
  const first = same.findIndex(({ seconds }) => seconds >= found.firstSeconds);
  const last = same.findLastIndex(({ seconds }) => seconds <= found.lastSeconds);
  if (first === -1 || last < first) return [];
  const places = new Set([first - 1, first, last, last + 1].filter((place) => same[place]));
  if (places.size < STILLS_PER_CHECK) places.add(Math.floor((first + last) / 2));
  return [...places].sort((a, b) => a - b).flatMap((place) => same[place] ?? []);
}

function proposalOf(found: FoundMoment): SavedProposal {
  return {
    version: found.version,
    proposal: {
      id: found.id,
      recording: found.recording,
      startSeconds: found.firstSeconds,
      // Its last still counts until the next one.
      endSeconds: found.lastSeconds + SECONDS_BETWEEN_STILLS,
      subject: found.subject,
      kind: found.kind,
      // The middle of a still is the camera's heading at the horizon.
      direction: { yaw: round((found.x - 0.5) * 360), pitch: round((0.5 - found.y) * 180) },
    },
  };
}

/** For sorting by when it happened. */
function order({ recording, firstSeconds }: FoundMoment, recordings: string[]): number {
  return recordings.indexOf(recording) * 1e7 + firstSeconds;
}

const round = (degrees: number) => Math.round(degrees * 10) / 10;
