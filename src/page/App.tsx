import { useState } from "react";
import type { Recording } from "../api.ts";
import { FolderPicker } from "./FolderPicker.tsx";
import { RecordingList } from "./RecordingList.tsx";
import { RecordingPlayer } from "./RecordingPlayer.tsx";

export function App() {
  const [folder, setFolder] = useState<string | null>(null);
  const [recording, setRecording] = useState<Recording | null>(null);

  return (
    <main>
      <h1>360 Video Editor</h1>
      {folder === null ? (
        <FolderPicker onPick={setFolder} />
      ) : recording !== null ? (
        <RecordingPlayer
          folder={folder}
          recording={recording}
          onClose={() => {
            setRecording(null);
          }}
        />
      ) : (
        <RecordingList
          folder={folder}
          onOpen={setRecording}
          onChangeFolder={() => {
            setFolder(null);
          }}
        />
      )}
    </main>
  );
}
