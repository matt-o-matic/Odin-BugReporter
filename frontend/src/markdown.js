import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';

// Comments are stored as Markdown. Comments typed as plain text before the editor existed read
// the same: a single line break stays a line break, and HTML in the text shows as text.
// Images are off, so a comment cannot load remote content into the inbox.
const parser = new MarkdownIt({ html: false, breaks: true, linkify: true }).disable('image');
// A link's label shows as written; markdown-it would otherwise decode %20 and the like in it.
parser.normalizeLinkText = text => text;
const linkOpen = parser.renderer.rules.link_open || ((tokens, index, options, env, self) => self.renderToken(tokens, index, options));
parser.renderer.rules.link_open = (tokens, index, options, env, self) => {
  tokens[index].attrSet('target', '_blank');
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return linkOpen(tokens, index, options, env, self);
};

const ALLOWED_TAGS = ['p', 'br', 'strong', 'em', 's', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td'];

export const markdownHtml = text => parser.render(String(text ?? ''));

export const renderMarkdown = text => DOMPurify.sanitize(markdownHtml(text), { ALLOWED_TAGS, ALLOWED_ATTR: ['href', 'target', 'rel', 'start'], ALLOW_DATA_ATTR: false });
