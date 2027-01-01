import { type ReactNode, useEffect, useState } from "react";
import type { FolderContents, Recording } from "../api.ts";
import { formatDate, formatLength } from "./format.ts";
import { getRecordings, isMissing, messageOf } from "./localApp.ts";

/** `whenMissing` replaces the message when the folder isn't there. */
export function RecordingList(props: {
  folder: string;
  whenMissing: ReactNode;
  onOpen: (recording: Recording) => void;
}) {
  const { folder, whenMissing, onOpen } = props;
  const [contents, setContents] = useState<FolderContents | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isFolderMissing, setIsFolderMissing] = useState(false);

  useEffect(() => {
    let isCurrent = true;
    getRecordings(folder).then(
      (found) => {
        if (isCurrent) setContents(found);
      },
      (error: unknown) => {
        if (!isCurrent) return;
        setError(messageOf(error));
        setIsFolderMissing(isMissing(error));
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [folder]);

  return (
    <section>
      {isFolderMissing ? whenMissing : error !== null && <p role="alert">{error}</p>}
      {contents === null && error === null && <p>Looking for Recordings…</p>}
      {contents && (
        <>
          <h2>Recordings</h2>
          {contents.recordings.length === 0 ? (
            <p>There are no Insta360 X4 Recordings directly in this folder.</p>
          ) : (
            <table aria-label="Recordings">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Date</th>
                  <th className="number">Length</th>
                </tr>
              </thead>
              <tbody>
                {contents.recordings.map((recording) => (
                  <tr key={recording.name}>
                    <td>
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          onOpen(recording);
                        }}
                      >
                        {recording.name}
                      </button>
                    </td>
                    <td>{formatDate(recording.recordedAt)}</td>
                    <td className="number">{formatLength(recording.durationSeconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {contents.unusableFiles.length > 0 && (
            <>
              <h2>Files that can’t be used</h2>
              <table aria-label="Files that can’t be used">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {contents.unusableFiles.map((file) => (
                    <tr key={file.name}>
                      <td>{file.name}</td>
                      <td>{file.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </section>
  );
}
