import { useState } from "react";
import { type Outing, SPOKEN_LANGUAGES, type SpokenLanguage } from "../api.ts";
import { createOuting, messageOf } from "./localApp.ts";
import { secondsOf, TargetLengthField } from "./TargetLengthField.tsx";

export function OutingSetupForm({
  folder,
  onCreated,
  onCancel,
}: {
  folder: string;
  onCreated: (outing: Outing) => void;
  onCancel: () => void;
}) {
  const [language, setLanguage] = useState("");
  const [minutes, setMinutes] = useState("3");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  return (
    <section>
      <h2>Set up the Outing</h2>
      <p className="muted">{folder}</p>
      <form
        className="setup"
        onSubmit={(event) => {
          event.preventDefault();
          setIsSaving(true);
          createOuting({
            folder,
            language: language as SpokenLanguage,
            targetLengthSeconds: secondsOf(minutes),
          }).then(onCreated, (error: unknown) => {
            setError(messageOf(error));
            setIsSaving(false);
          });
        }}
      >
        <label>
          Spoken language{" "}
          <select
            required
            value={language}
            onChange={(event) => {
              setLanguage(event.target.value);
            }}
          >
            <option value="" disabled>
              Choose…
            </option>
            {SPOKEN_LANGUAGES.map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <TargetLengthField minutes={minutes} onChange={setMinutes} />
        {error !== null && <p role="alert">{error}</p>}
        <p>
          <button type="submit" className="primary" disabled={isSaving}>
            Save the Outing
          </button>{" "}
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </p>
      </form>
    </section>
  );
}
