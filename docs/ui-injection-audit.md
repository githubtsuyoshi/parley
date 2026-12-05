# UI injection audit (hardening, before the real-PC trial)

Scope: `ui/app.js` and `ui/index.html` as served by `parley.mjs`, at the commit
that adds this file. Question: can text that someone other than the user
controls become markup or script in the Parley page?

## Who controls which text

| Source | Reaches the page as |
|---|---|
| AI replies (Claude, Codex, Gemini) | entry text → `renderMD`; quoted in reply headers (`quoteRefHTML`); live stream bubble |
| CLI error output (stderr) | system entry text ("… exited with code N — <stderr tail>") |
| Tool activity (file paths, commands an AI reports) | activity entries |
| Repository contents | git branch / worktree name (`#gitId`), project folder name |
| Attachments | file names |
| Server-validated ids | seat ids (`/^[a-z][a-z0-9-]{0,19}$/`, reserved names refused), room names (validated) |

## Defences found

1. **Escape first, then decorate.** `renderMD` HTML-escapes the whole text
   (`& < > "`) before turning markdown into tags. Code blocks are lifted out
   first and escaped separately; syntax highlighting only wraps already-escaped
   text in `<span>`s. Links become `<a>` only for `http:`/`https:` targets, and
   the target is escaped text inside a double-quoted attribute.
2. Every other `innerHTML` / `outerHTML` / `insertAdjacentHTML` site was traced
   (45 sites; 32 interpolations not wrapped in `esc()` on the spot, listed by an
   acorn-based scan). Each one is either escaped where it is built, a number, a
   fixed string, or a server-validated seat id. Values from outside (reply text,
   quotes, stderr, paths, branch names, project folder) are always `esc()`ed or
   set with `textContent` / `title` properties.
3. No inline script and no inline event-handler attributes exist in the page;
   handlers are attached from `app.js`.

## Changes made by this audit

- **CSP:** `script-src 'self' 'unsafe-inline'` → `script-src 'self'`. With no
  inline script in the page, a future escaping slip can no longer run an
  injected `onerror=` / `<script>`. (`style-src` keeps `'unsafe-inline'`; the UI
  uses inline styles, and CSS cannot run script.)
- Defence in depth: four interpolations of server-validated values (pair
  worker/reviewer/rounds in the user label, the live bubble's seat name and
  label, the @mention menu, the sidebar seat avatars) are now `esc()`ed too.

## Live test

`test/browser-injection.mjs` (Playwright, real Chromium, runs in CI):

- the fake CLI replies with injection attempts in every markdown construct
  (paragraph, heading, bold, inline code, `javascript:` link, attribute-breaking
  link, table header/cell with `<iframe srcdoc>`, quote, list item, a code block
  that tries to close `</code></pre>`, a code-fence language), reports a file
  change whose path is an `<img onerror>`, and fails with an injection attempt
  on stderr;
- the room's project folder is named `<svg onload=…>` and its git branch is
  `<img/src=x/onerror=…>`;
- after the replies arrive, and again after a full page reload: no script ran
  (`window.__xss` stays undefined) and no injected element exists
  (`img[src=x]`, inline `<script>`, `svg[onload]`, `iframe`, any `on*`
  attribute, `javascript:` links); the text is visible as text.
- The fixture also fails the test on any console error (a CSP violation report
  would show up there) and on any unexpected request (an `<img src=x>` that got
  created would request `/x`).

## r2 (Codex review of r1)

- **Fixed — code-block placeholders reached inside link targets.** r1 expanded
  the private-use placeholders by a search-and-replace over the finished HTML.
  A message could contain the placeholder characters itself, including inside a
  link target, so a code block's HTML (with its `"` quotes) was written into
  `href="…"` and broke the attribute. The r1 write-up wrongly called this
  cosmetic. Now: placeholder characters in the input become U+FFFD first; each
  code block's placeholder stands on a line of its own and is expanded only
  where a whole line is a placeholder; there is no replace over finished HTML.
- **Fixed — link targets are parsed, not pattern-matched.** The target is
  unescaped, parsed with `URL`, accepted only for `http:`/`https:`, and written
  back as the parser's own serialization, escaped for the attribute.
- **Test strengthened.** The fake reply now contains inputs that do become
  links (a quote-breaking target without spaces, a placeholder in a target);
  the test checks the exact list of link targets, that each link has only
  `href`, `rel`, `target`, its protocol, and that no markup sits inside a link;
  and that each hostile route (reply, stderr, activity path, branch, folder
  name) actually reached the page — live and after reload.
- **Detectors proven against broken builds.** A test hook serves a patched
  `app.js`; three cases (markdown escaping removed; link target written back
  unparsed; the r1 placeholder expansion restored) must each be caught by the
  same detectors, in CI.

## r3 (Codex review of r2)

- **Fixed — table cells were split after inline HTML.** r2 rendered links
  before splitting table rows on `|`, so a link target containing `|` was cut
  in the middle of its `href` and table tags landed inside the attribute.
  Now the block structure (paragraphs, list items, headings, quotes, table
  cells) is decided on the escaped Markdown first, and inline markup (code
  spans, emphasis, links) is rendered per piece afterwards. Cell splitting
  skips `|` inside a `code span`; `\|` stays a literal pipe.
- **Test:** a table with links in its header and body cells (one target with an
  escaped `\|`, one with a bare `|` that must end the cell); the browser test
  checks its shape (2 header cells, two body rows of 2) and the exact link list.
- **Broken builds are caught for their own reason**, on a reply that was found
  (located by a plain marker word): escaping removed -> elements inside the
  reply; unparsed target -> the "attr" link gains an `onmouseover` attribute;
  r1 placeholder bug -> a link's href contains `<div` and the code block became
  stray attributes on it; r2 table bug (a fourth case) -> the link `[p](…a|b)`
  is built across the cell boundary.
- **Browser difference found while testing:** Chromium serializes `|` in a URL
  path as `%7C`, so in Chromium the r2 table bug did not cut the href; the URL
  standard (and Node, and Firefox) keep `|`, where it does. `test/unit.mjs`
  therefore also runs `renderMD` from `ui/app.js` under Node's URL and checks
  that no href is cut — and that the r2 order would cut it there.

## Residual notes

- `style-src 'unsafe-inline'` remains; CSS injection would need an unescaped
  attribute, which the review did not find.
- Attachment names, the settings dialog and the queue popover are covered by
  the static review only (no live hostile input).
- New UI code needs the same discipline (escape at the point of building HTML,
  or use `textContent`).
