import { MAX_TARGET_LENGTH_SECONDS } from "../api.ts";

/** Target Lengths are typed in minutes, and saved in seconds. */
export function TargetLengthField({ minutes, onChange }: { minutes: string; onChange: (minutes: string) => void }) {
  return (
    <label>
      Target Length{" "}
      <input
        type="number"
        className="minutes"
        min={1 / 60}
        max={MAX_TARGET_LENGTH_SECONDS / 60}
        step="any"
        required
        value={minutes}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />{" "}
      minutes
    </label>
  );
}

export const secondsOf = (minutes: string) => Math.round(Number(minutes) * 60);

/** Rounded to a hundredth of a minute, so that a length in seconds such as 100 stays readable. */
export const minutesOf = (seconds: number) => String(Math.round((seconds / 60) * 100) / 100);
