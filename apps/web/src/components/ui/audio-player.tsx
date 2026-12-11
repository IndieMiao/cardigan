import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/utils.js";
import { IconButton } from "./button.js";
import { PauseIcon, PlayIcon } from "./icons.js";
import { Slider } from "./slider.js";

/**
 * C-971: an audio file played in place (never automatically) on one row:
 * play/pause, a progress slider filling the rest, and “current / total”.
 * The `<audio>` element (no browser controls) does the playing; starting
 * one pauses any other audio on the page. The recorded duration shows at
 * once; the file's own replaces it once its header is read. `compact` (a
 * system line) is the same row at a fixed width.
 */
export function AudioPlayer({
  src,
  name,
  duration,
  compact = false,
  className,
}: {
  src: string;
  /** The file's name; the controls are named `播放 hit.wav` and so on. */
  name: string;
  /** Seconds, as the uploader measured them. */
  duration?: number | undefined;
  compact?: boolean;
  className?: string | undefined;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [read, setRead] = useState<number>();
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const total = read ?? duration;

  // Follow the playhead every frame while playing; `timeupdate` alone moves
  // a sub-second sound effect in two or three jumps.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      if (audio.current) setTime(audio.current.currentTime);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (el.paused) el.play()?.catch(() => setPlaying(false));
    else el.pause();
  };
  const seek = (value: number) => {
    const el = audio.current;
    if (!el) return;
    el.currentTime = value;
    setTime(value);
  };
  const action = playing ? "暂停" : "播放";
  const progress = formatAudioProgress(time, total);

  return (
    <div
      data-ui="audio-player"
      data-compact={compact ? "" : undefined}
      className={cn("ui-audio-player", className)}
    >
      <IconButton
        variant="ghost"
        aria-label={`${action} ${name}`}
        onClick={toggle}
      >
        {playing ? (
          <PauseIcon aria-hidden="true" />
        ) : (
          <PlayIcon aria-hidden="true" />
        )}
      </IconButton>
      <Slider
        className="ui-audio-player-progress"
        aria-label={`进度 ${name}`}
        aria-valuetext={formatAudioProgress(time, total, true)}
        min={0}
        max={total || 1}
        step={total !== undefined && total >= 10 ? 1 : 0.1}
        value={[Math.min(time, total ?? 0)]}
        disabled={!total}
        onValueChange={([value]) => {
          if (value !== undefined) seek(value);
        }}
      />
      <span className="ui-audio-player-time">{progress}</span>
      {/* biome-ignore lint/a11y/useMediaCaption: user uploads carry no caption track. */}
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onLoadedMetadata={(event) => {
          const value = event.currentTarget.duration;
          if (Number.isFinite(value) && value > 0) setRead(value);
        }}
        onPlay={(event) => {
          const self = event.currentTarget;
          for (const other of document.querySelectorAll("audio"))
            if (other !== self && !other.paused) other.pause();
          setPlaying(true);
        }}
        onPause={(event) => {
          setPlaying(false);
          setTime(event.currentTarget.currentTime);
        }}
        onEnded={(event) => {
          setPlaying(false);
          setTime(event.currentTarget.currentTime);
        }}
        onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
      />
    </div>
  );
}

/**
 * Under 10 seconds (most sound effects) to a tenth, e.g. `0.6 秒`; longer
 * ones as `m:ss`, or `h:mm:ss` from an hour on.
 */
export function formatAudioDuration(seconds: number): string {
  const value = Math.max(0, seconds);
  if (Math.round(value * 10) < 100) return `${tenths(value)} 秒`;
  return clock(value, value >= 3599.5);
}

/**
 * C-971: the played time against the total on the total's scale:
 * `0.3 / 0.6 秒`, `0:05 / 0:12`, `0:00:05 / 1:02:05`. Played time counts
 * whole tenths or seconds (it reads the total only at the end). `spoken`
 * writes the unit on both sides for a screen reader (`0.3 秒 / 0.6 秒`).
 * Without a total, the played time alone.
 */
export function formatAudioProgress(
  current: number,
  total: number | undefined,
  spoken = false,
): string {
  if (total === undefined) return formatAudioDuration(current);
  const whole = formatAudioDuration(total);
  const end = Math.max(0, total);
  const played = Math.min(Math.max(0, current), end);
  const atEnd = played >= end;
  if (whole.endsWith(" 秒")) {
    const shown = atEnd ? tenths(end) : tenths(played, Math.floor);
    return `${shown}${spoken ? " 秒" : ""} / ${whole}`;
  }
  const hours = whole.split(":").length > 2;
  return `${atEnd ? clock(end, hours) : clock(played, hours, Math.floor)} / ${whole}`;
}

// The small epsilon keeps 0.3 (stored as 0.29999…) at 0.3 when floored.
const tenths = (value: number, round = Math.round) =>
  (round(value * 10 + 1e-6) / 10).toFixed(1);

function clock(value: number, hours: boolean, round = Math.round): string {
  const total = round(value + 1e-6);
  const h = Math.floor(total / 3600),
    m = Math.floor((total % 3600) / 60),
    s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
