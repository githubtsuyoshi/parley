/** UI injection audit (hardening, before the real-PC trial): text that an AI,
 * a CLI's error output, a tool's file path or a repository can control must
 * render as text in the real page — never as markup, script or a link
 * attribute. The second group of tests serves a deliberately broken app.js and
 * proves that the same detectors fail on it. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as base, expect as baseExpect } from "@playwright/test";
import { test, expect, createRoom, send, idle } from "./browser-fixture.mjs";
import { isolatedServer } from "./server-fixture.mjs";

const INJECTED = "#chat img[src='x'], script:not([src]), svg[onload], iframe, [onerror], [onload], [onmouseover], a[href^='javascript']";
// The link targets the XSSREPLY reply is allowed to produce, in order, as
// written in the reply. The expected hrefs are these parsed by the page's own
// URL implementation (Chromium writes "|" as %7C; Node and Firefox keep it).
const EXPECTED_TARGETS = [
  "https://example.invalid/ok",
  "https://example.invalid/a\"onmouseover=\"window.__xss='reply-attr'",
  "https://example.invalid/\uFFFD0\uFFFD",
  // r3: the table with links in its header and body cells
  "https://example.invalid/h",
  "https://example.invalid/c",
  "https://example.invalid/pi|pe",
];
const expectedLinks = (page) => page.evaluate((list) => list.map((u) => new URL(u).href), EXPECTED_TARGETS);

// Everything the detectors see, in one place. The reply bubble is found by a
// plain marker word, so it is found even on a build that renders it wrongly.
async function findings(page) {
  return page.evaluate(([sel]) => {
    const bubble = [...document.querySelectorAll(".msg.agent.claude[data-n] .bubble")]
      .find((b) => b.textContent.includes("XSSMARK"));
    const anchors = bubble ? [...bubble.querySelectorAll("a")] : [];
    const table = bubble ? [...bubble.querySelectorAll("table")].find((t) => t.textContent.includes("tblmark")) : null;
    return {
      found: !!bubble,
      xss: window.__xss,
      injected: document.querySelectorAll(sel).length,
      injectedInReply: bubble ? bubble.querySelectorAll("img, script, svg, iframe, [onerror], [onload], [onmouseover]").length : -1,
      links: anchors.map((a) => ({ text: a.textContent, href: a.getAttribute("href"), attrs: a.getAttributeNames().sort(), protocol: a.protocol })),
      markupInsideLinks: bubble ? bubble.querySelectorAll("a *").length : -1,
      table: table ? {
        head: table.querySelectorAll("thead th").length,
        rows: [...table.querySelectorAll("tbody tr")].map((tr) => tr.querySelectorAll("td").length),
      } : null,
    };
  }, [INJECTED]);
}
const linkNamed = (f, text) => f.links.find((l) => l.text === text);

async function hostileProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "parley-xss-"));
  const proj = path.join(root, "<svg onload=window.__xss='folder'>");
  fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".git", "HEAD"), "ref: refs/heads/<img/src=x/onerror=window.__xss='branch'>\n");
  return proj;
}

test("injected HTML in replies, links, activity, errors, folder and branch names stays text", async ({ app, server }) => {
  await createRoom(app, server, "inject");
  const proj = await hostileProject();
  const set = await server.api("POST", "/api/config", { room: "inject", config: { projectDir: proj } });
  expect(set.status, JSON.stringify(set.data)).toBe(200);

  await send(app, "@claude XSSREPLY");
  await idle(server, "inject");
  await send(app, "@codex XSSWRITE");
  await idle(server, "inject");
  await send(app, "@claude XSSERR");
  await idle(server, "inject");

  const check = async (when) => {
    // Every hostile route was actually used ...
    await expect(app.locator(".msg.agent.claude .bubble").first()).toContainText("XSSMARK plain <img src=x onerror=");
    await expect(app.locator("#chat")).toContainText("window.__xss='stderr'");
    await expect(app.locator("#chat")).toContainText("window.__xss='activity'");
    await expect(app.locator("#gitId")).toContainText("<img/src=x/onerror=");
    await expect(app.locator("#openWsLabel")).toContainText("<svg onload=");
    // ... and none of it became markup, script or a stray attribute.
    const f = await findings(app);
    expect(f.xss, `script ran (${when})`).toBeUndefined();
    expect(f.injected, `injected elements (${when})`).toBe(0);
    expect(f.links.map((l) => l.href), `links (${when})`).toEqual(await expectedLinks(app));
    for (const l of f.links) {
      expect(l.attrs, `link attributes (${when})`).toEqual(["href", "rel", "target"]);
      expect(l.protocol, `link protocol (${when})`).toBe("https:");
    }
    expect(f.markupInsideLinks, `markup inside a link (${when})`).toBe(0);
    expect(f.table, `table with links (${when})`).toEqual({ head: 2, rows: [2, 2] });
  };
  await check("live");
  // A reload renders everything again from the stored transcript.
  await app.reload();
  await expect(app.locator("#connDot")).toHaveClass(/on/);
  await check("after reload");
});

// ---- the detectors must fail on a broken build ----------------------------
// Each case removes one defence from the served app.js (test hook uiPatch) and
// expects the detectors above to report it.
// Each case must be caught for ITS OWN reason, on a reply that was found.
const BROKEN_BUILDS = [
  { name: "markdown escaping removed", patch: [["const t = esc(src);", "const t = src;"]],
    caught: (f) => f.injectedInReply > 0 },
  { name: "link target written back unparsed", patch: [[
    'return url.protocol === "http:" || url.protocol === "https:" ? esc(url.href) : null;',
    "return unesc(escapedTarget);"]],
    // the quote in the target ends href and the rest becomes an attribute
    caught: (f) => !!linkNamed(f, "attr") && linkNamed(f, "attr").attrs.includes("onmouseover") },
  { name: "placeholders expanded over the finished HTML (the r1 bug)", patch: [
    ['src = String(src).replace(/[\\uE000\\uE001]/g, "\\uFFFD");', "src = String(src);"],
    ['return url.protocol === "http:" || url.protocol === "https:" ? esc(url.href) : null;', "return escapedTarget;"],
    ["  return html;\n}\ndocument.addEventListener", "  html = html.replace(new RegExp(SENT_A + \"(\\\\d+)\" + SENT_B, \"g\"), (m, i) => blocks[+i] ? codeBlockHTML(blocks[+i]) : m);\n  return html;\n}\ndocument.addEventListener"]],
    // the code block's HTML lands inside a link's href: the href holds "<div"
    // and the rest of the block becomes stray attributes on the link
    caught: (f) => f.links.some((l) => /<div/.test(l.href || "") && l.attrs.some((a) => a.includes("codeblock"))) },
  { name: "table cells split after inline HTML (the r2 bug)", patch: [
    ["const header = splitTableRow(line);", "const header = splitTableRow(inline(line));"],
    ["const cells = splitTableRow(lines[next]);", "const cells = splitTableRow(inline(lines[next]));"]],
    // the link [p](…a|b) is built across the cell boundary, which the fixed
    // order never allows. (Chromium writes "|" in an href as %7C, so here the
    // href itself is not cut; a spec-following URL serializer keeps "|" and the
    // href IS cut -- test/unit.mjs checks that case with Node's URL.)
    caught: (f) => !!linkNamed(f, "p") },
];

for (const broken of BROKEN_BUILDS) {
  base(`the injection detectors catch a broken build: ${broken.name}`, async ({ page }) => {
    const server = await isolatedServer({ env: { PARLEY_TEST_UI_PATCH: JSON.stringify(broken.patch) } });
    try {
      await page.goto(server.url);
      await baseExpect(page.locator("#connDot")).toHaveClass(/on/);
      await createRoom(page, server, "broken");
      await send(page, "@claude XSSREPLY");
      await idle(server, "broken");
      await baseExpect(page.locator(".msg.agent.claude[data-n] .bubble").first()).toBeVisible();
      const f = await findings(page);
      baseExpect(f.found, `the reply was not found: ${JSON.stringify(f)}`).toBe(true);
      baseExpect(broken.caught(f), `not caught for its own reason: ${JSON.stringify(f)}`).toBe(true);
    } finally {
      await server.close();
    }
  });
}
