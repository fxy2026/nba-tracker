import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import schedule from "@/data/schedule-2025-26.json";
import GameCard from "@/components/GameCard";
import GamesList from "@/components/GamesList";
import { LocaleProvider } from "@/components/LocaleProvider";
import type { ScheduleGame } from "./nba-contracts";

const { recordLink } = vi.hoisted(() => ({ recordLink: vi.fn() }));
vi.mock("next/link", () => ({
  default: ({ href, prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => {
    recordLink(href, prefetch);
    return <a href={href} {...props} />;
  },
}));

const fixture = schedule.dates.flatMap(day => day.games)
  .find(row => row.gameId === "0042500405")! as ScheduleGame;
const path = `/game/${fixture.gameId}`;
const sources = () => recordLink.mock.calls.filter(([href]) =>
  typeof href === "string" && (href === path || href.startsWith(path + "?")));

beforeEach(() => { recordLink.mockClear(); });

it.each(["en", "zh"] as const)("both featured and normal anchors preserve one chosen zone and game ID (%s)", locale => {
  for (const [date, timeZone] of [
    ["2026-06-14", "Asia/Singapore"],
    ["2026-06-14", "Asia/Shanghai"],
    ["2026-06-13", "America/New_York"],
    ["2026-06-14", undefined],
  ] as const) {
    recordLink.mockClear();
    const markup = renderToStaticMarkup(
      <LocaleProvider initialLocale={locale}>
        <GamesList selectedDate={date} initialGames={[fixture]} isToday={false} timeZone={timeZone} />
      </LocaleProvider>,
    );
    const href = timeZone ? path + "?" + new URLSearchParams({ tz: timeZone }) : path;
    expect(sources()).toEqual(Array.from({ length: 2 }, () => [href, timeZone ? false : undefined]));
    expect(markup.split(`href="${href}"`)).toHaveLength(3);
    expect(markup).toMatch(/aria-label="[^"]*NYK 94 vs SAS 90[^"]*"/);
  }
});

it.each(["en", "zh"] as const)("last known and terminal card links keep the same identity (%s)", locale => {
  const live = { ...fixture, gameStatus: 2, gameStatusText: "Q4 1:00" };
  const timeZone = "Asia/Singapore", href = path + "?" + new URLSearchParams({ tz: timeZone });
  const stale = renderToStaticMarkup(
    <LocaleProvider initialLocale={locale}>
      <GameCard game={live} stale observedAt={Date.parse(fixture.gameDateTimeUTC)} timeZone={timeZone} />
    </LocaleProvider>,
  );
  const finished = renderToStaticMarkup(
    <LocaleProvider initialLocale={locale}><GameCard game={fixture} timeZone={timeZone} /></LocaleProvider>,
  );
  expect(stale).toContain(locale === "en" ? "Last known: in progress" : "上次状态：进行中");
  expect(finished).toContain("Final");
  expect(sources()).toEqual([[href, false], [href, false]]);
});
