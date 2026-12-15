import { NextRequest } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import GameCard from "@/components/GameCard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import scheduleProjection from "@/data/schedule-projection-revision.json";

const clock = Date.parse("2026-12-15T10:00:00Z");
const ttl = 2 * 60 * 60 * 1000;
const observationHeader = "X-NBA-Schedule-Observed-At";
const coverage = { source: "nba-schedule", season: "2026-27" };
const currentGame = {
  gameId: "0022600240", gameStatus: 3, gameStatusText: "Final", gameCode: "20261214/MEMDET",
  gameDateTimeUTC: "2026-12-15T00:00:00Z",
  homeTeam: { teamId: 1610612765, teamTricode: "DET", teamCity: "Detroit", teamName: "Pistons", score: 126 },
  awayTeam: { teamId: 1610612763, teamTricode: "MEM", teamCity: "Memphis", teamName: "Grizzlies", score: 110 },
};
const oldGame = { ...currentGame, gameId: "0022600239", gameCode: "20261213/MEMDET", gameDateTimeUTC: "2026-12-14T00:00:00Z" };
const currentDay = { gameDate: "12/14/2026 00:00:00", games: [currentGame] };
const oldDay = { gameDate: "12/13/2026 00:00:00", games: [oldGame] };
const official = (day = currentDay) => Response.json({ leagueSchedule: { seasonYear: coverage.season, gameDates: [day] } });
const slim = (day = oldDay, observedAt: number | null = clock, status = 200) => Response.json(
  { ...scheduleProjection, seasonYear: "2026", coverage, dates: [day] },
  { status, headers: observedAt === null ? {} : { [observationHeader]: String(observedAt) } },
);
const archiveIds = (days: Array<{ games: Array<{ gameId: string }> }>) => days.flatMap(day => day.games.map(game => game.gameId));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("schedule source recovery", () => {
  it("recovers after the real in-process slim route once relayed an archive", async () => {
    const schedule = vi.fn().mockImplementationOnce(async () => new Response(null, { status: 403 })).mockImplementation(async () => official());
    const espn = vi.fn(async () => Response.json({ events: [] }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") {
        const { GET } = await import("@/app/api/schedule-slim/route");
        return GET(new Request(url));
      }
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return schedule();
      if (url.pathname.endsWith("/todaysScoreboard_00.json")) return new Response(null, { status: 403 });
      if (url.hostname === "site.api.espn.com") return espn();
      throw new Error("Not an offline fixture");
    }));
    const { getFullSchedule, getScheduleCoverage } = await import("./api");
    const { GET } = await import("@/app/api/games/route");
    const req = () => new NextRequest("https://example.test/api/games?date=2026-12-15&tz=Asia%2FShanghai");
    const degraded = await (await GET(req())).json();
    expect(degraded).toMatchObject({ data: [], espn: { state: "ready" } });
    expect(schedule).toHaveBeenCalledTimes(1);

    await Promise.all(Array.from({ length: 10 }, () => getFullSchedule()));
    expect(schedule).toHaveBeenCalledTimes(1);
    vi.setSystemTime(clock + ttl + 1000);
    await getFullSchedule(); // stale-while-revalidate must not block the visitor
    await vi.waitFor(async () => expect(getScheduleCoverage(await getFullSchedule())).toEqual(coverage));
    expect(schedule).toHaveBeenCalledTimes(2);
    const callsBefore = espn.mock.calls.length;
    const recovered = await (await GET(req())).json();
    expect(recovered.data.map((game: { gameId: string }) => game.gameId)).toEqual([currentGame.gameId]);
    const card = renderToStaticMarkup(createElement(GameCard, { game: recovered.data[0] }));
    expect(card).toContain('href="/game/' + currentGame.gameId + '"');
    expect(recovered).not.toHaveProperty("espn");
    expect(espn).toHaveBeenCalledTimes(callsBefore);
  });

  it.each([200, 503])("does not trust the fetch time of an old projection from a different worker (HTTP %i)", async status => {
    const cdn = vi.fn(async () => official());
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? slim(oldDay, clock - ttl - 1000, status) : cdn()));
    const { getFullSchedule } = await import("./api");
    expect(archiveIds(await getFullSchedule())).toContain(currentGame.gameId);
    expect(cdn).toHaveBeenCalledTimes(1);
  });

  it.each(["missing clock", "future clock", "malformed rows", "HTTP 403"])("falls back to the original source for an unusable projection: %s", async failure => {
    const cdn = vi.fn(async () => official());
    const bad = () => failure === "missing clock" ? slim(oldDay, null)
      : failure === "future clock" ? slim(oldDay, clock + ttl)
      : failure === "malformed rows" ? slim({ ...oldDay, gameDate: "yesterday" })
      : slim(oldDay, clock, 403);
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim" ? bad() : cdn()));
    const { getFullSchedule } = await import("./api");
    expect(archiveIds(await getFullSchedule())).toContain(currentGame.gameId);
    expect(cdn).toHaveBeenCalledTimes(1);
  });

  it("keeps the old observation clock through separate stale responses, failures and concurrent readers", async () => {
    const slimReads = vi.fn().mockImplementation(async () => slim());
    const cdn = vi.fn().mockResolvedValueOnce(new Response(null, { status: 403 })).mockImplementation(async () => official());
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim" ? slimReads() : cdn()));
    const { getFullSchedule, getScheduleAge } = await import("./api");
    const initial = await getFullSchedule();
    expect(archiveIds(initial)).toEqual([oldGame.gameId]);
    expect(cdn).not.toHaveBeenCalled();

    vi.setSystemTime(clock + ttl + 1000);
    await Promise.all(Array.from({ length: 20 }, () => getFullSchedule()));
    await vi.waitFor(() => expect(cdn).toHaveBeenCalledTimes(1));
    await Promise.all(Array.from({ length: 20 }, () => getFullSchedule()));
    expect(getScheduleAge()).toBe(Date.now() - clock);
    expect(slimReads).toHaveBeenCalledTimes(2);
    expect(cdn).toHaveBeenCalledTimes(1);

    vi.setSystemTime(clock + 2 * ttl + 2000);
    await getFullSchedule();
    await vi.waitFor(async () => expect(archiveIds(await getFullSchedule())).toContain(currentGame.gameId));
    expect(slimReads).toHaveBeenCalledTimes(3);
    expect(cdn).toHaveBeenCalledTimes(2);
  });

  it("expires a fresh remote projection according to its original observation, not local load time", async () => {
    const cdn = vi.fn(async () => official());
    const stamp = clock - ttl + 120_000;
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? slim(oldDay, stamp) : cdn()));
    const { getFullSchedule } = await import("./api");
    expect(archiveIds(await getFullSchedule())).toEqual([oldGame.gameId]);
    expect(cdn).not.toHaveBeenCalled();

    vi.setSystemTime(clock + 120_001);
    expect(archiveIds(await getFullSchedule())).toEqual([oldGame.gameId]);
    await vi.waitFor(async () => expect(archiveIds(await getFullSchedule())).toContain(currentGame.gameId));
    expect(cdn).toHaveBeenCalledTimes(1);
  });

  it("keeps a bounded stale projection readable if the original source is still down", async () => {
    const cdn = vi.fn(async () => new Response(null, { status: 403 }));
    const stamp = clock - ttl - 1000;
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? slim(oldDay, stamp, 503) : cdn()));
    const { getFullSchedule, getCachedScheduleFeed } = await import("./api");
    expect(archiveIds(await getFullSchedule())).toEqual([oldGame.gameId]);
    expect((await getCachedScheduleFeed()).observedAt).toBe(stamp);
    expect(cdn).toHaveBeenCalledTimes(1);
  });

  it("rejects a projection body that completes after its timeout and uses the real-source fallback", async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    let complete!: (value: unknown) => void;
    const body = new Promise(resolve => { complete = resolve; });
    const cdn = vi.fn(async () => official());
    const response = slim();
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? { ok: response.ok, status: response.status, headers: response.headers, json: () => body }
      : cdn()));
    const { getFullSchedule } = await import("./api");
    const pending = getFullSchedule();
    controller.abort(new DOMException("Test deadline", "TimeoutError"));
    complete(await response.json());
    expect(archiveIds(await pending)).toContain(currentGame.gameId);
    expect(cdn).toHaveBeenCalledTimes(1);
  });

  it.each(["cold expired projection", "expired local observation"])("does not declare an empty day from a %s", async mode => {
    const emptyDay = { gameDate: "12/15/2026 00:00:00", games: [] };
    const days = [currentDay, emptyDay];
    const espn = vi.fn(async () => Response.json({ events: [] }));
    const raw = vi.fn().mockImplementation(async () => new Response(null, { status: 403 }));
    if (mode === "expired local observation") {
      raw.mockResolvedValueOnce(Response.json({ leagueSchedule: { seasonYear: coverage.season, gameDates: days } }));
    }
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return mode === "cold expired projection"
        ? Response.json({ ...scheduleProjection, seasonYear: "2026", coverage, dates: days },
          { status: 503, headers: { [observationHeader]: String(clock - ttl - 1000) } })
        : new Response(null, { status: 503 });
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return raw();
      if (url.pathname.endsWith("/todaysScoreboard_00.json")) return new Response(null, { status: 403 });
      if (url.hostname === "site.api.espn.com") return espn();
      throw new Error("Not an offline fixture");
    }));
    const { getScheduleCoverage, getFullSchedule } = await import("./api");
    const { GET } = await import("@/app/api/games/route");
    const req = () => new NextRequest("https://example.test/api/games?date=2026-12-15&tz=America%2FNew_York");
    if (mode === "expired local observation") {
      const initiallyKnown = await GET(req());
      expect(await initiallyKnown.json()).not.toHaveProperty("espn");
      expect(espn).not.toHaveBeenCalled();
      vi.setSystemTime(clock + ttl + 1000);
    }
    expect(await (await GET(req())).json()).toMatchObject({ data: [], espn: { state: "ready" } });
    expect(espn).toHaveBeenCalledTimes(1);
    const readable = await getFullSchedule();
    expect(archiveIds(readable)).toContain(currentGame.gameId);
    expect(getScheduleCoverage(readable)).toBeNull();
  });

  it("preserves the canonical game at a UTC +00:00 tipoff without asserting whole-season coverage", async () => {
    const utc = "2026-12-15T00:00:00+00:00";
    const offsetGame = { ...currentGame, gameDateTimeUTC: utc };
    const espn = vi.fn(async () => Response.json({ events: [] }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return new Response(null, { status: 503 });
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return official({ ...currentDay, games: [offsetGame] });
      if (url.pathname.endsWith("/todaysScoreboard_00.json")) return new Response(null, { status: 403 });
      if (url.hostname === "site.api.espn.com") return espn();
      throw new Error("Not an offline fixture");
    }));
    const { GET } = await import("@/app/api/games/route");
    const { getFullSchedule, getScheduleCoverage, getCachedScheduleFeed } = await import("./api");
    const result = await (await GET(new NextRequest("https://example.test/api/games?date=2026-12-15&tz=Asia%2FShanghai"))).json();
    expect(result.data[0]).toMatchObject(offsetGame);
    expect(espn).not.toHaveBeenCalled();
    expect(getScheduleCoverage(await getFullSchedule())).toBeNull();
    expect((await getCachedScheduleFeed()).observedAt).toBeNull();
  });

  it("keeps only readable, non-live rows from a matching projection with no clock if the source fails", async () => {
    const liveGame = { ...oldGame, gameStatus: 2, gameStatusText: "Q3 1:22" };
    const invalidGame = { ...currentGame, gameId: "0022600241", gameCode: "20261214/NYKDET" };
    const cdn = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      if (new URL(input).pathname !== "/api/schedule-slim") return cdn();
      return Response.json({ ...scheduleProjection, seasonYear: "2026", coverage, dates: [
        { ...currentDay, games: [currentGame, invalidGame] }, { ...oldDay, games: [liveGame] },
        { gameDate: "12/15/2026 00:00:00", games: [] },
      ] });
    }));
    const { getFullSchedule, getScheduleCoverage, getCachedScheduleFeed } = await import("./api");
    const visible = await getFullSchedule();
    expect(archiveIds(visible)).toContain(currentGame.gameId);
    expect(archiveIds(visible)).not.toContain(liveGame.gameId);
    expect(archiveIds(visible)).not.toContain(invalidGame.gameId);
    expect(visible.some(day => day.gameDate === "12/15/2026 00:00:00")).toBe(false);
    expect(getScheduleCoverage(visible)).toBeNull();
    expect((await getCachedScheduleFeed()).observedAt).toBeNull();
    // A missing observation never acquires a time from local clock movement.
    vi.setSystemTime(clock - 90_000);
    expect(archiveIds(await getFullSchedule())).not.toContain(liveGame.gameId);
    vi.setSystemTime(clock + 90_000);
    expect(archiveIds(await getFullSchedule())).not.toContain(liveGame.gameId);
    expect(cdn).toHaveBeenCalledTimes(1);
  });

  it.each(["expired 503", "expired 200", "expired in-memory"])("keeps %s live rows out of the current slate until a fresh source recovers", async mode => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 5:17", homeTeam: { ...currentGame.homeTeam, score: 42 }, awayTeam: { ...currentGame.awayTeam, score: 38 } };
    const day = { ...currentDay, games: [live] };
    const independentFinal = { ...oldGame, gameStatus: 3, gameStatusText: "Final" };
    const days = [{ ...oldDay, games: [independentFinal] }, day];
    const eventId = "401000006";
    const event = {
      id: eventId, date: live.gameDateTimeUTC, season: { year: 2027, type: 2 },
      status: { type: { name: "STATUS_IN_PROGRESS", state: "in", completed: false, shortDetail: "Q3" } },
      competitions: [{ id: eventId, competitors: [
        { id: "29", homeAway: "away", score: "65", team: { id: "29", displayName: "Memphis Grizzlies", abbreviation: "MEM" } },
        { id: "8", homeAway: "home", score: "68", team: { id: "8", displayName: "Detroit Pistons", abbreviation: "DET" } },
      ] }],
    };
    const espn = vi.fn((day: string | null) => Response.json({ events: day === "20261214" ? [event] : [] }));
    let recovery = false;
    const raw = vi.fn().mockImplementation(async () => new Response(null, { status: 403 }));
    if (mode === "expired in-memory") {
      raw.mockResolvedValueOnce(Response.json({ leagueSchedule: { seasonYear: coverage.season, gameDates: days } }));
    }
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return mode === "expired in-memory"
        ? new Response(null, { status: 503 })
        : Response.json({ ...scheduleProjection, seasonYear: "2026", coverage, dates: days }, {
          status: mode === "expired 503" ? 503 : 200,
          headers: { [observationHeader]: String(clock - ttl - 1000) },
        });
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return raw();
      if (url.pathname.endsWith("/todaysScoreboard_00.json")) return recovery ? Response.json({
        scoreboard: { gameDate: "2026-12-15", games: [{
          ...live, gameStatusText: "Q3 4:45", gameTimeUTC: live.gameDateTimeUTC,
          homeTeam: { ...live.homeTeam, score: 75 }, awayTeam: { ...live.awayTeam, score: 72 },
        }] },
      }) : new Response(null, { status: 403 });
      if (url.hostname === "site.api.espn.com") return espn(url.searchParams.get("dates"));
      throw new Error("Not an offline fixture");
    }));
    const { getFullSchedule, getScheduleCoverage, getWithheldScheduleLiveGames } = await import("./api");
    const { GET } = await import("@/app/api/games/route");
    const req = () => new NextRequest("https://example.test/api/games?date=2026-12-15&tz=Asia%2FShanghai");
    if (mode === "expired in-memory") {
      const first = await (await GET(req())).json();
      expect(first.data[0]).toMatchObject({ gameId: live.gameId, gameStatus: 2, homeTeam: { score: 42 } });
      expect(first).not.toHaveProperty("espn");
      vi.setSystemTime(clock + ttl + 1000);
    }
    const fallback = await GET(req());
    expect(fallback.status).toBe(200);
    const rawFallback = await fallback.json();
    expect(rawFallback).toMatchObject({ data: [], espn: { state: "ready", games: [{ source: "espn", eventId, status: "live", home: { score: 68 } }] } });
    expect(rawFallback.espn.games[0]).not.toHaveProperty("gameId");
    expect(fallback.headers.get("Cache-Control")).toBe("public, s-maxage=30, stale-while-revalidate=120");
    const readable = await getFullSchedule();
    expect(archiveIds(readable)).toContain(independentFinal.gameId);
    expect(archiveIds(readable)).not.toContain(live.gameId);
    expect(getScheduleCoverage(readable)).toBeNull();
    expect(getWithheldScheduleLiveGames(readable)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(await getFullSchedule()).toBe(readable);

    recovery = true;
    const espnCalls = espn.mock.calls.length;
    const restored = await (await GET(req())).json();
    expect(restored.data[0]).toMatchObject({ gameId: live.gameId, gameStatus: 2, homeTeam: { score: 75 }, awayTeam: { score: 72 } });
    expect(restored).not.toHaveProperty("espn");
    expect(espn).toHaveBeenCalledTimes(espnCalls);
  });

  it("keeps a mixed day's reliable NBA finals and tipoffs, but not its expired live scores or an assertion of full coverage", async () => {
    const stale = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 8:50", homeTeam: { ...currentGame.homeTeam, score: 42 } };
    const final = { ...currentGame, gameId: "0022600241", gameStatus: 3, gameStatusText: "Final", gameDateTimeUTC: "2026-12-15T01:00:00Z" };
    const scheduled = { ...currentGame, gameId: "0022600242", gameStatus: 1, gameStatusText: "Scheduled",
      gameDateTimeUTC: "2026-12-15T05:00:00Z", homeTeam: { ...currentGame.homeTeam, score: 0 }, awayTeam: { ...currentGame.awayTeam, score: 0 } };
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      if (new URL(input).pathname === "/api/schedule-slim") {
        return slim({ ...currentDay, games: [stale, final, scheduled] }, clock - ttl - 1000, 503);
      }
      return new Response(null, { status: 403 });
    }));
    const { GET } = await import("@/app/api/games/route");
    const { getFullSchedule, getScheduleCoverage, getWithheldScheduleLiveGames } = await import("./api");
    const result = await (await GET(new NextRequest("https://example.test/api/games?date=2026-12-15&tz=Asia%2FShanghai"))).json();
    expect(result.data.map((game: { gameId: string; gameStatus: number }) => [game.gameId, game.gameStatus])).toEqual([
      [final.gameId, 3], [scheduled.gameId, 1],
    ]);
    const readable = await getFullSchedule();
    expect(getScheduleCoverage(readable)).toBeNull();
    expect(getWithheldScheduleLiveGames(readable)).toEqual([{ gameId: stale.gameId, gameDateTimeUTC: stale.gameDateTimeUTC }]);
  });

  it("restores an independently saved official final shadowed by the same NBA ID's stale live row", async () => {
    const { OFFICIAL_RECOVERY_SCHEDULE_URL, projectOfficialRecoverySchedule } = await import("./recovery-official-schedule");
    const observedAt = new Date(clock - 1000).toISOString();
    const source = { url: OFFICIAL_RECOVERY_SCHEDULE_URL, sha256: "1".repeat(64), observedAt } as const;
    const archived = projectOfficialRecoverySchedule(
      { leagueSchedule: { seasonYear: coverage.season, gameDates: [currentDay] } },
      { expectedSeason: coverage.season, now: observedAt, source },
    );
    if (archived.status !== "ready") throw new Error("Invalid independently observed fixture");
    vi.doMock("@/data/observed-final-games.json", () => ({ default: {
      [currentGame.gameId]: { version: 1, game: archived.games[0], source },
    } }));
    try {
      const stale = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 8:50",
        homeTeam: { ...currentGame.homeTeam, score: 42 }, awayTeam: { ...currentGame.awayTeam, score: 38 } };
      vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
        if (new URL(input).pathname === "/api/schedule-slim") {
          return slim({ ...currentDay, games: [stale] }, clock - ttl - 1000, 503);
        }
        return new Response(null, { status: 403 });
      }));
      const { GET } = await import("@/app/api/games/route");
      const { getWithheldScheduleLiveGames, getFullSchedule } = await import("./api");
      const result = await (await GET(new NextRequest("https://example.test/api/games?date=2026-12-15&tz=Asia%2FShanghai"))).json();
      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({
        gameId: currentGame.gameId, gameStatus: 3, gameStatusText: "Final",
        homeTeam: { score: 126 }, awayTeam: { score: 110 },
      });
      expect(getWithheldScheduleLiveGames(await getFullSchedule())).toEqual([]);
    } finally {
      vi.doUnmock("@/data/observed-final-games.json");
    }
  });

  it("does not declassify a newly observed, readable +00:00 live game merely because full coverage is unknown", async () => {
    const live = { ...currentGame, gameDateTimeUTC: "2026-12-15T00:00:00+00:00", gameStatus: 2, gameStatusText: "Q2 5:17" };
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return official({ ...currentDay, games: [live] });
      return new Response(null, { status: 403 });
    }));
    const { getFullSchedule, getScheduleCoverage } = await import("./api");
    const { GET } = await import("@/app/api/games/route");
    const result = await (await GET(new NextRequest("https://example.test/api/games?date=2026-12-15&tz=Asia%2FShanghai"))).json();
    expect(result.data[0]).toMatchObject(live);
    expect(result).not.toHaveProperty("espn");
    expect(getScheduleCoverage(await getFullSchedule())).toBeNull();
  });

  it.each(["canonical", "readable UTC offset"])("reevaluates %s live visibility whenever the clock crosses its observation boundary", async source => {
    const live = {
      ...currentGame, gameStatus: 2, gameStatusText: "Q2 5:17",
      gameDateTimeUTC: source === "canonical" ? currentGame.gameDateTimeUTC : "2026-12-15T00:00:00+00:00",
    };
    const cdn = vi.fn()
      .mockResolvedValueOnce(official({ ...currentDay, games: [live] }))
      .mockImplementation(async () => new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? new Response(null, { status: 503 }) : cdn()));
    const { getFullSchedule, getWithheldScheduleLiveGames } = await import("./api");

    expect(archiveIds(await getFullSchedule())).toContain(live.gameId);
    for (const [delta, visible] of [
      [-90_000, false], [-1, false], [0, true], [1, true],
      [-2_000, false], [-1, false], [0, true], [ttl - 1, true], [ttl, false], [ttl + 1, false],
    ] as const) {
      vi.setSystemTime(clock + delta);
      const dates = await getFullSchedule();
      expect(archiveIds(dates).includes(live.gameId), String(delta)).toBe(visible);
      expect(getWithheldScheduleLiveGames(dates).some(game => game.gameId === live.gameId), String(delta)).toBe(!visible);
    }
    expect(cdn.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("does not let an older request overwrite a newer validated raw observation", async () => {
    let release!: (response: Response) => void;
    const old = new Promise<Response>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn()
      .mockReturnValueOnce(old)
      .mockImplementationOnce(async () => official()));
    const { getRawScheduleDates, getFullSchedule } = await import("./api");
    const pending = getRawScheduleDates();
    vi.setSystemTime(clock + 100);
    const newest = await getRawScheduleDates();
    vi.setSystemTime(clock + 1000);
    release(official(oldDay));
    expect((await pending).dates).toBe(newest.dates);
    expect(await getFullSchedule()).toBe(newest.dates);
  });
});
