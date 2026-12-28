// Bounds for converting one attachment. Attachments are already under 25 MiB combined; these
// limits bound what a small file can expand into, including images and Markdown output.
export const LIMITS = {
  timeoutMs: 30_000,
  heapMb: 256,
  // Decoded PDF images are held outside the worker's heap limit, so the whole process is
  // watched as well: a conversion that grows it by more than this is stopped.
  maxMemoryMb: 768,
  // Archive entries and the bytes they actually inflate to, counted while reading.
  maxEntries: 2000,
  maxExpandedBytes: 64 * 1024 * 1024,
  maxXmlBytes: 16 * 1024 * 1024,
  maxPages: 200,
  maxSlides: 300,
  // Workbook bounds checked in the sheet XML before ExcelJS expands it.
  maxSheets: 50,
  maxRows: 50_000,
  maxColumns: 512,
  maxCells: 200_000,
  maxMergedCells: 200_000,
  // Rows shown per sheet. Further rows are counted, not shown.
  maxSheetRows: 2000,
  maxImages: 100,
  maxImageBytes: 32 * 1024 * 1024,
  // Larger PDF images are skipped before they are decoded.
  maxImagePixels: 4096 * 4096,
  // Smaller PDF images are usually bullets, rules, or spacers.
  minImageSide: 16,
  maxMarkdownChars: 1_000_000,
};

const problem = (code, message) => Object.assign(new Error(message), { code });
export const tooLarge = (detail) =>
  problem("TOO_LARGE", `The file is larger than conversion allows${detail ? `: ${detail}` : ""}.`);
export const unreadable = () => problem("UNREADABLE", "The file could not be read. It may be damaged or not what its name says.");
export const encrypted = () => problem("ENCRYPTED", "The file is password-protected, so its contents could not be read.");
export const CODES = new Set(["TOO_LARGE", "UNREADABLE", "ENCRYPTED"]);
