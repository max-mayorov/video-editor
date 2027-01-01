/** Target Lengths are typed in minutes, and saved in seconds. */
export function TargetLengthField({ minutes, onChange }: { minutes: string; onChange: (minutes: string) => void }) {
  return (
    <label>
      Target Length{" "}
      <input
        type="number"
        className="minutes"
        min={0.5}
        max={120}
        step={0.5}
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

export const minutesOf = (seconds: number) => String(seconds / 60);
