import { unreadable } from "./limits.js";
import { blocks, cellMarkdown, escapeText, link, table } from "./markdown.js";
import { ImageSet, attr, child, find, findAll, kids, leafText, nameOf, openPackage, whole } from "./ooxml.js";

// Footnote and endnote ids are written into the Markdown, so only plain numbers are kept.
const noteId = (value) => (/^-?\d{1,10}$/.test(String(value ?? "")) ? value : null);

const MAIN = /wordprocessingml\.document\.main\+xml$|wordprocessingml\.template\.main\+xml$/;

// Converts a Word document. Headings are shifted down one level under the file's own title.
export async function convertDocx(bytes, limits) {
  const pkg = await openPackage(bytes, limits);
  const part = pkg.main(MAIN, "word/document.xml");
  const document = part && pkg.xml(part);
  const body = document && find(document, "w:body");
  if (!body) throw unreadable();
  const rels = pkg.rels(part);
  const related = (type) => [...rels.values()].find((rel) => rel.type === type && !rel.external)?.target;
  const notes = [];
  if (pkg.hasMacros()) notes.push("The file contains macros. They were not run.");
  const context = {
    pkg, rels, notes,
    styles: readStyles(pkg.xml(related("styles"))),
    numbering: readNumbering(pkg.xml(related("numbering"))),
    counters: new Map(),
    images: new ImageSet(limits, notes),
    // Shared by the copies made for tables, notes, and comments, so numbering is document-wide.
    tally: { images: 0, charts: 0 },
  };
  const out = renderBody(body, context);
  for (const [type, element, title, prefix] of [["footnotes", "w:footnote", "Footnotes", ""], ["endnotes", "w:endnote", "Endnotes", "e"]]) {
    const path = related(type), list = [];
    const noteRels = path ? pkg.rels(path) : rels;
    for (const note of findAll(pkg.xml(path) ?? [], element)) {
      if (attr(note, "w:type") && attr(note, "w:type") !== "normal") continue;
      const text = renderBody(note, { ...context, rels: noteRels }).map((item) => (typeof item === "string" ? item : item.text)).join(" ").trim();
      const id = noteId(attr(note, "w:id"));
      if (text && id !== null) list.push(`[^${prefix}${id}]: ${text}`);
    }
    if (list.length) out.push(`## ${title}`, list.join("\n"));
  }
  const commentsPath = related("comments"), comments = [];
  for (const comment of findAll(pkg.xml(commentsPath) ?? [], "w:comment")) {
    const text = renderBody(comment, { ...context, rels: commentsPath ? pkg.rels(commentsPath) : rels }).map((item) => (typeof item === "string" ? item : item.text)).join(" ").trim();
    if (text) comments.push({ text: `- ${escapeText(attr(comment, "w:author") || "Comment")}: ${text}`, list: true });
  }
  if (comments.length) out.push("## Comments", ...comments);
  const { charts } = context.tally;
  if (charts) notes.push(`${charts} ${charts === 1 ? "chart or diagram was" : "charts or diagrams were"} not converted.`);
  return { format: "docx", body: blocks(out), images: context.images.finish(), notes, counts: {} };
}

function renderBody(container, context) {
  const out = [];
  for (const node of kids(container)) {
    const name = nameOf(node);
    if (name === "w:p") out.push(...paragraph(node, context));
    else if (name === "w:tbl") out.push(renderTable(node, context));
    else if (name === "w:sdt") out.push(...renderBody(child(node, "w:sdtContent") ?? [], context));
    else if (name === "w:customXml" || name === "w:ins" || name === "w:moveTo") out.push(...renderBody(node, context));
  }
  return out;
}

// An on/off property such as <w:pageBreakBefore/>, which is on unless its value says otherwise.
const on = (node) => !!node && !["0", "false", "off"].includes(attr(node, "w:val"));

// Page breaks the author inserted become thematic breaks.
function paragraph(node, context) {
  const properties = child(node, "w:pPr");
  const styleId = attr(child(properties, "w:pStyle"), "w:val");
  const style = context.styles.get(styleId) ?? {};
  const parts = { text: "", images: [], pageBreak: false };
  inline(kids(node), context, parts);
  const out = [];
  if (on(child(properties, "w:pageBreakBefore"))) out.push("---");
  const text = parts.text.replace(/[ \t]+\n/g, "\n").trim();
  const outline = whole(attr(child(properties, "w:outlineLvl"), "w:val"), 8) ?? style.outline;
  const heading = style.heading ?? (outline !== null && outline !== undefined ? outline + 1 : null);
  const numbering = child(properties, "w:numPr");
  const numId = attr(child(numbering, "w:numId"), "w:val") ?? style.numId;
  const level = whole(attr(child(numbering, "w:ilvl"), "w:val"), 8) ?? style.ilvl ?? 0;
  if (text) {
    if (heading) out.push(`${"#".repeat(Math.min(heading + 1, 6))} ${text.replace(/\n+/g, " ")}`);
    else if (numId && numId !== "0") out.push({ text: `${"   ".repeat(Math.min(level, 8))}${marker(context, numId, level)} ${text.replace(/\n/g, "\n" + "   ".repeat(Math.min(level, 8) + 1))}`, list: true });
    else out.push(text);
  }
  out.push(...parts.images);
  if (parts.pageBreak) out.push("---");
  return out;
}

// Ordered lists count per list and level; a higher level restarts the deeper ones.
function marker(context, numId, level) {
  const format = context.numbering.get(`${numId}:${level}`) ?? "bullet";
  if (format === "bullet" || format === "none") return "-";
  const counts = context.counters.get(numId) ?? [];
  counts[level] = (counts[level] ?? 0) + 1;
  counts.length = level + 1;
  context.counters.set(numId, counts);
  return `${counts[level]}.`;
}

// Appends a paragraph's text (escaped Markdown) and its images to `parts`.
function inline(nodes, context, parts) {
  for (const node of nodes) {
    const name = nameOf(node);
    if (name === "w:r") run(node, context, parts);
    else if (name === "w:hyperlink") {
      const inner = { text: "", images: parts.images };
      inline(kids(node), context, inner);
      const rel = context.rels.get(attr(node, "r:id"));
      parts.text += rel?.external ? link(inner.text, rel.target) : inner.text;
    } else if (["w:ins", "w:moveTo", "w:smartTag", "w:customXml", "w:fldSimple", "w:dir", "w:bdo"].includes(name)) inline(kids(node), context, parts);
    else if (name === "w:sdt") inline(kids(child(node, "w:sdtContent") ?? []), context, parts);
    else if (name === "m:oMath" || name === "m:oMathPara") parts.text += escapeText(findAll(node, "m:t").map(leafText).join(""));
  }
}

function run(node, context, parts) {
  for (const item of kids(node)) {
    const name = nameOf(item);
    if (name === "w:t") parts.text += escapeText(leafText(item));
    else if (name === "w:tab" || name === "w:ptab") parts.text += " ";
    else if (name === "w:br" || name === "w:cr") {
      if (attr(item, "w:type") === "page") parts.pageBreak = true;
      else parts.text += "\n";
    } else if (name === "w:noBreakHyphen") parts.text += "-";
    else if (name === "w:footnoteReference" || name === "w:endnoteReference") {
      const id = noteId(attr(item, "w:id"));
      if (id !== null) parts.text += `[^${name === "w:endnoteReference" ? "e" : ""}${id}]`;
    }
    else if (name === "w:drawing" || name === "w:pict" || name === "w:object") drawing(item, context, parts);
  }
}

// Pictures, text boxes, and charts inside a run.
function drawing(node, context, parts) {
  const properties = find(node, "wp:docPr");
  const description = (attr(properties, "descr") || attr(properties, "title") || "").trim();
  for (const blip of [...findAll(node, "a:blip"), ...findAll(node, "v:imagedata")]) {
    const id = attr(blip, "r:embed") || attr(blip, "r:link") || attr(blip, "r:id");
    const number = ++context.tally.images;
    const label = `Image ${number}${description || attr(blip, "o:title") ? `: ${description || attr(blip, "o:title")}` : ""}`;
    const markdown = context.images.add(context.pkg, context.rels.get(id), label, `image-${number}`, {});
    if (markdown) parts.images.push(markdown);
  }
  for (const box of findAll(node, "w:txbxContent")) {
    const text = renderBody(box, context).map((item) => (typeof item === "string" ? item : item.text)).join(" ").trim();
    if (text) parts.text += (parts.text ? " " : "") + text;
  }
  if (find(node, "c:chart") || find(node, "dgm:relIds")) context.tally.charts++;
}

function renderTable(node, context) {
  const rows = [];
  for (const row of findAll(node, "w:tr")) {
    const cells = [];
    for (const item of kids(row).filter((entry) => nameOf(entry) === "w:tc")) {
      const parts = renderBody(item, { ...context, counters: new Map() }).map((entry) => (typeof entry === "string" ? entry : entry.text));
      cells.push(cellMarkdown(parts.filter((part) => part !== "---").join(" ")));
      const span = Number(attr(find(item, "w:gridSpan"), "w:val") ?? 1);
      for (let extra = 1; extra < Math.min(span, 64); extra++) cells.push("");
    }
    rows.push(cells);
  }
  return table(rows);
}

// Style ids to heading levels and list numbering, following basedOn.
function readStyles(document) {
  const raw = new Map();
  for (const style of findAll(document ?? [], "w:style")) {
    if (attr(style, "w:type") && attr(style, "w:type") !== "paragraph") continue;
    const properties = child(style, "w:pPr"), numbering = child(properties, "w:numPr");
    raw.set(attr(style, "w:styleId"), {
      name: String(attr(child(style, "w:name"), "w:val") ?? "").toLowerCase(),
      basedOn: attr(child(style, "w:basedOn"), "w:val"),
      outline: whole(attr(child(properties, "w:outlineLvl"), "w:val"), 8),
      numId: attr(child(numbering, "w:numId"), "w:val"),
      ilvl: whole(attr(child(numbering, "w:ilvl"), "w:val"), 8),
    });
  }
  const styles = new Map();
  for (const [id, style] of raw) {
    const resolved = { ...style };
    for (let parent = raw.get(style.basedOn), depth = 0; parent && depth < 10; parent = raw.get(parent.basedOn), depth++)
      for (const key of ["outline", "numId", "ilvl"]) resolved[key] ??= parent[key];
    const named = resolved.name.match(/^heading (\d)$/);
    resolved.heading = resolved.name === "title" ? 1 : named ? Number(named[1]) || null : resolved.outline !== null && resolved.outline !== undefined ? resolved.outline + 1 : null;
    styles.set(id, resolved);
  }
  return styles;
}

// "numId:level" -> number format, such as "bullet" or "decimal".
function readNumbering(document) {
  const abstract = new Map(), formats = new Map();
  for (const item of findAll(document ?? [], "w:abstractNum"))
    abstract.set(attr(item, "w:abstractNumId"), new Map(findAll(item, "w:lvl").map((level) => [attr(level, "w:ilvl"), attr(child(level, "w:numFmt"), "w:val")])));
  for (const item of findAll(document ?? [], "w:num")) {
    const levels = abstract.get(attr(child(item, "w:abstractNumId"), "w:val"));
    for (const [level, format] of levels ?? []) formats.set(`${attr(item, "w:numId")}:${level}`, format);
  }
  return formats;
}
