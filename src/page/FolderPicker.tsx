import { useEffect, useState } from "react";
import type { FolderListing } from "../api.ts";
import { getFolders, messageOf } from "./localApp.ts";

export function FolderPicker({ onPick }: { onPick: (folder: string) => void }) {
  const [requested, setRequested] = useState({ path: "~" });
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [typedPath, setTypedPath] = useState("~");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let isLatest = true;
    getFolders(requested.path).then(
      (opened) => {
        if (!isLatest) return;
        setListing(opened);
        setTypedPath(opened.path);
        setError(null);
      },
      (error: unknown) => {
        if (isLatest) setError(messageOf(error));
      },
    );
    return () => {
      isLatest = false;
    };
  }, [requested]);

  // Waiting for the home folder keeps its answer from replacing a path the user is typing.
  if (listing === null && error === null) return <p>Opening your home folder…</p>;

  return (
    <section>
      <h2>Pick the folder with your Recordings</h2>
      <form
        className="path"
        onSubmit={(event) => {
          event.preventDefault();
          setRequested({ path: typedPath });
        }}
      >
        <input
          aria-label="Folder path"
          value={typedPath}
          spellCheck={false}
          onChange={(event) => {
            setTypedPath(event.target.value);
          }}
        />
        <button type="submit">Go</button>
      </form>
      {error !== null && <p role="alert">{error}</p>}
      {listing && (
        <>
          <ul className="folders">
            {listing.parent !== null && (
              <li>
                <button
                  type="button"
                  onClick={() => {
                    setRequested({ path: listing.parent ?? "/" });
                  }}
                >
                  ↑ Up one folder
                </button>
              </li>
            )}
            {listing.subfolders.map((folder) => (
              <li key={folder.path}>
                <button
                  type="button"
                  onClick={() => {
                    setRequested({ path: folder.path });
                  }}
                >
                  {folder.name}
                </button>
              </li>
            ))}
          </ul>
          {/* After a failed request, the listing is only there to navigate from. */}
          {error === null && (
            <p>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  onPick(listing.path);
                }}
              >
                Use this folder
              </button>{" "}
              <span className="muted">{listing.path}</span>
            </p>
          )}
        </>
      )}
    </section>
  );
}
