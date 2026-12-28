// Content reports ask for text changes on one page, sent from the widget's edit mode. Like the
// page trail, each one is rebuilt from known fields only; everything else is discarded.

const MiB = 1024 * 1024;
const TARGETS = new Set(["text", "title", "meta-description"]);
const STATUSES = new Set(["applied", "not-found", "formatting-simplified", "page-changed"]);
// Source hints are attributes such as data-astro-source-file and data-astro-source-loc.
const SOURCE_KEY = /^data-[a-z0-9-]*source[a-z0-9-]*$/i;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const DESCRIPTION_LIMIT = 20000;

export const CONTENT_RECEIPT = "We received your content change request. Use the link below to follow its progress.";

const invalid = (message = "The content changes are incomplete or exceed the limits.", code = "INVALID_REPORT") =>
  Object.assign(new Error(message), { status: 400, code });
const text = (value, max) => typeof value === "string" && value.length <= max;
const filled = (value, max) => text(value, max) && value.length > 0;
const optional = (value, max) => value === undefined || value === null || text(value, max);
const time = (value) => Number.isFinite(Date.parse(value));
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// A page screenshot as a PNG data URL: at most 3 MiB and 32,767 pixels per side.
function decodeImage(value) {
  const bytes = typeof value === "string" && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value) ? Buffer.from(value.slice(22), "base64") : null;
  const width = bytes?.length >= 24 ? bytes.readUInt32BE(16) : 0, height = bytes?.length >= 24 ? bytes.readUInt32BE(20) : 0;
  if (!bytes || bytes.length > 3 * MiB || !bytes.subarray(0, 8).equals(PNG) || bytes.toString("ascii", 12, 16) !== "IHDR" ||
      !width || !height || width > 32767 || height > 32767)
    throw invalid("Each page screenshot must be a PNG of at most 3 MiB and 32,767 pixels per side.", "INVALID_IMAGE");
  return { data: value.slice(22), width, height };
}

// A box in image pixels that lies within its image.
const fits = (rect, image) =>
  isObject(rect) && ["x", "y", "w", "h"].every((key) => Number.isFinite(rect[key])) &&
  rect.x >= 0 && rect.y >= 0 && rect.w > 0 && rect.h > 0 && rect.x + rect.w <= image.width && rect.y + rect.h <= image.height;
const rect = ({ x, y, w, h }) => ({ x, y, w, h });

function parseElement(element) {
  const source = element?.source ?? {};
  if (!isObject(element) || !filled(element.selector, 2000) || !filled(element.tag, 100) || !optional(element.landmark, 100) || !optional(element.heading, 300) ||
      !isObject(source) || Object.keys(source).length > 10 ||
      !Object.entries(source).every(([key, value]) => key.length <= 100 && SOURCE_KEY.test(key) && text(value, 1000)))
    throw invalid();
  return {
    selector: element.selector,
    tag: element.tag,
    ...(element.landmark ? { landmark: element.landmark } : {}),
    ...(element.heading ? { heading: element.heading } : {}),
    ...(Object.keys(source).length ? { source: { ...source } } : {}),
  };
}

// Rebuilds a content report's fields. `now` is the time used when no capture time is given.
// Returns the stored fields, the generated description, and the images for images/{id}.json.
export function parseContentReport(body, now) {
  if (body.kind !== "content") throw invalid("Unsupported report kind.");
  const note = body.description ?? "", alsoShows = body.alsoShows ?? [], captures = body.captures ?? [];
  if (!text(note, 10000)) throw invalid("Keep the note to 10,000 characters.");
  if (!filled(body.changeSetId, 100) || !optional(body.pageTitle, 300) || (body.capturedAt != null && !time(body.capturedAt)) ||
      !Array.isArray(alsoShows) || alsoShows.length > 50 || !alsoShows.every((id) => filled(id, 100)) ||
      !Array.isArray(captures) || captures.length > 4 ||
      !Array.isArray(body.edits) || !body.edits.length || body.edits.length > 500 || Buffer.byteLength(JSON.stringify(body.edits)) > 2 * MiB)
    throw invalid();
  const images = new Map();
  for (const [index, capture] of captures.entries()) {
    if (!isObject(capture) || !filled(capture.id, 100) || images.has(capture.id) || !time(capture.capturedAt)) throw invalid();
    images.set(capture.id, { id: capture.id, capturedAt: capture.capturedAt, index, after: decodeImage(capture.after), before: decodeImage(capture.before) });
  }
  const ids = new Set(), numbers = new Set(), referenced = new Set();
  const edits = body.edits.map((edit) => {
    if (!isObject(edit) || !filled(edit.id, 100) || ids.has(edit.id) || !Number.isSafeInteger(edit.number) || edit.number < 1 || numbers.has(edit.number) ||
        !TARGETS.has(edit.target) || !STATUSES.has(edit.status) || !text(edit.before, 10000) || !text(edit.after, 10000) ||
        (edit.editedAt != null && !time(edit.editedAt)) ||
        (edit.supersedes != null && (!isObject(edit.supersedes) || !filled(edit.supersedes.reportId, 100) || !filled(edit.supersedes.editId, 100))))
      throw invalid();
    if (edit.after === edit.before) throw invalid("An edit's new text matches its original text.");
    ids.add(edit.id);
    numbers.add(edit.number);
    const rebuilt = { id: edit.id, number: edit.number, target: edit.target, before: edit.before, after: edit.after };
    if (edit.target !== "text") {
      // Title and meta description edits name no element and have no box.
      if (edit.element != null || edit.box != null || edit.beforeHtml != null || edit.afterHtml != null) throw invalid();
    } else {
      // Markup is recorded when the element has child elements, always as a before and after pair.
      if ((edit.beforeHtml == null) !== (edit.afterHtml == null) || (edit.beforeHtml != null && (!text(edit.beforeHtml, 40000) || !text(edit.afterHtml, 40000))))
        throw invalid();
      if (edit.beforeHtml != null) Object.assign(rebuilt, { beforeHtml: edit.beforeHtml, afterHtml: edit.afterHtml });
      rebuilt.element = parseElement(edit.element);
      if (edit.box != null) {
        const image = isObject(edit.box) ? images.get(edit.box.capture) : undefined;
        if (!image || !fits(edit.box.after, image.after) || !fits(edit.box.before, image.before))
          throw invalid("An edit's box names a missing screenshot or falls outside it.");
        referenced.add(image.id);
        rebuilt.box = { capture: image.id, after: rect(edit.box.after), before: rect(edit.box.before) };
      }
    }
    rebuilt.status = edit.status;
    if (edit.supersedes != null) rebuilt.supersedes = { reportId: edit.supersedes.reportId, editId: edit.supersedes.editId };
    if (edit.editedAt != null) rebuilt.editedAt = edit.editedAt;
    return rebuilt;
  });
  if ([...images.keys()].some((id) => !referenced.has(id))) throw invalid("Every page screenshot must hold at least one edit's box.");
  // Newest first, so the first capture is the one the report's screenshot and original show.
  const ordered = [...images.values()].sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt) || b.index - a.index);
  const trimmed = note.trim();
  return {
    description: describeChanges(trimmed, edits),
    capturedAt: body.capturedAt ?? ordered[0]?.capturedAt ?? new Date(now).toISOString(),
    fields: {
      kind: "content",
      note: trimmed,
      changeSetId: body.changeSetId,
      pageTitle: body.pageTitle ?? "",
      alsoShows: [...alsoShows],
      edits,
      captures: ordered.map((capture) => ({
        id: capture.id,
        capturedAt: capture.capturedAt,
        after: { width: capture.after.width, height: capture.after.height },
        before: { width: capture.before.width, height: capture.before.height },
      })),
    },
    images: ordered.length
      ? {
          screenshot: ordered[0].after.data,
          original: ordered[0].before.data,
          captures: Object.fromEntries(ordered.map((capture) => [capture.id, { after: capture.after.data, before: capture.before.data }])),
        }
      : { screenshot: false, original: false, captures: {} },
  };
}

const place = (edit) =>
  edit.target === "title" ? "Page title"
    : edit.target === "meta-description" ? "Meta description"
      : edit.element.tag + (edit.element.landmark ? ` in ${edit.element.landmark}` : "") + (edit.element.heading ? `, under "${edit.element.heading}"` : "");
const more = (count) => `${count} more ${count === 1 ? "change is" : "changes are"} in the report.`;

// The stored description: the page's note, then each change by number. Odin tickets, emails,
// search, and generated metadata read it. The list stops before 20,000 characters and counts
// the changes left out.
export function describeChanges(note, edits) {
  const items = [...edits].sort((a, b) => a.number - b.number)
    .map((edit) => `${edit.number}. ${place(edit)}\nOriginal: ${edit.before || "(empty)"}\nNew: ${edit.after || "(empty)"}`);
  let description = (note ? note + "\n\n" : "") + "Requested changes:";
  for (const [index, item] of items.entries()) {
    const left = items.length - index - 1, next = description + "\n\n" + item;
    if (next.length + (left ? more(left).length + 2 : 0) >= DESCRIPTION_LIMIT) return description + "\n\n" + more(items.length - index);
    description = next;
  }
  return description;
}

// The title of a content report that has no generated title yet.
export const contentTitle = (data) =>
  data?.kind === "content" ? `Content changes: ${data.pageTitle || data.environment?.pageUrl || ""}`.trim() : null;

// FaultLine's developer agent reads one `screenshot` and a `screenshots` array, at most eight images
// in all. A content report sends its latest capture's after image as `screenshot`, then that
// capture's before image, then the other captures' after and before images, newest first.
// `screenshotOrder` names the capture and side of each image in that order.
export function evidenceImages(data, images) {
  if (data.kind !== "content") return images;
  const order = data.captures.flatMap((capture) => [{ capture: capture.id, side: "after" }, { capture: capture.id, side: "before" }]);
  const [screenshot, ...screenshots] = order.map(({ capture, side }) => images.captures[capture][side]);
  return { screenshot, screenshots, screenshotOrder: order };
}
