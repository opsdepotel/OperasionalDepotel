import { waitUntil } from '@vercel/functions';

/**
 * Registers an asynchronous background task with Vercel Fluid Compute / Serverless
 * `waitUntil(...)` so the runtime allows the promise to finish cleanly after the
 * HTTP response is sent, rather than freezing the container mid-flight and causing
 * socket resets (`ECONNRESET` / `UND_ERR_SOCKET`) or spurious timeouts on later requests.
 *
 * Safe no-op wrapper outside Vercel (local dev / long-lived Node servers). Never throws.
 */
export function runInBackground(task: Promise<unknown>): void {
  const safeTask = Promise.resolve(task).catch(() => {});
  try {
    waitUntil(safeTask);
  } catch {
    // Outside Vercel request lifecycle (e.g., local dev/test) — promise continues normally
  }
}
