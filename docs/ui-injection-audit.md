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

## Residual notes

- `renderMD` uses two private-use characters as code-block placeholders. A reply
  containing them can make a code block's (escaped) contents appear in another
  place — cosmetic, not an injection.
- `style-src 'unsafe-inline'` remains; CSS injection would need an unescaped
  attribute, which the review did not find.
- This is a review of the current code; new UI code needs the same discipline
  (escape at the point of building HTML, or use `textContent`).
