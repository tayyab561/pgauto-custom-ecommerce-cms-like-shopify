import sanitizeHtml from 'sanitize-html';

/**
 * Product descriptions from the admin's rich-text editor.
 *
 * The HTML is sanitized here, on write, with an allowlist: text formatting,
 * headings, lists, links and simple tables. No script, style, iframe, image,
 * form or event-handler attribute survives, and links may only be http(s) or
 * mailto. The storefront renders the stored HTML as-is, behind its nonce CSP
 * (a second line of defence). Why a dependency: parsing HTML safely is not
 * something the standard library does, and regex sanitizers are a classic
 * source of XSS (CLAUDE.md: dependencies are justified against stdlib).
 *
 * Images are left out on purpose: an external image in a description is a
 * tracking pixel and a mixed-content risk; product images belong in media.
 */
const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p',
    'br',
    'strong',
    'b',
    'em',
    'i',
    'u',
    's',
    'h2',
    'h3',
    'h4',
    'ul',
    'ol',
    'li',
    'blockquote',
    'a',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
  ],
  // `rel` is set by the transform below.
  allowedAttributes: { a: ['href', 'title', 'rel'] },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesAppliedToAttributes: ['href'],
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  // Headings from pasted content are kept but demoted: the page owns its h1.
  transformTags: {
    h1: 'h2',
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer' }),
  },
};

export const MAX_DESCRIPTION_HTML = 100_000;

export function sanitizeDescriptionHtml(html: string): string {
  return sanitizeHtml(html, OPTIONS).trim();
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  nbsp: ' ',
};

/**
 * The plain-text twin of a description (search index, meta description,
 * JSON-LD, GMC feed): block ends become blank lines, everything else is text.
 */
export function descriptionHtmlToText(html: string): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|blockquote|tr|table|ul|ol)>/gi, '\n\n')
    .replace(/<\/t[hd]>/gi, ' ');
  const text = sanitizeHtml(withBreaks, { allowedTags: [], allowedAttributes: {} });
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
      const lower = name.toLowerCase();
      if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
      if (lower.startsWith('#') && lower !== '#39')
        return String.fromCodePoint(parseInt(lower.slice(1), 10));
      return ENTITIES[lower] ?? match;
    })
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
