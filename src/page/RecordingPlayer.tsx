import { useCallback, useEffect, useRef, useState } from "react";
import type { Recording } from "../api.ts";
import { formatLength } from "./format.ts";
import { messageOf } from "./localApp.ts";
import { type Direction, SphereView, turn, VIEW_WIDTH } from "./sphereView.ts";
import { streamVideo, type VideoStream } from "./videoStream.ts";

/** Sliding along the time bar asks for many times in a row. Only the one it rests on is stitched. */
const JUMP_DELAY_MS = 150;
const KEY_STEP = 5;
const KEY_TURNS: Record<string, [right: number, up: number]> = {
  ArrowLeft: [-KEY_STEP, 0],
  ArrowRight: [KEY_STEP, 0],
  ArrowUp: [0, KEY_STEP],
  ArrowDown: [0, -KEY_STEP],
};

/** Plays one Recording as a flat view, in which the user drags to look around. */
export function RecordingPlayer(props: { folder: string; recording: Recording; onClose: () => void }) {
  const { folder, recording, onClose } = props;
  const { name, durationSeconds } = recording;
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const view = useRef<SphereView>(null);
  const stream = useRef<VideoStream>(null);
  const nextJump = useRef<number>(undefined);
  const direction = useRef<Direction>({ yaw: 0, pitch: 0 });
  const [time, setTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isWaiting, setIsWaiting] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const streamFrom = useCallback(
    (start: number) => {
      const video = videoRef.current;
      if (!video) return;
      // Giving the element a new source pauses it.
      const wasPlaying = !video.paused && !video.ended;
      stream.current?.close();
      setError(null);
      setIsWaiting(true);
      stream.current = streamVideo(video, { folder, name, durationSeconds }, start, (problem) => {
        setError(messageOf(problem));
        setIsWaiting(false);
      });
      if (wasPlaying) play(video);
    },
    [folder, name, durationSeconds],
  );

  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    try {
      view.current ??= new SphereView(canvas);
    } catch (problem) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- only the real canvas can tell
      setError(messageOf(problem));
      return;
    }
    let nextPicture = 0;
    const showPicture = () => {
      view.current?.setPicture(video);
      view.current?.draw(direction.current);
      setIsWaiting(false);
      nextPicture = video.requestVideoFrameCallback(showPicture);
    };
    nextPicture = video.requestVideoFrameCallback(showPicture);
    streamFrom(0);
    return () => {
      video.cancelVideoFrameCallback(nextPicture);
      window.clearTimeout(nextJump.current);
      stream.current?.close();
    };
  }, [streamFrom]);

  function look(right: number, up: number) {
    direction.current = turn(direction.current, right, up);
    view.current?.draw(direction.current);
  }

  function jumpTo(target: number) {
    const video = videoRef.current;
    if (!video) return;
    window.clearTimeout(nextJump.current);
    nextJump.current = undefined;
    setTime(target);
    if (isReady(video, target)) {
      video.currentTime = target;
      return;
    }
    nextJump.current = window.setTimeout(() => {
      nextJump.current = undefined;
      streamFrom(target);
    }, JUMP_DELAY_MS);
  }

  function togglePlaying() {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused && !video.ended) {
      video.pause();
      return;
    }
    if (video.ended) jumpTo(0);
    play(video);
  }

  return (
    <section aria-label={name}>
      <p>
        <button type="button" onClick={onClose}>
          Back to the Recordings
        </button>{" "}
        <span className="muted">{name}</span>
      </p>
      {error !== null && <p role="alert">{error}</p>}
      <div className="view">
        <canvas
          ref={canvasRef}
          width={1920}
          height={1080}
          tabIndex={0}
          role="img"
          aria-label="Flat view. Drag or use the arrow keys to look around."
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            // The picture follows the pointer, so the view turns the other way.
            const degreesPerPixel = VIEW_WIDTH / event.currentTarget.clientWidth;
            look(-event.movementX * degreesPerPixel, event.movementY * degreesPerPixel);
          }}
          onKeyDown={(event) => {
            const step = KEY_TURNS[event.key];
            if (!step) return;
            event.preventDefault();
            look(...step);
          }}
        />
        {isWaiting && <p role="status">Getting the picture ready…</p>}
      </div>
      <video
        ref={videoRef}
        hidden
        playsInline
        onPlay={() => {
          setIsPlaying(true);
        }}
        onPause={() => {
          setIsPlaying(false);
        }}
        onEnded={() => {
          setIsPlaying(false);
        }}
        onWaiting={() => {
          setIsWaiting(true);
        }}
        onCanPlay={() => {
          setIsWaiting(false);
        }}
        onTimeUpdate={(event) => {
          // While a jump is getting ready, the video is still somewhere else.
          if (nextJump.current === undefined && event.currentTarget.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            setTime(event.currentTarget.currentTime);
          }
        }}
      />
      <div className="controls">
        <button type="button" className="primary" onClick={togglePlaying}>
          {isPlaying ? "Pause" : "Play"}
        </button>
        <input
          type="range"
          aria-label="Time"
          aria-valuetext={formatLength(time)}
          min={0}
          max={durationSeconds}
          step={0.1}
          value={time}
          onChange={(event) => {
            jumpTo(Math.min(event.target.valueAsNumber, Math.max(0, durationSeconds - 0.5)));
          }}
        />
        <span className="number">
          {formatLength(time)} / {formatLength(durationSeconds)}
        </span>
      </div>
      <p className="muted">Drag the picture to look around.</p>
    </section>
  );
}

function play(video: HTMLVideoElement) {
  // Rejects when the user pauses, jumps or leaves before the first picture, which needs no answer.
  video.play().catch(() => undefined);
}

function isReady(video: HTMLVideoElement, time: number): boolean {
  const { buffered } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= time && time < buffered.end(i)) return true;
  }
  return false;
}
