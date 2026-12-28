import sanitizeHtml from "sanitize-html";
import { convert } from "html-to-text";

export function normalizeDescription(body) {
  if (body.descriptionHtml !== undefined) {
    if (typeof body.descriptionHtml !== "string" || body.descriptionHtml.length > 60000)
      throw new Error("Invalid formatted description.");
    const descriptionHtml = sanitizeHtml(body.descriptionHtml, {
      allowedTags: ["p", "br", "strong", "b", "em", "i", "u", "s", "ul", "ol", "li", "blockquote", "pre", "code", "h2", "h3", "a"],
      allowedAttributes: { a: ["href", "rel"] },
      allowedSchemes: ["https", "http", "mailto"],
      allowProtocolRelative: false,
      transformTags: { a: sanitizeHtml.simpleTransform("a", { rel: "noopener noreferrer" }) },
    });
    const description = convert(descriptionHtml, {
      wordwrap: false,
      selectors: [{ selector: "a", options: { ignoreHref: true } }, { selector: "h2", options: { uppercase: false } }, { selector: "h3", options: { uppercase: false } }],
    }).trim();
    if (!description || description.length > 20000) throw new Error("Invalid description length.");
    return { description, descriptionHtml };
  }
  if (typeof body.description !== "string" || !body.description.trim() || body.description.length > 20000)
    throw new Error("Invalid description length.");
  return { description: body.description };
}
