import { useEffect, useState } from "react";
import type { CostEstimate, Proposal, Proposing } from "../api.ts";
import { formatLength, formatUsd } from "./format.ts";
import { getProposing, messageOf, startProposing } from "./localApp.ts";

const REFRESH_MS = 2000;

/** While nothing is under way, because a new analysis can add stills, and Claude can be reached again. */
const REFRESH_SETTLED_MS = 10_000;

const KIND_NAMES: Record<Proposal["kind"], string> = {
  scenery: "Scenery",
  action: "Action",
  reaction: "Reaction",
  speech: "Speech",
  animal: "Animal",
  "arrival and landmark": "Arrival and landmark",
};

/** Shows what finding Moments with Claude costs, starts it once the user agrees, and lists the Proposals. */
export function ProposalsPanel({ outingId }: { outingId: string }) {
  const [proposing, setProposing] = useState<Proposing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    // While a command is on its way, an older answer could undo what it shows.
    if (isBusy) return;
    let isCurrent = true;
    let timer: number | undefined;
    const refresh = async () => {
      let wait = REFRESH_MS;
      try {
        const found = await getProposing(outingId);
        if (!isCurrent) return;
        setProposing(found);
        setError(null);
        if (["not started", "finished", "failed"].includes(found.state)) wait = REFRESH_SETTLED_MS;
      } catch (error) {
        if (!isCurrent) return;
        setError(messageOf(error));
      }
      timer = window.setTimeout(() => void refresh(), wait);
    };
    void refresh();
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
    };
  }, [outingId, isBusy]);

  const start = (agreedUsd: number | null) => {
    setIsBusy(true);
    setStartError(null);
    startProposing(outingId, agreedUsd)
      .then(setProposing, (error: unknown) => {
        setStartError(messageOf(error));
      })
      .finally(() => {
        setIsBusy(false);
      });
  };

  return (
    <section aria-label="Moments">
      <h2>Moments</h2>
      {error !== null && <p role="alert">{error}</p>}
      {startError !== null && <p role="alert">{startError}</p>}
      {proposing !== null && <Content proposing={proposing} isBusy={isBusy} onStart={start} />}
    </section>
  );
}

function Content({
  proposing,
  isBusy,
  onStart,
}: {
  proposing: Proposing;
  isBusy: boolean;
  onStart: (agreedUsd: number | null) => void;
}) {
  const { state, estimate, claudeProblem, spentUsd } = proposing;
  const problem = claudeProblem !== null && <p role="alert">{claudeProblem}</p>;
  const spent = spentUsd > 0 && <p className="muted">Spent on this Outing so far: at most {formatUsd(spentUsd)}.</p>;
  const startButton = (label: string, agreedUsd: number | null) => (
    <p>
      <button
        type="button"
        className="primary"
        disabled={isBusy || claudeProblem !== null}
        onClick={() => {
          onStart(agreedUsd);
        }}
      >
        {label}
      </button>
    </p>
  );
  const list = <ProposalList proposals={proposing.proposals} />;
  switch (state) {
    case "not ready":
      return <p className="muted">Once the stills are taken, Claude looks at them to find Moments.</p>;
    case "not started":
      if (!estimate) return null;
      return (
        <>
          <p role="status">{explain(estimate, proposing.capUsd)}</p>
          {spent}
          {problem}
          {estimate.mostUsd > 0 &&
            startButton(`Find Moments for at most ${formatUsd(estimate.mostUsd)}`, estimate.mostUsd)}
        </>
      );
    case "waiting":
    case "running":
      return (
        <>
          <p role="status">
            {state === "waiting" ? "Waiting for its turn." : "Claude is looking at the stills. This can take a few hours."}
          </p>
          {spent}
          <p className="muted">You can close this page. Leave the editor itself running, and it goes on by itself.</p>
          {list}
        </>
      );
    case "failed":
      return (
        <>
          <p role="status">Finding Moments couldn’t go on.</p>
          {proposing.error !== null && <p role="alert">{proposing.error}</p>}
          {problem}
          {estimate && <p>{explain(estimate, proposing.capUsd)}</p>}
          {spent}
          {!estimate && startButton("Try again", null)}
          {estimate &&
            estimate.mostUsd > 0 &&
            startButton(`Try again for at most ${formatUsd(estimate.mostUsd)}`, estimate.mostUsd)}
          {list}
        </>
      );
    case "finished":
      return (
        <>
          <p role="status">
            Claude proposed {proposing.proposals.length === 1 ? "1 Moment" : `${proposing.proposals.length} Moments`}{" "}
            for {formatUsd(spentUsd)}.
          </p>
          {estimate && (
            <>
              <p>There are new stills since then. {explain(estimate, proposing.capUsd)}</p>
              {problem}
              {estimate.mostUsd > 0 &&
                startButton(`Look at the new stills for at most ${formatUsd(estimate.mostUsd)}`, estimate.mostUsd)}
            </>
          )}
          {list}
        </>
      );
  }
}

/** What Claude would look at, and what that costs. */
function explain({ stillsSent, stillsLeft, mostUsd }: CostEstimate, capUsd: number): string {
  if (mostUsd === 0) {
    const what = stillsLeft === 0 ? "check the Moments it found" : `look at the ${countOfStills(stillsLeft)} left`;
    return `What is left of the €${capUsd} for this Outing isn’t enough for Claude to ${what}.`;
  }
  const what =
    stillsSent === 0
      ? "Claude still has to check the Moments it found."
      : stillsSent === stillsLeft
        ? `Claude looks at all ${countOfStills(stillsLeft)}.`
        : `Claude looks at ${stillsSent} of the ${countOfStills(stillsLeft)}, spread evenly, to stay under the cap.`;
  return `${what} This costs at most ${formatUsd(mostUsd)}, and never more than €${capUsd} for this Outing. Only the small stills are sent.`;
}

const countOfStills = (count: number) => (count === 1 ? "1 still" : `${count} stills`);

function ProposalList({ proposals }: { proposals: Proposal[] }) {
  if (proposals.length === 0) return null;
  return (
    <ul aria-label="Proposals">
      {proposals.map((proposal) => (
        <li key={proposal.id}>
          <strong>{KIND_NAMES[proposal.kind]}:</strong> {proposal.subject}{" "}
          <span className="muted">
            {proposal.recording}, {formatLength(proposal.startSeconds)} to {formatLength(proposal.endSeconds)}
          </span>
        </li>
      ))}
    </ul>
  );
}
