/**
 * Runs `task` every `intervalMs`, one run at a time. A run that is still going when the next tick
 * arrives is skipped, and a failing run never stops the schedule. Errors are reported to `onError`
 * without any request data.
 */
export function startInterval(task: () => Promise<unknown>, intervalMs: number, onError: (message: string) => void) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    task()
      .catch((error: unknown) => onError(error instanceof Error ? error.message : "scheduled task failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  // Never keep the process alive just for the schedule.
  timer.unref();
  return () => clearInterval(timer);
}
