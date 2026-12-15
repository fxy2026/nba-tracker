import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { EspnScoreboardView, EspnScoreGame } from "@/lib/espn-scoreboard";
import EspnScoreboard from "./EspnScoreboard";
import { fetchOfficial } from "./OfficialFinalsPanel";

const flags = vi.hoisted(() => ({ locale: "zh" }));
vi.mock("./LocaleProvider", () => ({ useLocale: () => flags }));
vi.mock("./TeamLogo", () => ({ default: () => null }));

function event(id: string, tipoffUTC: string): EspnScoreGame {
  return {
    source: "espn", eventId: id, key: "espn:" + id, tipoffUTC, seasonYear: 2027,
    seasonType: 2, status: "final", statusText: "Final",
    sourceUrl: "https://www.espn.com/nba/game/_/gameId/" + id,
    home: { id: "10", abbreviation: "HOU", tricode: "HOU", name: "Houston", score: 102 },
    away: { id: "18", abbreviation: "NY", tricode: "NYK", name: "New York", score: 110 },
  };
}
const game = event("90001", "2026-12-15T01:30:00.000Z");
function view(games: EspnScoreGame[]): EspnScoreboardView {
  return { source: "espn", state: "ready", date: "2026-12-15", timeZone: "Asia/Singapore", retrievedAtUTC: "2026-12-15T13:00:00Z", games };
}
const show = (slate: EspnScoreboardView, supplemental = false) => renderToStaticMarkup(<EspnScoreboard view={slate} supplemental={supplemental} />);
beforeEach(() => { flags.locale = "zh"; });

it.each(["zh", "en"])("offers one independent Eastern day before the external cards without preloading (%s)", locale => {
  flags.locale = locale;
  const html = show(view([game, event("90002", "2026-12-15T02:30:00Z")]));
  const heading = locale === "zh" ? "在站内查看 NBA 官方终场比分" : "View final scores from NBA.com";
  expect(html).toContain(heading);
  expect(html).toContain(locale === "zh" ? "美东 2026-12-14" : "2026-12-14 ET");
  expect(html.indexOf(heading)).toBeLessThan(html.indexOf("<article"));
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
  expect(html.match(/href="https:\/\/www\.espn\.com\//g)).toHaveLength(2);
  expect(html).not.toContain("/api/official-finals");
  expect(html).not.toContain("href=\"/game/");
  expect(html).not.toContain("www.nba.com");
});

it("separates two Eastern dates within one local date and never folds them into ESPN identities", () => {
  const html = show(view([game, event("90002", "2026-12-15T06:30:00Z")]), true);
  expect(html).toContain("美东 2026-12-14");
  expect(html).toContain("美东 2026-12-15");
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  expect(html).toContain("备用比分");
  expect(html).not.toContain("href=\"/game/");
});

it.each([
  { ...game, status: "live" as const }, { ...game, status: "scheduled" as const },
  { ...game, seasonType: 1 as const }, { ...game, seasonType: 3 as const },
  { ...game, tipoffUTC: "2026-12-14T01:30:00Z" },
  { ...game, tipoffUTC: "2026-12-15T14:30:00Z" },
])("does not offer a lookup for an ineligible or wrong-local-date card", row => {
  expect(show(view([row]))).not.toContain("aria-expanded");
});

it("offers a day exactly 14 Eastern dates ago but does not offer an expired day", () => {
  const before = view([game]);
  before.retrievedAtUTC = "2026-12-29T04:59:59Z";
  expect(show(before)).toContain("美东 2026-12-14");
  expect(show({ ...before, retrievedAtUTC: "2026-12-29T05:00:00Z" })).not.toContain("aria-expanded");
});

it.each([false, true])("rechecks the Eastern cutoff before an explicit request, even with an old render (box=%s)", async box => {
  const read = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", read);
  vi.useFakeTimers();
  try {
    const query = new URLSearchParams({ date: "2026-12-14" });
    if (box) query.set("gameId", "0022600362");
    const { signal } = new AbortController();
    vi.setSystemTime(new Date("2026-12-29T04:59:59.999Z"));
    expect(await fetchOfficial(query, signal)).toEqual({ ok: true });
    vi.setSystemTime(new Date("2026-12-29T05:00:00Z"));
    expect(await fetchOfficial(query, signal)).toBeNull();
    vi.setSystemTime(new Date("2026-12-14T04:59:59Z"));
    expect(await fetchOfficial(query, signal)).toBeNull();
    expect(read).toHaveBeenCalledExactlyOnceWith("/api/official-finals?" + query, {
      signal, credentials: "omit", cache: "no-store", redirect: "error",
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
