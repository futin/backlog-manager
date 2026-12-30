import { marked } from 'marked';

/**
 * Absolute-URL schemes a link may point at. A relative href (no scheme at
 * all — './x', '/x', '#x') always passes; this only gates hrefs that name a
 * scheme, or that borrow this page's own — see `isAllowedTarget`.
 */
const ALLOWED_LINK_SCHEMES = new Set(['http', 'https', 'mailto']);

/**
 * Absolute-URL schemes an image src may use — none. This is a read-only
 * local board with no legitimate reason to make an outbound fetch to a third
 * party on a viewer's behalf, so http(s) is exactly as unwelcome here as
 * javascript:/data: is dangerous elsewhere: only a same-origin-relative path
 * is ever actually requested. Being empty is also what rules out a
 * protocol-relative `//host/...` src, which names no scheme but borrows
 * http(s) from the page — see `isAllowedTarget`.
 */
const ALLOWED_IMAGE_SCHEMES = new Set<string>();

/** How a browser will read a rendered href/src. */
type Target = { kind: 'relative' } | { kind: 'protocol-relative' } | { kind: 'scheme'; scheme: string };

/**
 * Classify an href the way the *browser's* URL parser will — the only
 * reading that matters, since it is that parser, not this file, that decides
 * what actually gets fetched.
 *
 * Every classification below starts from one normalized string, and that is
 * the entire reason this function exists. It replaces two sibling guards that
 * each normalized the same href their own way — one stripped whitespace
 * before sniffing a scheme, the other mapped backslashes before testing for
 * `//` — so an href spelled with the *other* one's blind spot walked
 * through. `![l](<TAB//evil.example/p.png>)` is the proof: an angle-bracket
 * destination keeps its interior whitespace, marked hands the tab over
 * verbatim, a `startsWith('//')` test says "that starts with a tab, not a
 * slash", and the URL parser then deletes the tab and fetches from
 * evil.example. Normalizing once, here, is what stops the next spelling from
 * being a fourth round of this.
 *
 * The normalization mirrors what that parser does before it decides anything:
 * it deletes tab/LF/CR wherever they appear and trims leading/trailing C0
 * controls and spaces. This deletes a wider set — every whitespace and
 * control character, in every position — because erring wide can only
 * *block* (a form feed mid-path renders as alt text instead of an image),
 * while erring narrow is the bug above.
 *
 * Backslashes fold into slashes for the authority test only, never for the
 * scheme test, because that is exactly where a browser folds them: under a
 * "special" scheme (http/https among them) `/\host`, `\\host` and `\/host`
 * all reach the same host as `//host`, but a backslash inside a scheme name
 * only stops it from being a scheme at all.
 */
function classifyTarget(href: string): Target {
  const bare = href.replace(/[\s\p{Cc}]/gu, '');
  const scheme = bare.match(/^([a-z][a-z0-9+.-]*):/i)?.[1];
  if (scheme !== undefined) return { kind: 'scheme', scheme: scheme.toLowerCase() };
  if (/^[\\/]{2}/.test(bare)) return { kind: 'protocol-relative' };
  return { kind: 'relative' };
}

/**
 * The single policy gate, so `link` and `image` can never again disagree
 * about what an href says — they differ only in the allowlist they pass.
 */
function isAllowedTarget(href: string, allowed: ReadonlySet<string>): boolean {
  const target = classifyTarget(href);
  if (target.kind === 'scheme') return allowed.has(target.scheme);
  // A protocol-relative reference names no scheme of its own, it inherits
  // whichever one this page was served under — so it is allowed only when
  // every scheme the page could be served under is. Links allow both http and
  // https, so `//host` stays a link; the image allowlist is empty, so it never
  // becomes a real third-party fetch.
  if (target.kind === 'protocol-relative') return allowed.has('http') && allowed.has('https');
  return true;
}

/**
 * Minimal HTML escaping for anything hand-built markup below interpolates:
 * href/src/title attribute values, and the image-alt-text fallback. `&` is
 * the case that matters most — see the comment on `marked.use` — but a raw
 * `"` breaking out of an attribute, or a raw `<` starting a new tag, are
 * exactly as real, so all five characters get escaped together.
 */
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/**
 * Item bodies are Markdown, but not *trusted* Markdown: they are LLM-written
 * from prompts that routinely carry pasted stack traces and copied HTML, and
 * `backlog/` travels with a repo — a body is exactly as trustworthy as
 * whatever the last prompt happened to paste in. The registry allowlist
 * (`server/src/items/allow.util.ts`) only decides which *paths* are
 * readable; it says nothing about the *bytes* inside them.
 *
 * marked renders raw HTML tokens verbatim — and the text it lexes between an
 * inline `<script>` or `<pre>` and its closer — and does not escape `&` in hrefs,
 * which turns a `dangerouslySetInnerHTML` that receives its output into a same-origin XSS
 * vector two different ways:
 *  - A body containing `<img src=x onerror=…>`, `<svg onload=…>`, a raw
 *    `<script>`, etc. would execute in this page outright.
 *  - A scheme can be hidden from a plain string/regex check by spelling it
 *    with HTML character references: `[x](&#106;avascript:alert(1))`,
 *    `[x](java&Tab;script:alert(1))`, `[x](javascript&#58;alert(1))` all read
 *    as "no scheme, therefore relative" at the point a scheme check runs,
 *    because the entities haven't been decoded yet. They get decoded later,
 *    when `dangerouslySetInnerHTML` hands the string to the *browser's own*
 *    HTML parser to build the DOM — which is exactly what turns `&#106;`
 *    into `j` and reassembles the `javascript:` scheme a naive check already
 *    let through. Enumerating entity spellings is not a fix (decimal, hex,
 *    leading zeros, named references like `&Tab;`/`&NewLine;` all decode to
 *    the same characters), and a reference-style link (`[x][r]` with a
 *    separate `[r]: <href>` definition) reaches this same renderer with the
 *    same problem once marked resolves the reference.
 *
 * The fix closes the mechanism instead of chasing spellings: every tag below
 * is hand-built rather than left to marked's default renderer, and every
 * href/src/title interpolated into one is escaped with `escapeHtml` — `&` in
 * particular. An entity in the *source* href — `&#106;avascript:` — has its
 * `&` turned into `&amp;` before the string ever reaches the browser's
 * parser, so decoding that attribute recovers a literal `&` followed by the
 * literal text `#106;avascript:`, not the letter `j`. No scheme character
 * has moved, so nothing downstream can reconstitute one, regardless of which
 * entity spelling tried to hide it. `isDisallowedScheme` still runs on the
 * raw, pre-escape href — it exists for the *other* case, a scheme spelled
 * out directly with no entities at all, which escaping alone doesn't touch.
 *
 * Configured once at module scope so every parse gets it, not just one
 * component's — `renderMarkdown` below is the one entry point, and `marked.use`
 * runs exactly once, when this module first loads:
 *  - `html` never emits markup for a raw HTML token — block-level and inline
 *    both route through this one renderer method — wherever it sits (list
 *    item, blockquote, table cell, heading, ...). An HTML comment span renders as
 *    nothing, because tracker bodies end in `<!-- bm:… -->` footers that are
 *    bookkeeping, not prose. Text around it in the same token renders as Markdown, because a block token that opens with a comment runs to the end of the
 *    line holding `-->`, or to the end of the document with no `-->` at all, and dropping that token lost the prose in it (#419). A span holds no second
 *    opener, so a `-->` closes only the nearest `<!--` before it; any other `<!--` stays on screen as literal text, since a browser's reading of it would
 *    hide the prose after it. Any other raw HTML — a pasted `<script>`, `<svg
 *    onload>`, `<iframe srcdoc>`, and the far commoner `Promise<void>` that
 *    marked also reads as a tag — renders as escaped literal text (#350):
 *    dropping it outright made a generic in prose vanish from the body.
 *  - `walkTokens` clears `escaped` on every lexed `text` token, so the text
 *    renderer escapes it. marked sets that flag on all text between an inline
 *    `<script>`/`<pre>`/`<style>`/`<textarea>` opener and its closer, and then
 *    emits such text verbatim — and a tag that does not close before the
 *    closer (`<img src=x onerror=…//`) is lexed as text, not html, so the
 *    `html` renderer above never sees it. Cleared on the token rather than in
 *    a `text` renderer override, so marked's own text renderer keeps doing the
 *    escaping. A task item's box is not text: it is a `checkbox` token with a
 *    renderer of its own, so clearing the flag never touches it.
 *  - `link` renders a disallowed (or entity-hidden) scheme as plain text
 *    with no `<a>` at all; an allowed one gets a hand-built, escaped anchor
 *    rather than marked's default.
 *  - `image` allows no scheme at all — see `ALLOWED_IMAGE_SCHEMES` — so a
 *    disallowed src renders as its alt text instead of an `<img>`.
 *  - Both ask `isAllowedTarget` the same question about the same normalized
 *    href, differing only in which allowlist they hand it.
 */
marked.use({
  walkTokens(token) {
    if (token.type === 'text' && token.escaped) token.escaped = false;
  },
  renderer: {
    html({ text }) {
      if (!text.trimStart().startsWith('<!--')) return escapeHtml(text);
      // The trim stops `<!-- a -->     indented` re-lexing as a code block. Encoding what is left of an opener keeps an unclosed one on screen, and it bounds
      // this recursion at one level: the nested parse can never meet a token that starts with a comment. It has to be `renderMarkdown`, never
      // `this.parser.parse(marked.lexer(rest))` — `walkTokens` runs only inside `marked.parse`, and without it an `escaped` text token is emitted verbatim.
      // A span holds no opener of its own, so a stray `<!--` above a `bm:groomed-at` footer closes nothing: only the footer goes, and the prose between stays.
      // `<!-->` and `<!--->` are whole comments to marked, so they are whole spans here, or they would come back as a `<p>` inside the paragraph they sit in.
      const rest = text.replace(/<!--(?:-?>|(?:(?!<!--)[\s\S])*?-->)/g, '').trim().replace(/<!--/g, '&lt;!--');
      return rest ? renderMarkdown(rest) : '';
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      if (!isAllowedTarget(href, ALLOWED_LINK_SCHEMES)) return text;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}"${titleAttr}>${text}</a>`;
    },
    image({ href, title, text }) {
      if (!isAllowedTarget(href, ALLOWED_IMAGE_SCHEMES)) return escapeHtml(text);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr}>`;
    }
  }
});

/**
 * Render an untrusted Markdown body to sanitised HTML — the ONE place this client turns Markdown into markup. Hoisted out of `board/ItemModal.tsx`
 * unchanged in Jira phase 2 so the Jira issue modal's description goes through the same sanitiser rather than a second `marked` configuration.
 *
 * `marked` is synchronous unless handed async extensions — none here — so the `async: false` cast is safe. The result is meant for
 * `dangerouslySetInnerHTML`: safe not because the source is "local" (an item body is LLM-written, not vetted), but because the `marked.use()` above never
 * emits raw HTML as markup — a comment span renders as nothing and the text around it as Markdown, any other tag as escaped text — and hand-builds every
 * link/image tag with its href/src escaped,
 * so neither a literal nor an entity-hidden scheme survives to reach the browser's own HTML parser.
 *
 * `breaks: true` turns a single newline inside a paragraph into a `<br>` — what a Jira mention reply does, since `replyDoc` (server/src/jira/adf-write.ts)
 * posts that newline as a `hardBreak`. Only the reply's preview and the posted reply pass it; every other caller renders as CommonMark always did. A
 * comment or description read back from Jira needs no flag: `adfToMarkdown` spells each `hardBreak` as a CommonMark hard break already (#572).
 */
export function renderMarkdown(source: string, opts: { breaks?: boolean } = {}): string {
  return marked.parse(source, { async: false, breaks: opts.breaks === true }) as string;
}
