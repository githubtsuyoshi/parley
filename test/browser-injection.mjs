/** UI injection audit (hardening, before the real-PC trial): text that an AI,
 * a CLI's error output, a tool's file path or a repository can control must
 * render as text in the real page — never as markup or script. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect, createRoom, send, idle } from "./browser-fixture.mjs";

const INJECTED = "#chat img[src='x'], script:not([src]), svg[onload], iframe, [onerror], [onload], [onmouseover], a[href^='javascript']";

test("injected HTML in replies, activity, errors, folder and branch names stays text", async ({ app, server }) => {
  await createRoom(app, server, "inject");
  // A project folder whose name and git branch are injection attempts.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "parley-xss-"));
  const proj = path.join(base, "<svg onload=window.__xss='folder'>");
  fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".git", "HEAD"), "ref: refs/heads/<img/src=x/onerror=window.__xss='branch'>\n");
  const set = await server.api("POST", "/api/config", { room: "inject", config: { projectDir: proj } });
  expect(set.status, JSON.stringify(set.data)).toBe(200);

  await send(app, "@claude XSSREPLY");
  await idle(server, "inject");
  await send(app, "@codex XSSWRITE");
  await idle(server, "inject");
  await send(app, "@claude XSSERR");
  await idle(server, "inject");

  const check = async (when) => {
    expect(await app.evaluate(() => window.__xss), `script ran (${when})`).toBeUndefined();
    expect(await app.locator(INJECTED).count(), `injected elements (${when})`).toBe(0);
  };
  await expect(app.locator(".msg.agent.claude .bubble").first()).toContainText("<img src=x onerror=");
  await expect(app.locator("#chat")).toContainText("window.__xss='stderr'");
  await check("live");
  // A reload renders everything again from the stored transcript.
  await app.reload();
  await expect(app.locator("#connDot")).toHaveClass(/on/);
  await expect(app.locator(".msg.agent.claude .bubble").first()).toContainText("<img src=x onerror=");
  await check("after reload");
  await expect(app.locator("#gitId")).toContainText("<img/src=x/onerror=");
});
