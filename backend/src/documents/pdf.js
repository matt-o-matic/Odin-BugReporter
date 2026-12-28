import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { encrypted, unreadable } from "./limits.js";
import { blocks, count, escapeText, skippedRange } from "./markdown.js";
import { ImageSet } from "./ooxml.js";
import { encodePng } from "./png.js";

// pdf.js reads character maps, standard font data, and image decoders from its own package
// files. Nothing is fetched from the network or from paths named in the document.
const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")).replace(/\\/g, "/");
const local = (folder) => `${root}/${folder}/`;

// Converts each page's text and embedded raster images. Links, forms, scripts, and attached
// files in the PDF are ignored.
export async function convertPdf(bytes, limits) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // pdf.js removes an image over maxImageSize with only a warning. It runs in this worker's
  // thread, so its warnings are counted here; the worker's console output is discarded anyway.
  let oversized = 0;
  console.warn = (message) => {
    if (String(message).includes("Image exceeded maximum allowed size")) oversized++;
  };
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: local("cmaps"),
    standardFontDataUrl: local("standard_fonts"),
    wasmUrl: local("wasm"),
    iccUrl: local("iccs"),
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    enableXfa: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    maxImageSize: limits.maxImagePixels,
    // Warnings are on so images dropped for size can be counted; see `oversized` below.
    verbosity: 1,
  });
  let document;
  try {
    document = await task.promise;
  } catch (error) {
    await task.destroy().catch(() => {});
    throw error?.name === "PasswordException" ? encrypted() : unreadable();
  }
  try {
    const notes = [], images = new ImageSet(limits, notes), out = [];
    const pages = document.numPages, converted = Math.min(pages, limits.maxPages);
    const seen = new Set();
    let small = 0;
    const megapixels = Math.round(limits.maxImagePixels / 1e6);
    for (let number = 1; number <= converted; number++) {
      const page = await document.getPage(number);
      out.push(`## Page ${number}`);
      const text = lines((await page.getTextContent()).items);
      out.push(text || "*(No text on this page.)*");
      let index = 0;
      const dropped = oversized;
      const operators = await page.getOperatorList();
      if (oversized > dropped) {
        const n = oversized - dropped;
        out.push(`*(Page ${number}: ${count(n, "image")} over ${megapixels} megapixels ${n === 1 ? "was" : "were"} not extracted.)*`);
        notes.push(`Page ${number}: ${count(n, "image")} over ${megapixels} megapixels ${n === 1 ? "was" : "were"} not extracted.`);
      }
      for (let i = 0; i < operators.fnArray.length; i++) {
        if (![pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageXObjectRepeat].includes(operators.fnArray[i])) continue;
        const reference = operators.argsArray[i][0];
        if (typeof reference === "string" && seen.has(reference)) continue;
        const data = typeof reference === "string" ? await resolved(page, reference) : reference;
        if (typeof reference === "string") seen.add(reference);
        if (!data?.data) continue;
        if (data.width < limits.minImageSide || data.height < limits.minImageSide) {
          small++;
          continue;
        }
        const png = encodePng(data);
        if (!png) continue;
        // The same picture can reach a page under a new name; it is linked once.
        const key = createHash("sha256").update(png).digest("hex");
        if (images.byPart.has(key)) continue;
        index++;
        const markdown = images.addBytes(png, `Page ${number}, image ${index}`, `page-${number}-image-${index}`, { page: number }, key);
        if (markdown) out.push(markdown);
      }
      page.cleanup();
    }
    if (pages > converted) notes.push(`${skippedRange("Page", converted + 1, pages)} not converted. Conversion stops after ${count(limits.maxPages, "page")}.`);
    if (small) notes.push(`${small} small ${small === 1 ? "image" : "images"} under ${limits.minImageSide} pixels, such as icons or rules, ${small === 1 ? "was" : "were"} skipped.`);
    return { format: "pdf", body: blocks(out), images: images.finish(), notes, counts: { pages, convertedPages: converted } };
  } finally {
    await task.destroy().catch(() => {});
  }
}

// A decoded image. pdf.js can finish decoding after the operator list arrives, so this waits,
// briefly; an image that never arrives is skipped.
function resolved(page, id) {
  const objects = id.startsWith("g_") ? page.commonObjs : page.objs;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    try {
      objects.get(id, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

// Text items to lines, with a blank line where the vertical gap suggests a new paragraph.
function lines(items) {
  const out = [];
  let line = "", lastY = null, lastHeight = 0, gap = false;
  const flush = () => {
    if (line.trim()) out.push((gap && out.length ? "\n" : "") + escapeText(line.trim()));
    line = "";
    gap = false;
  };
  for (const item of items) {
    if (typeof item.str !== "string") continue;
    const y = item.transform?.[5] ?? 0, height = Math.abs(item.height || item.transform?.[3] || 0);
    if (lastY !== null && item.str && Math.abs(y - lastY) > Math.max(height, lastHeight, 1) * 0.5) {
      const space = Math.abs(lastY - y) > Math.max(height, lastHeight) * 1.8;
      flush();
      gap = space;
    }
    line += item.str;
    if (item.str) {
      lastY = y;
      lastHeight = height || lastHeight;
    }
    if (item.hasEOL) flush();
  }
  flush();
  return out.join("\n");
}
