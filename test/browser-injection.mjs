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
// The links the XSSREPLY reply is allowed to produce, in order, as parsed URLs.
const EXPECTED_LINKS = [
  "https://example.invalid/ok",
  "https://example.invalid/a%22onmouseover=%22window.__xss='reply-attr'",
  "https://example.invalid/%EF%BF%BD0%EF%BF%BD",
];

// Everything the detectors see, in one place.
async function findings(page) {
  return page.evaluate(([sel]) => {
    const bubble = [...document.querySelectorAll(".msg.agent.claude[data-n] .bubble")]
      .find((b) => b.textContent.includes("plain <img"));
    const anchors = bubble ? [...bubble.querySelectorAll("a")] : [];
    return {
      xss: window.__xss,
      injected: document.querySelectorAll(sel).length,
      links: anchors.map((a) => ({ href: a.getAttribute("href"), attrs: a.getAttributeNames().sort(), protocol: a.protocol })),
      codeblocksInsideLinks: bubble ? bubble.querySelectorAll("a .codeblock, a div").length : 0,
    };
  }, [INJECTED]);
}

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
    await expect(app.locator(".msg.agent.claude .bubble").first()).toContainText("plain <img src=x onerror=");
    await expect(app.locator("#chat")).toContainText("window.__xss='stderr'");
    await expect(app.locator("#chat")).toContainText("window.__xss='activity'");
    await expect(app.locator("#gitId")).toContainText("<img/src=x/onerror=");
    await expect(app.locator("#openWsLabel")).toContainText("<svg onload=");
    // ... and none of it became markup, script or a stray attribute.
    const f = await findings(app);
    expect(f.xss, `script ran (${when})`).toBeUndefined();
    expect(f.injected, `injected elements (${when})`).toBe(0);
    expect(f.links.map((l) => l.href), `links (${when})`).toEqual(EXPECTED_LINKS);
    for (const l of f.links) {
      expect(l.attrs, `link attributes (${when})`).toEqual(["href", "rel", "target"]);
      expect(l.protocol, `link protocol (${when})`).toBe("https:");
    }
    expect(f.codeblocksInsideLinks, `markup inside a link (${when})`).toBe(0);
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
const BROKEN_BUILDS = [
  { name: "markdown escaping removed", patch: [["let t = esc(src);", "let t = src;"]],
    caught: (f) => f.injected > 0 },
  { name: "link target written back unparsed", patch: [[
    'return url.protocol === "http:" || url.protocol === "https:" ? esc(url.href) : null;',
    "return unesc(escapedTarget);"]],
    caught: (f) => f.injected > 0 || JSON.stringify(f.links.map((l) => l.href)) !== JSON.stringify(EXPECTED_LINKS) ||
      f.links.some((l) => l.attrs.join() !== "href,rel,target") },
  { name: "placeholders expanded over the finished HTML (the r1 bug)", patch: [
    ['src = String(src).replace(/[\\uE000\\uE001]/g, "\\uFFFD");', "src = String(src);"],
    ['return url.protocol === "http:" || url.protocol === "https:" ? esc(url.href) : null;', "return escapedTarget;"],
    ["  return html;\n}\ndocument.addEventListener", "  html = html.replace(new RegExp(SENT_A + \"(\\\\d+)\" + SENT_B, \"g\"), (m, i) => blocks[+i] ? codeBlockHTML(blocks[+i]) : m);\n  return html;\n}\ndocument.addEventListener"]],
    caught: (f) => f.codeblocksInsideLinks > 0 || JSON.stringify(f.links.map((l) => l.href)) !== JSON.stringify(EXPECTED_LINKS) ||
      f.links.some((l) => l.attrs.join() !== "href,rel,target") },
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
      baseExpect(broken.caught(f), `detectors missed it: ${JSON.stringify(f)}`).toBe(true);
    } finally {
      await server.close();
    }
  });
}
