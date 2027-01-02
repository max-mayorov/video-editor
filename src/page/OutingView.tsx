import { useEffect, useState } from "react";
import type { Outing, Recording } from "../api.ts";
import { AnalysisPanel } from "./AnalysisPanel.tsx";
import { FolderPicker } from "./FolderPicker.tsx";
import { formatLength, languageName } from "./format.ts";
import { changeOuting, getOuting, messageOf } from "./localApp.ts";
import { ProposalsPanel } from "./ProposalsPanel.tsx";
import { RecordingList } from "./RecordingList.tsx";
import { RecordingPlayer } from "./RecordingPlayer.tsx";
import { minutesOf, secondsOf, TargetLengthField } from "./TargetLengthField.tsx";

export function OutingView({ id, onClose }: { id: string; onClose: () => void }) {
  const [outing, setOuting] = useState<Outing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const [playing, setPlaying] = useState<Recording | null>(null);

  useEffect(() => {
    let isCurrent = true;
    getOuting(id).then(
      (found) => {
        if (isCurrent) setOuting(found);
      },
      (error: unknown) => {
        if (isCurrent) setError(messageOf(error));
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [id]);

  const back = (
    <p>
      <button type="button" onClick={onClose}>
        ← All Outings
      </button>
    </p>
  );
  if (outing === null) {
    return (
      <section>
        {back}
        {error === null ? <p>Opening the Outing…</p> : <p role="alert">{error}</p>}
      </section>
    );
  }

  if (playing !== null) {
    return (
      <RecordingPlayer
        folder={outing.folder}
        recording={playing}
        onClose={() => {
          setPlaying(null);
        }}
      />
    );
  }

  if (isPickingFolder) {
    return (
      <>
        <p>
          <button
            type="button"
            onClick={() => {
              setIsPickingFolder(false);
            }}
          >
            ← Back to the Outing
          </button>
        </p>
        <FolderPicker
          onPick={(folder) => {
            changeOuting(outing.id, { folder }).then(
              (changed) => {
                setOuting(changed);
                setIsPickingFolder(false);
              },
              (error: unknown) => {
                setError(messageOf(error));
                setIsPickingFolder(false);
              },
            );
          }}
        />
      </>
    );
  }

  return (
    <section>
      {back}
      <h2>{outing.name}</h2>
      <p className="muted">
        Spoken language: {languageName(outing.language)} · {outing.folder}
      </p>
      <TargetLengthForm
        key={outing.targetLengthSeconds}
        outing={outing}
        onChanged={(changed) => {
          setOuting(changed);
        }}
      />
      {error !== null && <p role="alert">{error}</p>}
      <AnalysisPanel outingId={outing.id} />
      <ProposalsPanel outingId={outing.id} />
      <RecordingList
        key={outing.folder}
        folder={outing.folder}
        onOpen={setPlaying}
        whenMissing={
          <div role="alert">
            <p>
              The folder of this Outing isn’t at {outing.folder} any more. It may have been moved or renamed, or
              be on a disk that isn’t connected. The Outing is still saved.
            </p>
            <p>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setIsPickingFolder(true);
                }}
              >
                Pick its new folder
              </button>
            </p>
          </div>
        }
      />
    </section>
  );
}

function TargetLengthForm({ outing, onChanged }: { outing: Outing; onChanged: (outing: Outing) => void }) {
  const [minutes, setMinutes] = useState(minutesOf(outing.targetLengthSeconds));
  const [error, setError] = useState<string | null>(null);
  const isChanged = secondsOf(minutes) !== outing.targetLengthSeconds;

  return (
    <form
      className="setup"
      onSubmit={(event) => {
        event.preventDefault();
        changeOuting(outing.id, { targetLengthSeconds: secondsOf(minutes) }).then(onChanged, (error: unknown) => {
          setError(messageOf(error));
        });
      }}
    >
      <TargetLengthField minutes={minutes} onChange={setMinutes} />{" "}
      <button type="submit" disabled={!isChanged}>
        Change
      </button>{" "}
      <span className="muted">Saved: {formatLength(outing.targetLengthSeconds)}</span>
      {error !== null && <p role="alert">{error}</p>}
    </form>
  );
}
