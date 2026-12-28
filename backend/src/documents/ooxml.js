import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import { identifyImage } from "../attachments.js";
import { encrypted, tooLarge, unreadable } from "./limits.js";
import { alt, image, plain } from "./markdown.js";

// Reads a Word, Excel, or PowerPoint package within the conversion limits. Every entry is
// inflated once while counting its real size, because archive headers can understate it.
export async function openPackage(bytes, limits) {
  // Password-protected Office files are an encrypted package inside a compound file.
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0xd0cf11e0) throw encrypted();
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw unreadable();
  }
  const files = Object.values(zip.files).filter((file) => !file.dir);
  if (files.length > limits.maxEntries) throw tooLarge(`more than ${limits.maxEntries} parts`);
  const entries = new Map();
  let expanded = 0;
  for (const file of files) {
    if (file._data?.uncompressedSize > limits.maxExpandedBytes - expanded) throw tooLarge("it expands too far");
    const chunks = [];
    await new Promise((resolve, reject) => {
      const stream = file.nodeStream("nodebuffer");
      stream.on("data", (chunk) => {
        expanded += chunk.length;
        if (expanded > limits.maxExpandedBytes) {
          stream.destroy();
          reject(tooLarge("it expands too far"));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", resolve);
      stream.on("error", () => reject(unreadable()));
    });
    entries.set(file.name.replace(/\\/g, "/").replace(/^\/+/, ""), Buffer.concat(chunks));
  }
  return new Package(entries, limits);
}

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  htmlEntities: true,
});

class Package {
  constructor(entries, limits) {
    this.entries = entries;
    this.limits = limits;
    this.relsCache = new Map();
  }
  bytes(path) {
    return path ? this.entries.get(path) ?? null : null;
  }
  // Parsed XML, or null when the part is missing. Declarations that define entities are
  // refused outright, so entity expansion and external entities never happen.
  xml(path) {
    const data = this.bytes(path);
    if (!data) return null;
    if (data.length > this.limits.maxXmlBytes) throw tooLarge("a part is too large");
    const text = data[0] === 0xff && data[1] === 0xfe ? data.toString("utf16le") : data.toString("utf8");
    if (/<!(DOCTYPE|ENTITY)/i.test(text)) throw unreadable();
    try {
      return parser.parse(text);
    } catch {
      throw unreadable();
    }
  }
  // The part whose declared content type matches, such as the main document.
  main(pattern, fallback) {
    for (const override of findAll(this.xml("[Content_Types].xml") ?? [], "Override")) {
      const name = attr(override, "PartName"), type = attr(override, "ContentType");
      if (name && type && pattern.test(type)) return resolve("", name);
    }
    return this.entries.has(fallback) ? fallback : null;
  }
  // Relationships of a part: id -> { type, target, external }. Internal targets are package
  // paths; a target outside the package is dropped.
  rels(part) {
    if (this.relsCache.has(part)) return this.relsCache.get(part);
    const slash = part.lastIndexOf("/"), dir = part.slice(0, Math.max(slash, 0));
    const map = new Map();
    for (const rel of findAll(this.xml(`${dir ? dir + "/" : ""}_rels/${part.slice(slash + 1)}.rels`) ?? [], "Relationship")) {
      const id = attr(rel, "Id"), target = attr(rel, "Target") ?? "", type = String(attr(rel, "Type") ?? "").split("/").pop();
      if (!id) continue;
      if (attr(rel, "TargetMode") === "External") map.set(id, { type, target, external: true });
      else {
        const path = resolve(dir, target);
        if (path) map.set(id, { type, target: path, external: false });
      }
    }
    this.relsCache.set(part, map);
    return map;
  }
  hasMacros() {
    return [...this.entries.keys()].some((name) => /(^|\/)vbaProject\.bin$/i.test(name));
  }
}

export function resolve(dir, target) {
  let raw = target.startsWith("/") ? target.slice(1) : (dir ? dir + "/" : "") + target;
  try {
    raw = decodeURIComponent(raw);
  } catch { /* Keep a target that is not percent-encoded as written. */ }
  const parts = [];
  for (const segment of raw.split("/")) {
    if (segment === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (segment && segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

// Collects the images a document links, giving each media part one stable name.
export class ImageSet {
  constructor(limits, notes) {
    this.limits = limits;
    this.notes = notes;
    this.list = [];
    this.byPart = new Map();
    this.bytes = 0;
    this.skipped = { limit: 0, format: 0, external: 0 };
  }
  // Returns Markdown for one use of an image, or "" when the part is missing. `label` is
  // plain text such as "Slide 2, image 1: Error dialog"; a reused part keeps its first name.
  add(pkg, rel, label, name, context) {
    if (!rel) return "";
    if (rel.external) {
      this.skipped.external++;
      return note(label, "linked to a file outside the document, not retrieved");
    }
    const bytes = pkg.bytes(rel.target);
    return bytes ? this.addBytes(bytes, label, name, context, rel.target) : "";
  }
  // `key` identifies the source, so a reused picture keeps its first name.
  addBytes(bytes, label, name, context, key) {
    const known = this.byPart.get(key);
    if (known) return image(label, known.name);
    const kind = identifyImage(bytes);
    if (!kind) {
      this.skipped.format++;
      return note(label, `${formatName(bytes, String(key))} image, not extracted`);
    }
    if (this.list.length >= this.limits.maxImages || this.bytes + bytes.length > this.limits.maxImageBytes) {
      this.skipped.limit++;
      return note(label, "not extracted, image limit reached");
    }
    // Names are unique within a document even if a converter numbers two images alike.
    let unique = `${name}.${kind.extensions[0]}`;
    for (let n = 2; this.list.some((item) => item.name === unique); n++) unique = `${name}-${n}.${kind.extensions[0]}`;
    const entry = { name: unique, mediaType: kind.type, bytes, alt: plain(label).replace(/\s+/g, " ").trim().slice(0, 300), ...context };
    this.bytes += bytes.length;
    this.list.push(entry);
    this.byPart.set(key, entry);
    return image(label, entry.name);
  }
  finish() {
    const { limit, format, external } = this.skipped;
    if (limit) this.notes.push(`${limit} ${limit === 1 ? "image was" : "images were"} not extracted because the document reached the image limit.`);
    if (format) this.notes.push(`${format} ${format === 1 ? "image is" : "images are"} in a format that is not extracted, such as EMF, WMF, or SVG.`);
    if (external) this.notes.push(`${external} linked ${external === 1 ? "image points" : "images point"} outside the document and ${external === 1 ? "was" : "were"} not retrieved.`);
    return this.list;
  }
}

// Stands in for an image that is not extracted. Not bracketed, so it can never become a link.
const note = (label, text) => `*(${alt(label)}: ${text})*`;

function formatName(bytes, path) {
  if (bytes.length > 44 && bytes.readUInt32LE(0) === 1 && bytes.toString("ascii", 40, 44) === " EMF") return "EMF vector";
  if (bytes.length > 4 && bytes.readUInt32LE(0) === 0x9ac6cdd7) return "WMF vector";
  const extension = path.split(".").pop().toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(extension) ? extension.toUpperCase() : "unsupported";
}

// Nodes from fast-xml-parser's ordered output: { "w:p": [children], ":@": { attributes } }.
export function nameOf(node) {
  for (const key in node) if (key !== ":@") return key;
  return undefined;
}
export const attr = (node, name) => node?.[":@"]?.[name];
function rawChildren(node) {
  const value = Array.isArray(node) ? node : node[nameOf(node)];
  return Array.isArray(value) ? value : [];
}
// Children with Markup Compatibility resolved: alternate content contributes its first choice.
export function kids(node) {
  const out = [];
  for (const child of rawChildren(node)) {
    if (nameOf(child) !== "mc:AlternateContent") out.push(child);
    else {
      const options = rawChildren(child);
      const choice = options.find((item) => nameOf(item) === "mc:Choice") ?? options.find((item) => nameOf(item) === "mc:Fallback");
      if (choice) out.push(...kids(choice));
    }
  }
  return out;
}
export function find(node, name) {
  for (const child of kids(node)) {
    if (nameOf(child) === name) return child;
    const found = find(child, name);
    if (found) return found;
  }
  return null;
}
export function findAll(node, name, out = []) {
  for (const child of kids(node)) {
    if (nameOf(child) === name) out.push(child);
    else findAll(child, name, out);
  }
  return out;
}
export const child = (node, name) => (node ? kids(node).find((item) => nameOf(item) === name) ?? null : null);
// An attribute that should be a small whole number, such as a list level, or null.
export function whole(value, max) {
  if (!/^\s*\d{1,9}\s*$/.test(String(value ?? ""))) return null;
  return Math.min(Number(value), max);
}
// Text of a leaf element such as w:t or a:t.
export const leafText = (node) => rawChildren(node).map((item) => item["#text"] ?? "").join("");
