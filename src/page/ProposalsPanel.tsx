import { useEffect, useState } from "react";
import type { Proposal, Proposing } from "../api.ts";
import { formatLength, formatUsd } from "./format.ts";
import { getProposing, messageOf, startProposing } from "./localApp.ts";

const REFRESH_MS = 2000;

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
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    // While a command is on its way, an older answer could undo what it shows.
    if (isBusy) return;
    let isCurrent = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const found = await getProposing(outingId);
        if (!isCurrent) return;
        setProposing(found);
        setError(null);
        if (!isChanging(found)) return;
      } catch (error) {
        if (!isCurrent) return;
        setError(messageOf(error));
      }
      timer = window.setTimeout(() => void refresh(), REFRESH_MS);
    };
    void refresh();
    return () => {
      isCurrent = false;
      window.clearTimeout(timer);
    };
  }, [outingId, isBusy]);

  const start = (agreedUsd: number | null) => {
    setIsBusy(true);
    setError(null);
    startProposing(outingId, agreedUsd)
      .then(setProposing, (error: unknown) => {
        setError(messageOf(error));
      })
      .finally(() => {
        setIsBusy(false);
      });
  };

  return (
    <section aria-label="Moments">
      <h2>Moments</h2>
      {error !== null && <p role="alert">{error}</p>}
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
  const { state, estimate, claudeProblem, spentUsd, capUsd } = proposing;
  const problem = claudeProblem !== null && <p role="alert">{claudeProblem}</p>;
  const spent = spentUsd > 0 && <p className="muted">Spent on this Outing so far: at most {formatUsd(spentUsd)}.</p>;
  switch (state) {
    case "not ready":
      return <p className="muted">Once the stills are taken, Claude looks at them to find Moments.</p>;
    case "not started":
      if (!estimate) return null;
      return (
        <>
          <p role="status">
            {estimate.stillsSent === estimate.stillsTaken
              ? `Claude looks at all ${estimate.stillsTaken} stills`
              : `Claude looks at ${estimate.stillsSent} of the ${estimate.stillsTaken} stills, spread evenly, to stay under the cap`}
            . This costs at most {formatUsd(estimate.mostUsd)}, and never more than €{capUsd} for this Outing. Only the
            small stills are sent.
          </p>
          {spent}
          {problem}
          {estimate.stillsSent > 0 && (
            <p>
              <button
                type="button"
                className="primary"
                disabled={isBusy || claudeProblem !== null}
                onClick={() => {
                  onStart(estimate.mostUsd);
                }}
              >
                Find Moments for at most {formatUsd(estimate.mostUsd)}
              </button>
            </p>
          )}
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
        </>
      );
    case "failed":
      return (
        <>
          <p role="status">Finding Moments couldn’t go on.</p>
          {proposing.error !== null && <p role="alert">{proposing.error}</p>}
          {problem}
          {spent}
          <p>
            <button
              type="button"
              className="primary"
              disabled={isBusy || claudeProblem !== null}
              onClick={() => {
                onStart(null);
              }}
            >
              Try again
            </button>
          </p>
        </>
      );
    case "finished":
      return (
        <>
          <p role="status">
            Claude proposed {proposing.proposals.length === 1 ? "1 Moment" : `${proposing.proposals.length} Moments`}{" "}
            for {formatUsd(spentUsd)}.
          </p>
          {proposing.proposals.length > 0 && (
            <ul aria-label="Proposals">
              {proposing.proposals.map((proposal) => (
                <li key={proposal.id}>
                  <strong>{KIND_NAMES[proposal.kind]}:</strong> {proposal.subject}{" "}
                  <span className="muted">
                    {proposal.recording}, {formatLength(proposal.startSeconds)} to {formatLength(proposal.endSeconds)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      );
  }
}

const isChanging = ({ state }: Proposing) => state === "not ready" || state === "waiting" || state === "running";
