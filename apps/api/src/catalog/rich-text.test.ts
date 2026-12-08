import { describe, expect, it } from 'vitest';
import { descriptionHtmlToText, sanitizeDescriptionHtml } from './rich-text';

describe('sanitizeDescriptionHtml', () => {
  it('keeps formatting, headings, lists, links and tables', () => {
    const html =
      '<h2>Fits</h2><p><strong>Bold</strong> <em>it</em> <u>u</u></p><ul><li>One</li></ul>' +
      '<table><tbody><tr><td>A</td></tr></tbody></table><p><a href="https://example.com/x">link</a></p>';
    const out = sanitizeDescriptionHtml(html);
    expect(out).toContain('<h2>Fits</h2>');
    expect(out).toContain('<strong>Bold</strong>');
    expect(out).toContain('<ul><li>One</li></ul>');
    expect(out).toContain('<td>A</td>');
    expect(out).toContain('<a href="https://example.com/x" rel="noopener noreferrer">link</a>');
  });

  it('removes scripts, event handlers, styles, iframes, images and forms', () => {
    const out = sanitizeDescriptionHtml(
      '<p onclick="steal()" style="color:red">Hi</p><script>alert(1)</script>' +
        '<img src=x onerror=alert(1)><iframe src="https://evil.example"></iframe>' +
        '<form action="https://evil.example"><input name=a></form><style>p{}</style>',
    );
    expect(out).toBe('<p>Hi</p>');
  });

  it('drops javascript:, data: and protocol-relative links but keeps their text', () => {
    for (const href of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,x',
      '//evil.example',
    ]) {
      const out = sanitizeDescriptionHtml(`<a href="${href}">click</a>`);
      expect(out, href).not.toContain('href');
      expect(out).toContain('click');
    }
  });

  it('overrides a rel or target the author set', () => {
    const out = sanitizeDescriptionHtml(
      '<a href="https://x.example" rel="opener" target="_blank">x</a>',
    );
    expect(out).toBe('<a href="https://x.example" rel="noopener noreferrer">x</a>');
  });

  it('demotes h1 (the page owns its h1)', () => {
    expect(sanitizeDescriptionHtml('<h1>Big</h1>')).toBe('<h2>Big</h2>');
  });
});

describe('descriptionHtmlToText', () => {
  it('turns blocks into paragraphs and decodes entities', () => {
    expect(
      descriptionHtmlToText(
        '<h2>Fits &amp; finish</h2><p>Line one<br>line two</p><ul><li>A</li><li>B &lt;4&gt;</li></ul>',
      ),
    ).toBe('Fits & finish\n\nLine one\nline two\n\nA\n\nB <4>');
  });

  it('decodes numeric entities and non-breaking spaces', () => {
    expect(descriptionHtmlToText('<p>20&#8243;&nbsp;wheel &#x2014; set</p>')).toBe(
      '20″ wheel — set',
    );
  });
});
