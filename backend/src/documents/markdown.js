// Markdown helpers for converted documents. Document text is untrusted: it is escaped so it
// cannot add images, raw HTML, code spans, headings, or links whose text hides their target.
// Only the converter writes Markdown syntax. A viewer may still show a bare web address as a
// link to that same address.

// C0 controls other than tab and newline, DEL, and bidirectional overrides that can hide text.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g;

export function plain(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n").replace(HIDDEN, "");
}

const escapeInline = (value) => plain(value).replace(/[\\`[\]<>]/g, "\\$&");

// Line starts that would become headings, fences, rules, or list markers are escaped too.
export function escapeText(value) {
  return escapeInline(value)
    .replace(/^([ \t]*)([#=+~]|-(?=[\s-]|$))/gm, "$1\\$2")
    .replace(/^([ \t]*\d+)([.)])(?=\s|$)/gm, "$1\\$2");
}

// One table cell from Markdown: a single line with pipes escaped.
export const cellMarkdown = (markdown) => markdown.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").trim();
export const cell = (value) => cellMarkdown(escapeInline(value));

// Rows of already escaped cells. The first row is the header.
export function table(rows) {
  if (!rows.length) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (row) => `| ${Array.from({ length: width }, (_, index) => row[index] ?? "").join(" | ")} |`;
  return [line(rows[0]), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
}

// Alt text for a generated image link.
export const alt = (value) => plain(value).replace(/\s+/g, " ").trim().slice(0, 300).replace(/[\\[\]<>`]/g, "\\$&");

export const image = (label, name) => `![${alt(label)}](images/${name})`;

// A link to a web or mail address from the document, with already escaped text. Anything
// else stays text. The converter never fetches the target.
export function link(text, target) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return text;
  }
  if (!["http:", "https:", "mailto:"].includes(url.protocol) || url.href.length > 2000) return text;
  const label = text.trim() || escapeText(url.href);
  return `[${label}](${url.href.replace(/[()<> ]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())})`;
}

// Cuts an over-long conversion at a block boundary, keeping only the images it still links.
export function shorten(result, limit) {
  if (result.body.length <= limit) return { ...result, truncated: false };
  const cut = result.body.lastIndexOf("\n\n", limit);
  const body = result.body.slice(0, cut > 0 ? cut : limit);
  return {
    ...result, body, truncated: true,
    images: result.images.filter((item) => body.includes(`](images/${item.name})`)),
    notes: [...result.notes, `The converted text was shortened to about ${limit.toLocaleString("en-US")} characters.`],
  };
}

export const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
// "Page 5 was" or "Pages 5 to 9 were".
export const skippedRange = (noun, first, last) => (first === last ? `${noun} ${first} was` : `${noun}s ${first} to ${last} were`);

// Joins blocks with blank lines; list items that follow each other stay together.
export function blocks(items) {
  let out = "";
  let previous = null;
  for (const item of items) {
    const value = typeof item === "string" ? { text: item } : item;
    if (!value.text) continue;
    out += out ? (value.list && previous?.list ? "\n" : "\n\n") + value.text : value.text;
    previous = value;
  }
  return out;
}
