import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ScheduleGame } from "@/lib/api";
import { getTranslations } from "@/locales";
import GameCard from "./GameCard";

const language = vi.hoisted(() => ({ locale: "en" as "zh" | "en" }));
vi.mock("./LocaleProvider", () => ({ useLocale: () => ({ locale: language.locale, t: getTranslations(language.locale) }) }));

const final: ScheduleGame = {
  gameId: "0022500001", gameStatus: 3, gameStatusText: "Final", gameCode: "20260301/GSWLAL", gameDateTimeUTC: "2026-03-02T00:00Z",
  awayTeam: { teamId: 1610612744, teamTricode: "GSW", teamName: "Warriors", teamCity: "Golden State", teamSlug: "warriors", score: 100 },
  homeTeam: { teamId: 1610612747, teamTricode: "LAL", teamName: "Lakers", teamCity: "Los Angeles", teamSlug: "lakers", score: 106 },
};
it.each(["en","zh"] as const)("keeps main-card and pending scores distinctly labelled in %s", locale => {
  language.locale = locale;
  const html = renderToStaticMarkup(<GameCard game={final} pendingFinal={{ away: 110, home: 104 }} timeZone="America/New_York" />);
  const label = locale === "zh" ? "上次确认的终场 · 暂无法确认更新" : "Previously confirmed final · Update not verified";
  expect(html).toContain(`aria-label="GSW 100 vs LAL 106 — ${label}"`);
  expect(html).toContain(locale === "zh" ? "收到的待核比分：客队 GSW 110，主队 LAL 104" : "Received score awaiting verification: away GSW 110, home LAL 104");
  expect(html).toContain("LAL +6");
  expect(html).not.toContain("GSW +6");
  expect(html).toContain('href="/game/0022500001');
});
