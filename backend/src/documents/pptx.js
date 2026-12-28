import { unreadable } from "./limits.js";
import { blocks, cellMarkdown, count, escapeText, skippedRange, table } from "./markdown.js";
import { ImageSet, attr, child, find, findAll, kids, leafText, nameOf, openPackage, whole } from "./ooxml.js";

const MAIN = /presentationml\.(presentation|slideshow|template)\.main\+xml$/;
const TITLES = new Set(["title", "ctrTitle"]);
// Placeholders that repeat on every slide.
const SKIPPED = new Set(["dt", "ftr", "sldNum", "hdr", "sldImg"]);

// Converts a presentation slide by slide, in presentation order, with speaker notes.
export async function convertPptx(bytes, limits) {
  const pkg = await openPackage(bytes, limits);
  const part = pkg.main(MAIN, "ppt/presentation.xml");
  const presentation = part && pkg.xml(part);
  if (!presentation) throw unreadable();
  const rels = pkg.rels(part);
  const slides = findAll(child(find(presentation, "p:presentation"), "p:sldIdLst") ?? [], "p:sldId")
    .map((item) => rels.get(attr(item, "r:id")))
    .filter((rel) => rel && !rel.external);
  const notes = [];
  if (pkg.hasMacros()) notes.push("The file contains macros. They were not run.");
  const images = new ImageSet(limits, notes);
  const out = [];
  let charts = 0;
  for (const [index, rel] of slides.entries()) {
    if (index >= limits.maxSlides) {
      notes.push(`${skippedRange("Slide", limits.maxSlides + 1, slides.length)} not converted. Conversion stops after ${count(limits.maxSlides, "slide")}.`);
      break;
    }
    const number = index + 1, slide = pkg.xml(rel.target);
    if (!slide) continue;
    const context = { pkg, rels: pkg.rels(rel.target), images, number, imageCount: 0, charts: 0 };
    const tree = find(slide, "p:spTree") ?? [];
    const title = findAll(tree, "p:sp").map((shape) => (TITLES.has(placeholder(shape)) ? paragraphs(shape).map((p) => p.text).join(" ") : "")).find(Boolean);
    const hidden = attr(find(slide, "p:sld"), "show") === "0";
    out.push(`## Slide ${number}${title ? `: ${title.replace(/\n+/g, " ")}` : ""}${hidden ? " (hidden)" : ""}`);
    out.push(...shapes(tree, context));
    const notesRel = [...context.rels.values()].find((item) => item.type === "notesSlide" && !item.external);
    const notesSlide = notesRel && pkg.xml(notesRel.target);
    if (notesSlide) {
      const text = findAll(find(notesSlide, "p:spTree") ?? [], "p:sp")
        .filter((shape) => placeholder(shape) === "body")
        .flatMap((shape) => paragraphs(shape).map((p) => p.text))
        .filter(Boolean)
        .join("\n");
      if (text) out.push(`Speaker notes:\n\n${text}`);
    }
    charts += context.charts;
  }
  if (!slides.length) out.push("This presentation has no slides.");
  if (charts) notes.push(`${charts} ${charts === 1 ? "chart was" : "charts were"} not converted.`);
  return { format: "pptx", body: blocks(out), images: images.finish(), notes, counts: { slides: slides.length, convertedSlides: Math.min(slides.length, limits.maxSlides) } };
}

const placeholder = (shape) => {
  const ph = find(child(shape, "p:nvSpPr") ?? [], "p:ph");
  return ph ? attr(ph, "type") ?? "body" : null;
};

// Paragraphs of a text body as escaped Markdown with their outline level.
function paragraphs(shape) {
  const body = child(shape, "p:txBody") ?? child(shape, "a:txBody");
  return findAll(body ?? [], "a:p").map((paragraph) => {
    let text = "";
    for (const item of kids(paragraph)) {
      const name = nameOf(item);
      if (name === "a:r" || name === "a:fld") text += escapeText(leafText(child(item, "a:t") ?? []));
      else if (name === "a:br") text += "\n";
    }
    return { text: text.trim(), level: whole(attr(child(paragraph, "a:pPr"), "lvl"), 8) ?? 0 };
  });
}

function shapes(tree, context) {
  const out = [];
  for (const node of kids(tree)) {
    const name = nameOf(node);
    if (name === "p:sp") {
      const type = placeholder(node);
      if (!TITLES.has(type) && !SKIPPED.has(type)) {
        const list = type === "body" || type === "obj";
        for (const { text, level } of paragraphs(node))
          if (text) out.push(list ? { text: `${"   ".repeat(Math.min(level, 8))}- ${text.replace(/\n/g, " ")}`, list: true } : text);
      }
      out.push(...pictures(node, context));
    } else if (name === "p:pic") out.push(...pictures(node, context));
    else if (name === "p:grpSp") out.push(...shapes(node, context));
    else if (name === "p:graphicFrame") {
      const tableNode = find(node, "a:tbl");
      if (tableNode) out.push(renderTable(tableNode));
      else if (find(node, "dgm:relIds")) out.push(...diagram(node, context));
      else if (find(node, "c:chart")) context.charts++;
      else out.push(...pictures(node, context));
    }
  }
  return out;
}

function pictures(node, context) {
  const properties = find(node, "p:cNvPr");
  const description = (attr(properties, "descr") || attr(properties, "title") || "").trim();
  const out = [];
  for (const blip of findAll(node, "a:blip")) {
    const index = ++context.imageCount;
    const label = `Slide ${context.number}, image ${index}${description ? `: ${description}` : ""}`;
    const markdown = context.images.add(context.pkg, context.rels.get(attr(blip, "r:embed") || attr(blip, "r:link")), label, `slide-${context.number}-image-${index}`, { slide: context.number });
    if (markdown) out.push(markdown);
  }
  return out;
}

// SmartArt keeps its text in a separate data part.
function diagram(node, context) {
  const rel = context.rels.get(attr(find(node, "dgm:relIds"), "r:dm"));
  const data = rel && !rel.external ? context.pkg.xml(rel.target) : null;
  const items = findAll(data ?? [], "dgm:pt").map((point) => findAll(point, "a:t").map(leafText).join("").trim()).filter(Boolean);
  return items.map((text) => ({ text: `- ${escapeText(text)}`, list: true }));
}

function renderTable(node) {
  const rows = findAll(node, "a:tr").map((row) =>
    kids(row)
      .filter((item) => nameOf(item) === "a:tc")
      .map((item) => (attr(item, "hMerge") === "1" || attr(item, "vMerge") === "1" ? "" : cellMarkdown(paragraphs(item).map((p) => p.text).filter(Boolean).join(" ")))),
  );
  return table(rows);
}
