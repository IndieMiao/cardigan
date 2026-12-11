// @vitest-environment jsdom
/**
 * C-971: the audio player is one row of its own controls — play/pause, a
 * progress slider and “current / total” — over an `<audio>` element without
 * browser controls; starting one pauses any other audio on the page.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { attachment } from "../testing/fixtures.js";
import { AudioPreview } from "./AudioPreview.js";
import {
  AudioPlayer,
  formatAudioDuration,
  formatAudioProgress,
} from "./ui/audio-player.js";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

// jsdom does not play media: playing flips `paused` and fires the events a
// browser fires.
const setPaused = (el: HTMLMediaElement, paused: boolean) =>
  Object.defineProperty(el, "paused", { value: paused, configurable: true });
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    setPaused(this, false);
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this.paused) return;
    setPaused(this, true);
    this.dispatchEvent(new Event("pause"));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const audioOf = (name: string) =>
  screen
    .getByRole("button", { name: new RegExp(` ${name}$`) })
    .closest("[data-ui=audio-player]")
    ?.querySelector("audio") as HTMLAudioElement;

test("C-971: one row of own controls; no browser controls, no music line, no autoplay", () => {
  render(<AudioPlayer src="/a/hit.wav" name="hit.wav" duration={0.6} />);
  const row = document.querySelector("[data-ui=audio-player]") as HTMLElement;
  const play = screen.getByRole("button", { name: "播放 hit.wav" });
  const slider = screen.getByRole("slider", { name: "进度 hit.wav" });
  expect(slider.getAttribute("aria-valuetext")).toBe("0.0 秒 / 0.6 秒");
  expect(slider.getAttribute("aria-valuemax")).toBe("0.6");
  const time = row.querySelector(".ui-audio-player-time") as HTMLElement;
  expect(time.textContent).toBe("0.0 / 0.6 秒");
  // Button, slider, time, then the element: one row, in that order.
  expect([...row.children].map((c) => c.tagName)).toEqual([
    "BUTTON",
    "SPAN",
    "SPAN",
    "AUDIO",
  ]);
  expect(row.firstElementChild).toBe(play);
  const audio = row.querySelector("audio") as HTMLAudioElement;
  expect(audio.controls).toBe(false);
  expect(audio.autoplay).toBe(false);
  expect(audio.getAttribute("preload")).toBe("metadata");
  expect(row.querySelector("svg.lucide-music")).toBeNull();
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
});

test("C-971: play and pause, and back to “播放” when the sound ends", () => {
  render(<AudioPlayer src="/a/hit.wav" name="hit.wav" duration={0.6} />);
  fireEvent.click(screen.getByRole("button", { name: "播放 hit.wav" }));
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  const pause = screen.getByRole("button", { name: "暂停 hit.wav" });
  fireEvent.click(pause);
  expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "播放 hit.wav" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "播放 hit.wav" }));
  const audio = audioOf("hit.wav");
  Object.defineProperty(audio, "currentTime", {
    value: 0.6,
    configurable: true,
    writable: true,
  });
  setPaused(audio, true);
  fireEvent.ended(audio);
  expect(screen.getByRole("button", { name: "播放 hit.wav" })).toBeTruthy();
  expect(
    screen
      .getByRole("slider", { name: "进度 hit.wav" })
      .getAttribute("aria-valuenow"),
  ).toBe("0.6");
  expect(document.querySelector(".ui-audio-player-time")?.textContent).toBe(
    "0.6 / 0.6 秒",
  );
});

test("C-971: the arrow keys move the playhead a tenth (short sounds) or a second", () => {
  render(
    <>
      <AudioPlayer src="/a/hit.wav" name="hit.wav" duration={0.6} />
      <AudioPlayer src="/a/loop.ogg" name="loop.ogg" duration={12} />
    </>,
  );
  const short = screen.getByRole("slider", { name: "进度 hit.wav" });
  act(() => short.focus());
  fireEvent.keyDown(short, { key: "ArrowRight" });
  fireEvent.keyDown(short, { key: "ArrowRight" });
  expect(audioOf("hit.wav").currentTime).toBeCloseTo(0.2);
  expect(short.getAttribute("aria-valuetext")).toBe("0.2 秒 / 0.6 秒");
  fireEvent.keyDown(short, { key: "ArrowLeft" });
  expect(audioOf("hit.wav").currentTime).toBeCloseTo(0.1);

  const long = screen.getByRole("slider", { name: "进度 loop.ogg" });
  act(() => long.focus());
  fireEvent.keyDown(long, { key: "ArrowRight" });
  expect(audioOf("loop.ogg").currentTime).toBe(1);
  expect(long.getAttribute("aria-valuetext")).toBe("0:01 / 0:12");
  fireEvent.keyDown(long, { key: "End" });
  expect(audioOf("loop.ogg").currentTime).toBe(12);
});

test("C-971: starting one sound pauses the other one playing on the page", () => {
  render(
    <>
      <AudioPlayer src="/a/hit.wav" name="hit.wav" duration={0.6} />
      <AudioPlayer src="/a/loop.ogg" name="loop.ogg" duration={12} />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "播放 loop.ogg" }));
  expect(audioOf("loop.ogg").paused).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "播放 hit.wav" }));
  expect(audioOf("hit.wav").paused).toBe(false);
  expect(audioOf("loop.ogg").paused).toBe(true);
  expect(screen.getByRole("button", { name: "播放 loop.ogg" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "暂停 hit.wav" })).toBeTruthy();
});

test("C-971: without a duration yet the slider waits; the file's own replaces the recorded one", () => {
  render(<AudioPlayer src="/a/x.mp3" name="x.mp3" />);
  const slider = screen.getByRole("slider", { name: "进度 x.mp3" });
  expect(slider.hasAttribute("data-disabled")).toBe(true);
  const audio = document.querySelector("audio") as HTMLAudioElement;
  Object.defineProperty(audio, "duration", { value: 0.24 });
  fireEvent.loadedMetadata(audio);
  expect(slider.hasAttribute("data-disabled")).toBe(false);
  expect(slider.getAttribute("aria-valuemax")).toBe("0.24");
  expect(document.querySelector(".ui-audio-player-time")?.textContent).toBe(
    "0.0 / 0.2 秒",
  );
});

test("C-971: a timeline system line uses the same controls at a fixed width", () => {
  render(
    <AudioPreview
      compact
      attachment={attachment({
        id: "attachment-21",
        original_filename: "命中.wav",
        mime: "audio/wav",
        inline: false,
        thumbnail_path: null,
        download_path: "/api/projects/p-1/attachments/attachment-21",
        audio: { duration_seconds: 3.4 },
      })}
    />,
  );
  const row = document.querySelector("[data-ui=audio-player]") as HTMLElement;
  expect(row.hasAttribute("data-compact")).toBe(true);
  expect(screen.getByRole("button", { name: "播放 命中.wav" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "进度 命中.wav" })).toBeTruthy();
  expect(row.querySelector("audio")?.controls).toBe(false);
});

test("C-971: the played time is written on the total's scale", () => {
  expect(formatAudioProgress(0.27, 0.6)).toBe("0.2 / 0.6 秒");
  expect(formatAudioProgress(0.1 + 0.2, 0.6, true)).toBe("0.3 秒 / 0.6 秒");
  expect(formatAudioProgress(0.59, 0.6)).toBe("0.5 / 0.6 秒");
  // At the end it reads the total, also when that rounds up.
  expect(formatAudioProgress(0.5999, 0.5999)).toBe("0.6 / 0.6 秒");
  expect(formatAudioProgress(0.54, 12.0027)).toBe("0:00 / 0:12");
  expect(formatAudioProgress(5.9, 12)).toBe("0:05 / 0:12");
  expect(formatAudioProgress(12.0027, 12.0027)).toBe("0:12 / 0:12");
  expect(formatAudioProgress(5, 3725)).toBe("0:00:05 / 1:02:05");
  expect(formatAudioProgress(99, 12)).toBe("0:12 / 0:12");
  expect(formatAudioProgress(1.5, undefined)).toBe("1.5 秒");
  expect(formatAudioDuration(3599.4)).toBe("59:59");
  expect(formatAudioDuration(3599.6)).toBe("1:00:00");
});
