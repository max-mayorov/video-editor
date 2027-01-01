import { useState } from "react";
import { FolderPicker } from "./FolderPicker.tsx";
import { OutingList } from "./OutingList.tsx";
import { OutingSetupForm } from "./OutingSetupForm.tsx";
import { OutingView } from "./OutingView.tsx";

type Screen =
  | { name: "outings" }
  | { name: "pick folder" }
  | { name: "set up"; folder: string }
  | { name: "outing"; id: string };

export function App() {
  const [screen, setScreen] = useState<Screen>({ name: "outings" });
  const showOutings = () => {
    setScreen({ name: "outings" });
  };

  return (
    <main>
      <h1>360 Video Editor</h1>
      {screen.name === "outings" && (
        <OutingList
          onStart={() => {
            setScreen({ name: "pick folder" });
          }}
          onOpen={(id) => {
            setScreen({ name: "outing", id });
          }}
        />
      )}
      {screen.name === "pick folder" && (
        <>
          <p>
            <button type="button" onClick={showOutings}>
              ← All Outings
            </button>
          </p>
          <FolderPicker
            onPick={(folder) => {
              setScreen({ name: "set up", folder });
            }}
          />
        </>
      )}
      {screen.name === "set up" && (
        <OutingSetupForm
          folder={screen.folder}
          onCreated={(outing) => {
            setScreen({ name: "outing", id: outing.id });
          }}
          onCancel={() => {
            setScreen({ name: "pick folder" });
          }}
        />
      )}
      {screen.name === "outing" && <OutingView id={screen.id} onClose={showOutings} />}
    </main>
  );
}
