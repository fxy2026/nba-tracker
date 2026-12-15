import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NbaGame, ScheduleDate, ScheduleGame } from "@/lib/nba-contracts";
import type { ObservedFinalGame } from "@/lib/observed-final-game";

const provider = vi.hoisted(() => ({
  scoreboard: vi.fn<() => Promise<NbaGame[]>>(),
  sourceDate: vi.fn<(games: NbaGame[]) => string | null>(),
  clock: vi.fn<(games: NbaGame[], game?: NbaGame) => number | null>(),
  schedule: vi.fn<() => Promise<ScheduleDate[]>>(),
  archive: {} as Record<string, ObservedFinalGame>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/data/observed-final-games.json", () => ({ default: provider.archive }));
vi.mock("@/lib/api", async original => ({
  ...await original<typeof import("@/lib/api")>(),
  getTodayScoreboard: provider.scoreboard,
  getScoreboardSourceDate: provider.sourceDate,
  getScoreboardLiveObservedAt: provider.clock,
  getFullSchedule: provider.schedule,
}));
vi.mock("@/lib/espn-scoreboard-server", async original => ({
  ...await original<typeof import("@/lib/espn-scoreboard-server")>(),
  getEspnDailyScoreboard: vi.fn(async () => ({
    source: "espn", state: "unavailable", date: "2026-12-14", timeZone: "America/New_York", games: [],
  })),
}));
vi.mock("./HomeClient", () => ({ default: () => null }));

import { GET } from "@/app/api/games/route";
import { OFFICIAL_RECOVERY_SCHEDULE_URL, projectOfficialRecoverySchedule } from "@/lib/recovery-official-schedule";
import HomeGames from "./HomeGames";

const date = "2026-12-14";
const now = Date.parse("2026-12-15T04:20:00Z");
const team = (teamId: number, teamTricode: string, score: number) => ({
  teamId, teamTricode, score, teamName: teamTricode, teamCity: teamTricode, teamSlug: "", wins: 0, losses: 0, seed: 0,
});
const credible: NbaGame = {
  gameId: "0022600981", gameCode: "20261214/MEMDET", gameStatus: 3, gameStatusText: "Final",
  gameTimeUTC: "2026-12-15T00:00:00Z", gameEt: "2026-12-14T19:00:00",
  homeTeam: team(1610612765, "DET", 105), awayTeam: team(1610612763, "MEM", 98),
};
const disputed: NbaGame = {
  ...credible, gameStatusText: "Q2 4:48",
  homeTeam: { ...credible.homeTeam, score: 39 }, awayTeam: { ...credible.awayTeam, score: 39 },
};
const live: NbaGame = {
  gameId: "0022600982", gameCode: "20261214/LALBOS", gameStatus: 2, gameStatusText: "Q3 6:11",
  gameTimeUTC: "2026-12-15T03:00:00Z", gameEt: "2026-12-14T22:00:00",
  homeTeam: team(1610612738, "BOS", 68), awayTeam: team(1610612747, "LAL", 65),
};

const seed = async () => (await HomeGames({ initialDate: date, initialIsToday: true })).props;
const scheduleRow = (g: NbaGame): ScheduleGame => ({
  ...g, gameDateTimeUTC: g.gameTimeUTC, homeTeam: { ...g.homeTeam, teamSlug: "" }, awayTeam: { ...g.awayTeam, teamSlug: "" },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network request"); }));
  provider.scoreboard.mockReset();
  provider.sourceDate.mockReset().mockReturnValue(date);
  provider.clock.mockReset().mockReturnValue(null);
  provider.schedule.mockReset().mockResolvedValue([]);
  for (const id of Object.keys(provider.archive)) delete provider.archive[id];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("homepage scoreboard seed requires credible terminal rows", () => {
  it("treats a mixed board as incomplete so the existing lookup can recover a saved final and the valid live row", async () => {
    const original = [disputed, live];
    provider.scoreboard.mockResolvedValue(original);
    provider.clock.mockImplementation((rows, row) => rows === original && row === live ? now - 1111 : null);
    const schedule = [{ gameDate: "12/14/2026 00:00:00", games: [scheduleRow(credible)] }];
    provider.schedule.mockResolvedValue(schedule);
    const source = {
      url: OFFICIAL_RECOVERY_SCHEDULE_URL, sha256: "a".repeat(64), observedAt: new Date(now - 60000).toISOString(),
    } as const;
    const persisted = projectOfficialRecoverySchedule({ leagueSchedule: { seasonYear: "2026-27", gameDates: schedule } },
      { expectedSeason: "2026-27", now: source.observedAt, source });
    if (persisted.status !== "ready") throw new Error("Synthetic archive identity must validate");
    provider.archive[credible.gameId] = { version: 1, game: persisted.games[0], source };

    const firstPaint = await seed();
    expect(firstPaint.initialGames).toBeUndefined();
    expect(firstPaint.initialLiveObservations).toBeUndefined();
    expect(provider.sourceDate).toHaveBeenCalledExactlyOnceWith(original);
    expect(provider.clock).not.toHaveBeenCalled();
    expect(provider.schedule).not.toHaveBeenCalled();

    // With no seed the unchanged client performs its normal scoped GET, which
    // must still preserve the credible archive and timestamp of the other row.
    const response = await GET(new NextRequest(`https://example.test/api/games?date=${date}&tz=America%2FNew_York&navigation=1`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: [
        { gameId: credible.gameId, gameStatus: 3, homeTeam: { score: 105 }, awayTeam: { score: 98 } },
        { gameId: live.gameId, gameStatus: 2, homeTeam: { score: 68 } },
      ],
      archivedFinalGameIds: [credible.gameId],
      liveObservations: { [live.gameId]: { source: "scoreboard", observedAt: now - 1111 } },
    });
    expect(provider.clock).toHaveBeenCalledExactlyOnceWith(original, live);
  });

  it.each([
    ["a tie labelled final", { ...disputed, gameStatusText: "Final" }],
    ["a quarter labelled final", { ...credible, gameStatusText: "Q2 1:04" }],
    ["an invented team ID", { ...credible, homeTeam: { ...credible.homeTeam, teamId: 1 } }],
    ["a future tipoff", { ...credible, gameTimeUTC: "2026-12-15T04:21:00Z" }],
  ] as const)("keeps first lookup pending instead of seeding an empty day for %s", async (_, row) => {
    provider.scoreboard.mockResolvedValue([row]);
    const firstPaint = await seed();
    expect(firstPaint.initialGames).toBeUndefined();
    expect(firstPaint.initialLiveObservations).toBeUndefined();
    expect(provider.clock).not.toHaveBeenCalled();
  });

  it("retains valid finals and applies clocks only to original live rows, not other games", async () => {
    const noClock: NbaGame = {
      ...live, gameId: "0022600983", gameCode: "20261214/OKCDEN",
      homeTeam: team(1610612743, "DEN", 55), awayTeam: team(1610612760, "OKC", 50),
    };
    const original = [credible, live, noClock];
    provider.scoreboard.mockResolvedValue(original);
    provider.clock.mockImplementation((rows, row) => rows === original && row === live ? now - 2222 : null);

    const firstPaint = await seed();
    expect(firstPaint.initialGames).toMatchObject([
      { gameId: credible.gameId, gameStatus: 3, homeTeam: { score: 105 }, awayTeam: { score: 98 } },
      { gameId: live.gameId, gameStatus: 2, homeTeam: { score: 68 } },
      { gameId: noClock.gameId, gameStatus: 2, homeTeam: { score: 55 } },
    ]);
    expect(firstPaint.initialLiveObservations).toEqual({ [live.gameId]: { source: "scoreboard", observedAt: now - 2222 } });
    expect(provider.clock).toHaveBeenCalledTimes(2);
    expect(provider.clock.mock.calls[0]?.[0]).toBe(original);
    expect(provider.clock.mock.calls[1]?.[0]).toBe(original);
    expect(provider.clock.mock.calls[0]?.[1]).toBe(live);
    expect(provider.clock.mock.calls[1]?.[1]).toBe(noClock);
    expect(provider.schedule).not.toHaveBeenCalled();
  });

  it("keeps a coherent final on the clean no-loading-gap path without a live clock", async () => {
    provider.scoreboard.mockResolvedValue([{ ...credible, gameStatusText: "Final/OT" }]);
    const firstPaint = await seed();
    expect(firstPaint.initialGames).toMatchObject([{ gameId: credible.gameId, gameStatus: 3, gameStatusText: "Final/OT" }]);
    expect(firstPaint.initialLiveObservations).toBeUndefined();
    expect(provider.clock).not.toHaveBeenCalled();
    expect(provider.schedule).not.toHaveBeenCalled();
  });
});
