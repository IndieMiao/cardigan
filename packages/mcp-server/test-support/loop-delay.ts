import type { LoopDelay } from "../src/offsite/loop-delay.js";

/**
 * C-1012: a fixed event-loop reading for off-site status tests. The real
 * process monitor reports whatever the test runner is going through, so a
 * loaded runner used to add `loop_slow` to alerts the test never meant.
 */
export const loopDelayOf = (p99_ms: number): LoopDelay => ({
  p99_ms,
  max_ms: p99_ms,
  window_ms: 60_000,
});
export const calmLoop = (): LoopDelay => loopDelayOf(5);

/**
 * Block this process's event loop for `ms` without spinning the CPU, then let
 * the process monitor record the late timer: a test runner under load.
 */
export async function stallEventLoop(ms = 300) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  await new Promise((resolve) => setTimeout(resolve, 50));
}
