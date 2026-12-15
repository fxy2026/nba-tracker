import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps keyboard focus above the fixed phone navigation and home indicator", () => {
  const css = readFileSync("src/app/globals.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // Match MobileNav's sm:hidden even when the browser default isn't 16px.
  const mobile = css.match(/@media \(width < 40rem\)\s*\{(?:[^{}]|\{[^{}]*\})*\}/)?.[0] ?? "";
  const gap = mobile.match(/html\s*\{[^}]*scroll-padding-bottom:\s*calc\(var\(--mobile-nav-inset\) \+ (\d+)px\)/)?.[1];

  // 1px border + 3px outline + 3px offset. At 8px Chromium still clips
  // the ring by 0.25px on the Chinese /favorites footer at 375 × 812.
  expect(Number(gap)).toBeGreaterThan(8);
  expect(css).toContain("--mobile-nav-inset: calc(3.5rem + env(safe-area-inset-bottom, 0px))");
  expect(mobile).toMatch(/\.app-shell\s*\{\s*padding-bottom: var\(--mobile-nav-inset\)/);
  expect(css.replace(mobile, "")).not.toMatch(/\.app-shell\s*\{[^}]*padding-bottom|scroll-padding-bottom:[^;]*--mobile-nav-inset/);
});
