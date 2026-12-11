import { Music } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils.js";

/**
 * C-967: an audio file played in place with the browser's own player
 * (never automatically), under a music mark and its duration. The recorded
 * duration shows at once; without one, the player's own once it has read
 * the file's header. `compact` (a system line) is the player alone.
 */
export function AudioPlayer({
  src,
  label,
  duration,
  compact = false,
  className,
}: {
  src: string;
  /** Accessible name of the player, e.g. `播放 hit.wav`. */
  label: string;
  /** Seconds, as the uploader measured them. */
  duration?: number | undefined;
  compact?: boolean;
  className?: string | undefined;
}) {
  const [read, setRead] = useState<number>();
  const seconds = duration ?? read;
  return (
    <div
      data-ui="audio-player"
      data-compact={compact ? "" : undefined}
      className={cn("ui-audio-player", className)}
    >
      {!compact && (
        <span className="ui-audio-player-head">
          <Music className="ui-audio-player-icon" aria-hidden="true" />
          {seconds !== undefined && (
            <span className="ui-audio-player-duration">
              {formatAudioDuration(seconds)}
            </span>
          )}
        </span>
      )}
      {/* biome-ignore lint/a11y/useMediaCaption: user uploads carry no caption track. */}
      <audio
        src={src}
        controls
        preload="metadata"
        aria-label={label}
        onLoadedMetadata={(event) => {
          const value = event.currentTarget.duration;
          if (Number.isFinite(value)) setRead(value);
        }}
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
  if (Math.round(value * 10) < 100)
    return `${(Math.round(value * 10) / 10).toFixed(1)} 秒`;
  const total = Math.round(value);
  const h = Math.floor(total / 3600),
    m = Math.floor((total % 3600) / 60),
    s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
