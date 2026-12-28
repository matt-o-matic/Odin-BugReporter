import { parentPort, workerData } from "node:worker_threads";
import { CODES } from "./limits.js";
import { shorten } from "./markdown.js";

// Runs one conversion inside a resource-limited worker. Any failure inside a converter means
// the file could not be read; only the limit and password errors keep their own codes.
const converters = {
  pdf: async () => (await import("./pdf.js")).convertPdf,
  docx: async () => (await import("./docx.js")).convertDocx,
  xlsx: async () => (await import("./xlsx.js")).convertXlsx,
  pptx: async () => (await import("./pptx.js")).convertPptx,
};

const { kind, bytes, limits } = workerData;
try {
  const convert = await converters[kind]();
  // Shortened here, so an oversized result is never copied to the main thread.
  const result = shorten(await convert(Buffer.from(bytes), limits), limits.maxMarkdownChars);
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: { code: CODES.has(error?.code) ? error.code : "UNREADABLE", message: CODES.has(error?.code) ? error.message : null } });
}
