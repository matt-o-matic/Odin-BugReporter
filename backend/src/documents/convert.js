import { Worker } from "node:worker_threads";
import { LIMITS, unreadable } from "./limits.js";

const problem = (code, message) => Object.assign(new Error(message), { code });
// Worker threads that have not exited yet. A conversion settles only when its worker is gone.
let live = 0;
export const liveWorkers = () => live;

// Converts one document in a worker thread with a heap limit and a deadline, so a hostile
// file can only fail its own conversion. Resolves to
// { format, body, images: [{ name, mediaType, bytes, alt, page|slide|sheet }], notes, counts }.
export function convertDocument(kind, bytes, overrides = {}, signal) {
  const limits = { ...LIMITS, ...overrides };
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(problem("STOPPED", "Conversion stopped."));
    let settled = false;
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      workerData: { kind, bytes, limits },
      resourceLimits: { maxOldGenerationSizeMb: limits.heapMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      // Library warnings about a hostile file stay out of the service log.
      stdout: true,
      stderr: true,
    });
    live++;
    // Registered first, so the count drops before terminate() resolves.
    worker.once("exit", () => live--);
    worker.stdout.resume();
    worker.stderr.resume();
    const memory = () => problem("TOO_LARGE", "The file needs more memory to convert than is allowed.");
    // Conversions run one at a time, and each settles only after its worker has exited, so
    // growth over this baseline is this worker's. Memory released after the start lowers the
    // baseline, so it cannot hide the growth that follows.
    let baseline = process.memoryUsage.rss();
    const watchdog = setInterval(() => {
      const rss = process.memoryUsage.rss();
      baseline = Math.min(baseline, rss);
      if (rss - baseline > limits.maxMemoryMb * 1024 * 1024) finish(memory());
    }, 20);
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      signal?.removeEventListener("abort", stop);
      worker.terminate().catch(() => {}).then(() => (error ? reject(error) : resolve(result)));
    };
    const stop = () => finish(problem("STOPPED", "Conversion stopped."));
    const timer = setTimeout(() => finish(problem("TIMEOUT", "Converting the file took too long.")), limits.timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    worker.once("message", (message) => {
      if (message.error) finish(message.error.message ? problem(message.error.code, message.error.message) : unreadable());
      else finish(null, message.result);
    });
    worker.once("error", (error) => finish(error?.code === "ERR_WORKER_OUT_OF_MEMORY" ? memory() : problem("FAILED", "The conversion could not run.")));
    worker.once("exit", () => finish(problem("FAILED", "The conversion stopped unexpectedly.")));
  });
}
