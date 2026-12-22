import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Apps copy these snippets. Each rule here is a mistake a snippet once taught
// (decision 0038).
const root = fileURLToPath(new URL("..", import.meta.url));
const pages = [
  "README.md",
  ...readdirSync(`${root}docs`).filter((f) => f.endsWith(".md") && f !== "STATUS.md").map((f) => `docs/${f}`),
  ...readdirSync(`${root}packages`).map((p) => `packages/${p}/README.md`),
];
const snippets = pages.flatMap((page) =>
  [...readFileSync(root + page, "utf8").matchAll(/```(?:ts|js|tsx|jsx)\n([\s\S]*?)```/g)].map((m) => ({ page, code: m[1]! })),
);
const containing = (text: string) => snippets.filter((s) => s.code.includes(text));

describe("snippets in the docs", () => {
  it("pass the server's error code to classifyResponse, and survive a null body", () => {
    const found = containing("classifyResponse(res");
    expect(found.length).toBeGreaterThanOrEqual(4);
    for (const { page, code } of found) expect(code, page).toContain("classifyResponse(res.status, body?.code)");
  });

  it("send nothing from a service worker or background task when nobody is signed in", () => {
    const found = [...containing("onBackgroundSync(event"), ...containing("defineTask(")];
    expect(found.length).toBeGreaterThanOrEqual(2);
    for (const { page, code } of found) {
      const check = code.indexOf("if (!owner) return");
      expect(check, page).toBeGreaterThan(-1);
      expect(check, page).toBeLessThan(code.search(/\.reconnected\(|\.flush\(|runBackgroundFlush\(/));
    }
  });
});
