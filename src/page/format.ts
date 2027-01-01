import { SPOKEN_LANGUAGES } from "../api.ts";

export function formatDate(recordedAt: string | null): string {
  if (recordedAt === null) return "Unknown";
  // Without a time zone, the browser shows the camera's own time unchanged.
  return new Date(recordedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Formats a length as 0:42, 12:05 or 1:02:03. */
export function formatLength(durationSeconds: number): string {
  const total = Math.round(durationSeconds);
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

export function languageName(code: string): string {
  return SPOKEN_LANGUAGES.find((language) => language.code === code)?.name ?? code;
}
