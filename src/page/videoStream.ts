import { getVideo } from "./localApp.ts";

/** How much to have ready. The stitcher waits once this much is there. */
const SECONDS_AHEAD = 8;
/** Kept for jumping back a little. The browser only has room for about 20 seconds of this video. */
const SECONDS_BEHIND = 4;

export interface VideoStream {
  close(): void;
}

/**
 * Plays a Recording's stitched video in a video element while it is still being made, from `start`
 * onwards. Calls `onError` when the video can't start or stops early.
 */
export function streamVideo(
  video: HTMLVideoElement,
  recording: { folder: string; name: string; durationSeconds: number },
  start: number,
  onError: (error: unknown) => void,
): VideoStream {
  const abort = new AbortController();
  const { signal } = abort;
  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  video.src = url;

  run().catch((error: unknown) => {
    if (!signal.aborted) onError(error);
  });

  async function run() {
    const [response] = await Promise.all([
      getVideo(recording.folder, recording.name, start, signal),
      source.readyState === "open" ? undefined : nextEvent(source, "sourceopen", signal),
    ]);
    const type = response.headers.get("Content-Type") ?? "";
    if (!response.body || !MediaSource.isTypeSupported(type)) throw new Error("This browser can't play the video");
    const buffer = source.addSourceBuffer(type);
    source.duration = recording.durationSeconds;
    video.currentTime = start;

    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await changeBuffer(buffer, () => {
        buffer.appendBuffer(value);
      });
      startAtFirstPicture(buffer);
      while (secondsAhead() > SECONDS_AHEAD) {
        await nextEvent(video, "timeupdate", signal);
      }
      await forgetWatched(buffer);
    }
    const isComplete = video.buffered.length > 0 && secondsAhead() + video.currentTime > recording.durationSeconds - 1;
    source.endOfStream();
    if (!isComplete) throw new Error("Stitching stopped before the end of the Recording");
  }

  /** The first picture can come a fraction after the time that was asked for, and the video waits for it. */
  function startAtFirstPicture(buffer: SourceBuffer) {
    if (buffer.buffered.length === 0) return;
    const first = buffer.buffered.start(0);
    if (video.currentTime < first && first - video.currentTime < 0.5) video.currentTime = first;
  }

  function secondsAhead() {
    const { buffered, currentTime } = video;
    return buffered.length === 0 ? 0 : buffered.end(buffered.length - 1) - currentTime;
  }

  async function forgetWatched(buffer: SourceBuffer) {
    const end = video.currentTime - SECONDS_BEHIND;
    if (buffer.buffered.length === 0 || buffer.buffered.start(0) > end - 1) return;
    await changeBuffer(buffer, () => {
      buffer.remove(0, end);
    });
  }

  async function changeBuffer(buffer: SourceBuffer, change: () => void) {
    signal.throwIfAborted();
    const done = nextEvent(buffer, "updateend", signal);
    change();
    await done;
  }

  return {
    close() {
      abort.abort();
      URL.revokeObjectURL(url);
    },
  };
}

function nextEvent(target: EventTarget, type: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const happened = () => {
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const stop = () => {
      target.removeEventListener(type, happened);
      reject(new DOMException("The video was closed", "AbortError"));
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener("abort", stop, { once: true });
    target.addEventListener(type, happened, { once: true });
  });
}
