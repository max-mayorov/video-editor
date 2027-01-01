import { useState } from "react";
import { FolderPicker } from "./FolderPicker.tsx";
import { RecordingList } from "./RecordingList.tsx";

export function App() {
  const [folder, setFolder] = useState<string | null>(null);

  return (
    <main>
      <h1>360 Video Editor</h1>
      {folder === null ? (
        <FolderPicker onPick={setFolder} />
      ) : (
        <RecordingList
          folder={folder}
          onChangeFolder={() => {
            setFolder(null);
          }}
        />
      )}
    </main>
  );
}
