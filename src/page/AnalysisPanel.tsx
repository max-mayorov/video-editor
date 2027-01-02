import { useEffect, useState } from "react";
import type { Analysis } from "../api.ts";
import { formatTimeLeft } from "./format.ts";
import { getAnalysis, messageOf, startAnalysis, stopAnalysis } from "./localApp.ts";

const REFRESH_MS = 1000;

/** Starts and follows the analysis of an Outing, which goes on without the page. */
export function AnalysisPanel({ outingId }: { outingId: string }) {
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    // While a command is on its way, an older answer could undo what it shows.
    if (isBusy) return;
    let isCurrent = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const found = await getAnalysis(outingId);
        if (!isCurrent) return;
        setAnalysis(found);
        setError(null);
        if (!isUnderWay(found)) return;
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

  const send = (command: (id: string) => Promise<Analysis>) => {
    setIsBusy(true);
    setError(null);
    command(outingId)
      .then(setAnalysis, (error: unknown) => {
        setError(messageOf(error));
      })
      .finally(() => {
        setIsBusy(false);
      });
  };

  return (
    <section aria-label="Analysis">
      <h2>Analysis</h2>
      {error !== null && <p role="alert">{error}</p>}
      {analysis === null && error === null && <p>Looking up the analysis…</p>}
      {analysis !== null && (
        <>
          <Progress analysis={analysis} />
          <p>
            {isUnderWay(analysis) ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  send(stopAnalysis);
                }}
              >
                Stop
              </button>
            ) : (
              <button
                type="button"
                className={analysis.state === "finished" && !hasFailures(analysis) ? undefined : "primary"}
                disabled={isBusy}
                onClick={() => {
                  send(startAnalysis);
                }}
              >
                {startLabel(analysis)}
              </button>
            )}
          </p>
        </>
      )}
    </section>
  );
}

function Progress({ analysis }: { analysis: Analysis }) {
  const { state, recordings } = analysis;
  const failures = recordings.filter(({ error }) => error !== null);
  const taken = recordings.reduce((sum, { stillsTaken }) => sum + stillsTaken, 0);
  const planned = recordings.reduce((sum, { stillsPlanned }) => sum + stillsPlanned, 0);

  return (
    <>
      <p role="status">{summaryOf(analysis, taken, planned)}</p>
      {analysis.error !== null && <p role="alert">{analysis.error}</p>}
      {planned > 0 && state !== "finished" && (
        <progress aria-label="Stills taken" value={taken} max={planned}>
          {taken} of {planned}
        </progress>
      )}
      {isUnderWay(analysis) && (
        <p className="muted">You can close this page. Leave the editor itself running, and it goes on by itself.</p>
      )}
      {failures.length > 0 && (
        <div role="alert">
          <p>{failures.length === 1 ? "This Recording" : "These Recordings"} couldn’t be fully analysed:</p>
          <ul aria-label="Recordings that failed">
            {failures.map(({ name, error }) => (
              <li key={name}>
                {name}: {error}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function summaryOf({ state, recordings, secondsLeft }: Analysis, taken: number, planned: number): string {
  const progress = `${taken} of ${planned} stills taken`;
  const complete = recordings.filter(({ error }) => error === null).length;
  switch (state) {
    case "not started":
      return "The editor goes through all Recordings by itself, and takes small stills to find Moments in.";
    case "waiting":
      return "Waiting for its turn.";
    case "running":
      if (planned === 0) return "Looking for Recordings…";
      return secondsLeft === null ? progress : `${progress}, ${formatTimeLeft(secondsLeft)}`;
    case "stopped":
      return planned === 0 ? "Stopped." : `Stopped. ${progress}.`;
    case "failed":
      return planned === 0 ? "The analysis couldn’t start." : `The analysis couldn’t go on. ${progress}.`;
    case "finished":
      if (recordings.length === 0) return "There were no Recordings to analyse.";
      return `Analysed ${complete} of ${recordings.length} Recordings. ${progress}.`;
  }
}

function startLabel(analysis: Analysis): string {
  if (analysis.state === "not started") return "Analyse the Outing";
  if (analysis.state === "stopped") return "Continue";
  if (analysis.state === "failed" || hasFailures(analysis)) return "Try again";
  return "Check for new Recordings";
}

const isUnderWay = ({ state }: Analysis) => state === "running" || state === "waiting";

const hasFailures = ({ recordings }: Analysis) => recordings.some(({ error }) => error !== null);
