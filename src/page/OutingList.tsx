import { useEffect, useState } from "react";
import type { Outing } from "../api.ts";
import { formatLength, languageName } from "./format.ts";
import { getOutings, messageOf } from "./localApp.ts";

export function OutingList({ onOpen, onStart }: { onOpen: (id: string) => void; onStart: () => void }) {
  const [outings, setOutings] = useState<Outing[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isCurrent = true;
    getOutings().then(
      (found) => {
        if (isCurrent) setOutings(found);
      },
      (error: unknown) => {
        if (isCurrent) setError(messageOf(error));
      },
    );
    return () => {
      isCurrent = false;
    };
  }, []);

  return (
    <section>
      <p>
        <button type="button" className="primary" onClick={onStart}>
          Start a new Outing
        </button>
      </p>
      {error !== null && <p role="alert">{error}</p>}
      {outings === null && error === null && <p>Looking for your Outings…</p>}
      {outings !== null && outings.length > 0 && (
        <>
          <h2>Your Outings</h2>
          <ul className="folders" aria-label="Your Outings">
            {outings.map((outing) => (
              <li key={outing.id}>
                <button
                  type="button"
                  onClick={() => {
                    onOpen(outing.id);
                  }}
                >
                  {outing.name}{" "}
                  <span className="muted">
                    {languageName(outing.language)} · {formatLength(outing.targetLengthSeconds)} · {outing.folder}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
