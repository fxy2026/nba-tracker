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
  vi.doUnmock("@/data/observed-final-games.json");
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("schedule source recovery", () => {
  it.each(["canonical", "partial", "only rejected"] as const)(
    "never relays rejected score bytes, including a cold consumer of a %s projection", async (kind) => {
      const partial = kind === "partial";
      const reportedAt = Date.parse("2026-12-15T00:00:01Z");
      const early = { ...currentGame, gameDateTimeUTC: currentGame.gameDateTimeUTC.replace(/Z$/, partial ? "+00:00" : "Z"),
        homeTeam: { ...currentGame.homeTeam, score: 66 }, awayTeam: { ...currentGame.awayTeam, score: 61 } };
      const prior = { ...oldDay, games: [{ ...oldGame, gameDateTimeUTC: oldGame.gameDateTimeUTC.replace(/Z$/, partial ? "+00:00" : "Z") }] };
      const unrelatedEmpty = { gameDate: "12/16/2026 00:00:00", games: [] };
      const raw = vi.fn(async (input: string | URL) => {
        expect(new URL(input).pathname).toMatch(/scheduleLeagueV2[.]json$/);
        return Response.json({ leagueSchedule: { seasonYear: coverage.season, gameDates: [
          { ...currentDay, games: [early] }, { ...currentDay, games: [] }, unrelatedEmpty,
          ...(kind === "only rejected" ? [] : [prior]),
        ] } }, { headers: { Date: new Date(reportedAt).toUTCString(), Age: String((clock - reportedAt) / 1000) } });
      });
      vi.stubGlobal("fetch", raw);
      const { GET } = await import("@/app/api/schedule-slim/route");
      const relay = await GET(new Request("https://example.test/api/schedule-slim"));
      expect(relay.status).toBe(partial ? 503 : 200);
      expect(relay.headers.get(observationHeader)).toBe(partial ? null : String(clock));
      const serialized = await relay.text();
      const wire = JSON.parse(serialized);
      expect(archiveIds(wire.dates)).not.toContain(early.gameId);
      expect(wire.prematureFinalGames).toEqual([{ gameId: early.gameId, gameDateTimeUTC: early.gameDateTimeUTC,
        homeTeamId: early.homeTeam.teamId, awayTeamId: early.awayTeam.teamId, gameDate: currentDay.gameDate }]);
      expect(wire.dates).not.toContainEqual({ ...currentDay, games: [] });
      if (!partial) expect(wire.dates).toContainEqual(unrelatedEmpty);
      expect(raw).toHaveBeenCalledTimes(1);

      vi.resetModules();
      const transport = vi.fn(async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname === "/api/schedule-slim") return new Response(serialized, { status: relay.status, headers: relay.headers });
        if (url.pathname.endsWith("/scheduleLeagueV2.json")) return new Response(null, { status: 403 });
        throw new Error("Unexpected offline fixture request");
      });
      vi.stubGlobal("fetch", transport);
      const { getFullSchedule, getScheduleCoverage, getWithheldScheduleLiveGames, getWithheldScheduleFinals } = await import("./api");
      const { matchesWithheldScheduleLiveGame } = await import("./scoreboard-evidence");
      const view = await getFullSchedule();
      expect(archiveIds(view)).not.toContain(early.gameId);
      expect(view).not.toContainEqual({ ...currentDay, games: [] });
      if (!partial) expect(view).toContainEqual(unrelatedEmpty);
      if (kind !== "only rejected") expect(archiveIds(view)).toContain(oldGame.gameId);
      expect(getScheduleCoverage(view)).toEqual(partial ? null : coverage);
      expect(getWithheldScheduleLiveGames(view)).toEqual([]);
      const withheld = getWithheldScheduleFinals(view).find(row => row.gameId === early.gameId)!;
      expect(withheld).toEqual({ gameId: early.gameId, gameDateTimeUTC: early.gameDateTimeUTC });
      expect(Object.isFrozen(withheld)).toBe(true);
      const team = { teamSlug: "", wins: 0, losses: 0, seed: 0 };
      const game = { ...early, gameTimeUTC: currentGame.gameDateTimeUTC, gameEt: "2026-12-14T19:00:00",
        homeTeam: { ...early.homeTeam, ...team }, awayTeam: { ...early.awayTeam, ...team } };
      expect(matchesWithheldScheduleLiveGame(withheld, game)).toBe(true);
      expect(matchesWithheldScheduleLiveGame(withheld, { ...game, homeTeam: game.awayTeam, awayTeam: game.homeTeam })).toBe(false);
      expect(transport).toHaveBeenCalledTimes(partial ? 2 : 1);
    },
  );

  it("restores only the independently saved outcome instead of a rejected same-game final", async () => {
    const { OFFICIAL_RECOVERY_SCHEDULE_URL, projectOfficialRecoverySchedule } = await import("./recovery-official-schedule");
    const source = { url: OFFICIAL_RECOVERY_SCHEDULE_URL, sha256: "8".repeat(64), observedAt: new Date(clock).toISOString() } as const;
    const saved = projectOfficialRecoverySchedule({ leagueSchedule: { seasonYear: coverage.season, gameDates: [currentDay] } },
      { expectedSeason: "2026-27", now: source.observedAt, source });
    expect(saved.status).toBe("ready");
    if (saved.status !== "ready") throw new Error("Invalid independently recorded outcome fixture");
    vi.doMock("@/data/observed-final-games.json", () => ({ default: { [currentGame.gameId]: { version: 1, source, game: saved.games[0] } } }));
    const untrusted = { ...currentGame, homeTeam: { ...currentGame.homeTeam, score: 44 },
      awayTeam: { ...currentGame.awayTeam, score: 43 }, pointsLeaders: [{ personId: 1, firstName: "Not captured" }] };
    const check = (dates: Array<{ games: Array<{ gameId: string; homeTeam: { score: number }; awayTeam: { score: number }}> }>) => {
      const rows = dates.flatMap(day => day.games).filter(row => row.gameId === currentGame.gameId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ homeTeam: { score: 126 }, awayTeam: { score: 110 } });
      expect(rows[0]).not.toHaveProperty("pointsLeaders");
    };
    const raw = vi.fn(async () => Response.json({ leagueSchedule: { seasonYear: coverage.season,
      gameDates: [{ ...currentDay, games: [untrusted] }, oldDay] } }, { headers: { Date: new Date(Date.parse(currentGame.gameDateTimeUTC) + 1000).toUTCString() } }));
    vi.stubGlobal("fetch", raw);
    const { GET } = await import("@/app/api/schedule-slim/route");
    const response = await GET(new Request("https://example.test/api/schedule-slim"));
    const serialized = await response.text();
    check(JSON.parse(serialized).dates);
    expect(serialized).not.toContain("Not captured");
    vi.resetModules();
    const cold = vi.fn(async (input: string | URL) => {
      expect(new URL(input).pathname).toBe("/api/schedule-slim");
      return new Response(serialized, { status: response.status, headers: response.headers });
    });
    vi.stubGlobal("fetch", cold);
    const { getFullSchedule, getWithheldScheduleFinals, getWithheldScheduleLiveGames } = await import("./api");
    const view = await getFullSchedule();
    check(view);
    expect(getWithheldScheduleFinals(view)).toEqual([{ gameId: currentGame.gameId, gameDateTimeUTC: currentGame.gameDateTimeUTC }]);
    expect(getWithheldScheduleLiveGames(view)).toEqual([]);
    expect(raw).toHaveBeenCalledTimes(1);
    expect(cold).toHaveBeenCalledTimes(1);
  });

  it("does not clear double-overtime evidence when a later relay omits the periods", async () => {
    const tipoff = Date.parse(currentGame.gameDateTimeUTC);
    const periods = (points: number[]) => points.map((score, i) =>
      ({ period: i + 1, periodType: i < 4 ? "REGULAR" : "OVERTIME", score }));
    const initial = { ...currentGame, gameStatusText: "Final/2OT",
      homeTeam: { ...currentGame.homeTeam, periods: periods([25, 25, 25, 25, 8, 18]) },
      awayTeam: { ...currentGame.awayTeam, periods: periods([19, 21, 30, 30, 8, 2]) } };
    const origin = [49 * 60, 58 * 60 - 1, 58 * 60];
    const raw = vi.fn(async (url: string | URL) => {
      expect(new URL(url).pathname).toMatch(/scheduleLeagueV2[.]json$/);
      const seconds = origin.shift()!;
      const row = seconds === 49 * 60 ? initial : currentGame;
      return Response.json({ leagueSchedule: { seasonYear: coverage.season, gameDates: [{ ...currentDay, games: [row] }] } },
        { headers: { Date: new Date(tipoff + seconds * 1_000).toUTCString() } });
    });
    vi.stubGlobal("fetch", raw);
    const { getRawScheduleDates } = await import("./api");
    for (const elapsed of [0, 1_000]) {
      vi.setSystemTime(clock + elapsed);
      const feed = await getRawScheduleDates();
      expect(archiveIds(feed.dates)).not.toContain(currentGame.gameId);
      expect(feed.prematureFinalGames).toMatchObject([{ gameId: currentGame.gameId, overtimeCount: 2 }]);
    }
    vi.setSystemTime(clock + 2_000);
    const confirmed = await getRawScheduleDates();
    expect(archiveIds(confirmed.dates)).toContain(currentGame.gameId);
    expect(confirmed).not.toHaveProperty("prematureFinalGames");
    expect(raw).toHaveBeenCalledTimes(3);
  });

  it.each(["before tipoff", "team mismatch", "at tipoff"])("requires a valid clock and team on each schedule LIVE row (%s)", async reason => {
    const observed = clock - 5_000;
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q1 12:00", gameCode: "20261215/MEMDET",
      gameDateTimeUTC: new Date(reason === "before tipoff" ? observed + 2_000 : observed).toISOString(),
      homeTeam: { ...currentGame.homeTeam, teamTricode: reason === "team mismatch" ? "NYK" : "DET", score: 0 },
      awayTeam: { ...currentGame.awayTeam, score: 0 } };
    const sibling = { ...live, gameId: "0022600998", gameCode: "20261215/LALBOS", gameStatusText: "Q1 11:20",
      gameDateTimeUTC: new Date(observed - 5 * 60_000).toISOString(),
      homeTeam: { ...live.homeTeam, teamId: 1610612738, teamTricode: "BOS", score: 2 },
      awayTeam: { ...live.awayTeam, teamId: 1610612747, teamTricode: "LAL" } };
    const raw = vi.fn(async (url: string | URL) => {
      expect(new URL(url).pathname).toMatch(/scheduleLeagueV2[.]json$/);
      return Response.json({ leagueSchedule: { seasonYear: coverage.season,
        gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [live, sibling] }] } },
        { headers: { Date: new Date(observed).toUTCString() } });
    });
    vi.stubGlobal("fetch", raw);
    const { getRawScheduleDates, getFullSchedule, getScheduleLiveObservedAt, getWithheldScheduleLiveGames } = await import("./api");
    const feed = await getRawScheduleDates();
    const view = await getFullSchedule();
    const original = feed.dates.flatMap(day => day.games).find(game => game.gameId === live.gameId)!;
    expect(getScheduleLiveObservedAt(original)).toBe(reason === "at tipoff" ? observed : null);
    expect(archiveIds(view)).toContain(sibling.gameId);
    if (reason === "at tipoff") {
      expect(archiveIds(view)).toContain(live.gameId);
      expect(getWithheldScheduleLiveGames(view)).toEqual([]);
    } else {
      expect(archiveIds(view)).not.toContain(live.gameId);
      expect(getWithheldScheduleLiveGames(view)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    }
    expect(raw).toHaveBeenCalledTimes(1);
  });

  it("honors legacy negative IDs while reprojecting without the rejected row", async () => {
    const initial = slim(currentDay);
    const input = { ...await initial.json(), prematureFinalIds: [currentGame.gameId] };
    const calls = vi.fn(async (url: string | URL) => {
      expect(new URL(url).pathname).toBe("/api/schedule-slim");
      return Response.json(input, { headers: initial.headers });
    });
    vi.stubGlobal("fetch", calls);
    const { getCachedScheduleFeed, getFullSchedule, getWithheldScheduleFinals } = await import("./api");
    const view = await getFullSchedule();
    expect(archiveIds(view)).not.toContain(currentGame.gameId);
    expect(getWithheldScheduleFinals(view)).toMatchObject([{ gameId: currentGame.gameId, gameDateTimeUTC: currentGame.gameDateTimeUTC }]);
    const feed = await getCachedScheduleFeed();
    expect(archiveIds(feed.dates)).not.toContain(currentGame.gameId);
    expect(feed).not.toHaveProperty("prematureFinalIds");
    expect(feed.prematureFinalGames).toHaveLength(1);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("only a proven later origin clears a rejected raw final (partial=%s)", async partial => {
    const tipoff = Date.parse(currentGame.gameDateTimeUTC);
    const early = { ...currentGame, gameDateTimeUTC: currentGame.gameDateTimeUTC.replace(/Z$/, partial ? "+00:00" : "Z"),
      homeTeam: { ...currentGame.homeTeam, score: 45 }, awayTeam: { ...currentGame.awayTeam, score: 43 } };
    const later = { ...early, homeTeam: currentGame.homeTeam, awayTeam: currentGame.awayTeam };
    const payload = (row: typeof early, origin?: number) => Response.json({ leagueSchedule: {
      seasonYear: coverage.season, gameDates: [{ ...currentDay, games: [row] }],
    } }, { headers: origin === undefined ? {} : { Date: new Date(origin).toUTCString() } });
    const raw = vi.fn()
      .mockImplementationOnce(async () => payload(early, tipoff + 1_000))
      .mockImplementationOnce(async () => payload(early))
      .mockImplementationOnce(async () => payload(later, clock + 2_000));
    const transport = vi.fn(async (input: string | URL) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return new Response(null, { status: 503 });
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return raw();
      throw new Error("Unexpected offline fixture request");
    });
    vi.stubGlobal("fetch", transport);
    const { getFullSchedule, getRawScheduleDates, getCachedScheduleFeed, getWithheldScheduleFinals } = await import("./api");
    const view = await getFullSchedule();
    expect(archiveIds(view)).not.toContain(early.gameId);
    expect(getWithheldScheduleFinals(view)).toHaveLength(1);
    vi.setSystemTime(clock + 1_000);
    expect(archiveIds((await getRawScheduleDates()).dates)).not.toContain(early.gameId);
    expect(getWithheldScheduleFinals(await getFullSchedule())).toHaveLength(1);
    vi.setSystemTime(clock + 2_000);
    const replacement = await getRawScheduleDates();
    expect(replacement.dates.flatMap(day => day.games).find(game => game.gameId === early.gameId)).toMatchObject({
      gameStatus: 3, homeTeam: { score: 126 }, awayTeam: { score: 110 },
    });
    expect(getWithheldScheduleFinals(await getFullSchedule())).toEqual([]);
    expect(await getCachedScheduleFeed()).not.toHaveProperty("prematureFinalGames");
    expect(raw).toHaveBeenCalledTimes(3);
    expect(transport).toHaveBeenCalledTimes(4);
  });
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
    const recoveredObservation = mode === "expired in-memory" ? clock + ttl + 1000 : clock;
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
      }, {headers:{Date:new Date(recoveredObservation).toUTCString(),Age:"0"}}) : new Response(null, { status: 403 });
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
    expect(rawFallback.retryLive).toBe(true);
    expect(fallback.headers.get("Cache-Control")).toBe("no-store");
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
    expect(restored.liveObservations).toEqual({[live.gameId]:{source:"scoreboard",observedAt:recoveredObservation}});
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

  it.each([
    ["expired 503", clock - ttl - 1000, 503], ["season-fresh 200 at the live deadline", clock - 30_000, 200],
  ] as const)("restores an independently saved official final shadowed by a stale live row (%s)", async (_, stamp, code) => {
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
          return slim({ ...currentDay, games: [stale] }, stamp, code);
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
      [-2_000, false], [-1, false], [0, true], [29_999, true], [30_000, false], [30_001, false],
      [31 * 60_000, false], [ttl - 1, false], [ttl, false], [ttl + 1, false],
    ] as const) {
      vi.setSystemTime(clock + delta);
      const dates = await getFullSchedule();
      expect(archiveIds(dates).includes(live.gameId), String(delta)).toBe(visible);
      expect(getWithheldScheduleLiveGames(dates).some(game => game.gameId === live.gameId), String(delta)).toBe(!visible);
    }
    expect(cdn.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it.each(["warm raw", "cold slim 200"])("expires a %s live score at 30s across ET midnight but keeps the explicit empty next day", async source => {
    const observedAt = Date.parse("2026-12-15T04:59:30Z");
    const live = { ...currentGame, gameDateTimeUTC: "2026-12-15T04:15:00Z",
      gameStatus: 2, gameStatusText: "Q2 4:48",
      homeTeam: { ...currentGame.homeTeam, score: 41 }, awayTeam: { ...currentGame.awayTeam, score: 39 } };
    const emptyDay = { gameDate: "12/15/2026 00:00:00", games: [] };
    const days = [oldDay, { ...currentDay, games: [live] }, emptyDay];
    const raw = vi.fn(async () => Response.json({ leagueSchedule: { seasonYear: coverage.season, gameDates: days } }));
    const espn = vi.fn(async () => new Response(null, { status: 403 }));
    const slimRead = vi.fn(async () => source === "warm raw" ? new Response(null, { status: 503 }) : Response.json(
      { ...scheduleProjection, seasonYear: "2026", coverage, dates: days },
      { headers: { [observationHeader]: String(observedAt) } },
    ));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return slimRead();
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return raw();
      if (url.pathname.endsWith("/todaysScoreboard_00.json")) return new Response(null, { status: 403 });
      if (url.hostname === "site.api.espn.com") return espn();
      throw new Error("Not an offline fixture");
    }));
    const { getCachedScheduleFeed, getFullSchedule, getScheduleCoverage, getWithheldScheduleLiveGames } = await import("./api");
    const { getScheduleDayView } = await import("./schedule-navigation");
    const { GET } = await import("@/app/api/games/route");
    vi.setSystemTime(observedAt);
    if (source === "warm raw") await getFullSchedule();
    const selected = [["2026-12-14", "America/New_York"], ["2026-12-15", "Asia/Singapore"]] as const;

    vi.setSystemTime(observedAt + 29_999);
    const before = await getFullSchedule();
    for (const [date, tz] of selected) {
      expect(getScheduleDayView(before, date, tz).games).toEqual([expect.objectContaining(live)]);
    }
    expect(getWithheldScheduleLiveGames(before)).toEqual([]);

    vi.setSystemTime(observedAt + 30_000);
    const expired = await getFullSchedule();
    for (const [date, tz] of selected) expect(getScheduleDayView(expired, date, tz).games).toEqual([]);
    expect(archiveIds(expired)).toContain(oldGame.gameId);
    expect(expired).not.toContainEqual({ ...currentDay, games: [] });
    expect(expired).toContainEqual(emptyDay);
    expect(getScheduleCoverage(expired)).toEqual(coverage);
    expect(getWithheldScheduleLiveGames(expired)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(Object.isFrozen(getWithheldScheduleLiveGames(expired)[0])).toBe(true);

    for (const elapsed of [30_001, 31 * 60_000, ttl - 1]) {
      vi.setSystemTime(observedAt + elapsed);
      expect(await getFullSchedule()).toBe(expired);
      expect((await getCachedScheduleFeed()).observedAt).toBe(observedAt);
    }
    expect((await GET(new NextRequest("https://example.test/api/games?date=2026-12-15&tz=America%2FNew_York"))).status).toBe(200);
    expect(espn).not.toHaveBeenCalled();
    expect(slimRead).toHaveBeenCalledTimes(1);
    expect(raw).toHaveBeenCalledTimes(source === "warm raw" ? 1 : 0);
  });

  it.each(["same date", "same ET tipoff day"])("does not treat a contradictory empty schedule row on the %s as evidence of no games", async shape => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q3 1:42" };
    const explicitEmpty = { ...currentDay, games: [] };
    const listed = { ...currentDay, games: [live],
      ...(shape === "same ET tipoff day" ? { gameDate: "12/15/2026 00:00:00" } : {}) };
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      if (new URL(input).pathname !== "/api/schedule-slim") throw new Error("Unexpected raw download");
      return Response.json({ ...scheduleProjection, seasonYear: "2026", coverage, dates: [explicitEmpty, listed] },
        { headers: { [observationHeader]: String(clock - 30_000) } });
    }));
    const { getFullSchedule, getWithheldScheduleLiveGames } = await import("./api");
    const visible = await getFullSchedule();
    expect(visible).not.toContainEqual(explicitEmpty);
    expect(archiveIds(visible)).not.toContain(live.gameId);
    expect(getWithheldScheduleLiveGames(visible)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
  });

  it("does not renew an old remote live observation when its HTTP 200 body finishes loading", async () => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 7:29" };
    const requested = vi.fn(async (input: URL | string) => {
      if (new URL(input).pathname !== "/api/schedule-slim") throw new Error("Unexpected raw download");
      const response = slim({ ...currentDay, games: [live] });
      return { ok: response.ok, status: response.status, headers: response.headers, json: async () => {
        vi.setSystemTime(clock + 30_000);
        return response.json();
      } };
    });
    vi.stubGlobal("fetch", requested);
    const { getFullSchedule, getCachedScheduleFeed, getWithheldScheduleLiveGames } = await import("./api");
    const visible = await getFullSchedule();
    expect(archiveIds(visible)).not.toContain(live.gameId);
    expect(getWithheldScheduleLiveGames(visible)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect((await getCachedScheduleFeed()).observedAt).toBe(clock);
    expect(requested).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no clock", null, 200], ["future clock", clock + 1, 200], ["mislabelled fresh 503", clock, 503],
  ] as const)("does not give live visibility to a projection with %s", async (_, stamp, code) => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 7:29" };
    const raw = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? slim({ ...currentDay, games: [live] }, stamp, code) : raw()));
    const { getFullSchedule, getCachedScheduleFeed } = await import("./api");
    expect(archiveIds(await getFullSchedule())).not.toContain(live.gameId);
    vi.setSystemTime(clock + 1);
    expect(archiveIds(await getFullSchedule())).not.toContain(live.gameId);
    expect((await getCachedScheduleFeed()).observedAt).toBeNull();
    expect(raw).toHaveBeenCalledTimes(1);
  });

  it("does not revive an already expired live observation after a wall-clock rollback", async () => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 7:29" };
    const raw = vi.fn(async () => official({ ...currentDay, games: [live] }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? new Response(null, { status: 503 }) : raw()));
    const { getFullSchedule, getRawScheduleDates, getScheduleCoverage, getWithheldScheduleLiveGames } = await import("./api");
    expect(archiveIds(await getFullSchedule())).toContain(live.gameId);
    vi.setSystemTime(clock + 31 * 60_000);
    expect(archiveIds(await getFullSchedule())).not.toContain(live.gameId);
    vi.setSystemTime(clock + 15_000);
    const visible = await getFullSchedule();
    expect(archiveIds(visible)).not.toContain(live.gameId);
    expect(getWithheldScheduleLiveGames(visible)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(raw).toHaveBeenCalledTimes(1);

    vi.setSystemTime(clock - 1);
    expect(getScheduleCoverage(await getFullSchedule())).toBeNull();
    vi.setSystemTime(clock);
    const restoredClock = await getFullSchedule();
    expect(getScheduleCoverage(restoredClock)).toEqual(coverage);
    expect(archiveIds(restoredClock)).not.toContain(live.gameId);
    expect(raw).toHaveBeenCalledTimes(1);

    // Simulate a separate successful download with a new observation; a
    // previous expiry must not mark every future observation of this ID.
    vi.setSystemTime(clock + 32 * 60_000);
    await getRawScheduleDates();
    expect(archiveIds(await getFullSchedule())).toContain(live.gameId);
    expect(raw).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["same time", 0, null],
    ["same time with an HTTP Age", 0, "7200"],
    ["earlier time", -1, null],
    ["one millisecond later without an HTTP Age", 1, null],
    ["one millisecond later with an HTTP Age", 1, "7200"],
  ] as const)("does not revive the previous raw live observation on a delayed 200 at the %s", async (_, delta, age) => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 4:48",
      homeTeam: { ...currentGame.homeTeam, score: 41 }, awayTeam: { ...currentGame.awayTeam, score: 39 } };
    const emptyDay = { gameDate: "12/15/2026 00:00:00", games: [] };
    const dates = [oldDay, { ...currentDay, games: [live] }, emptyDay];
    const response = (reportedAge: string | null) => Response.json({ leagueSchedule: { seasonYear: coverage.season, gameDates: dates } },
      { headers: reportedAge === null ? {} : { Age: reportedAge } });
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    let release!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const raw = vi.fn().mockImplementationOnce(() => response(null)).mockImplementationOnce(() => { started(); return pending; })
      .mockImplementation(async () => official({ ...currentDay, games: [{
        ...live, gameStatusText: "Q3 8:20", homeTeam: { ...live.homeTeam, score: 68 },
      }] }));
    const projectRead = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return projectRead();
      if (url.pathname.endsWith("/scheduleLeagueV2.json")) return raw();
      throw new Error("Not an offline fixture");
    }));
    const { getCachedScheduleFeed, getFullSchedule, getScheduleCoverage, getWithheldScheduleLiveGames } = await import("./api");
    const findLive = (d: Awaited<ReturnType<typeof getFullSchedule>>) => d.flatMap(day => day.games).find(g => g.gameId === live.gameId);
    expect(findLive(await getFullSchedule())).toMatchObject({ gameStatus: 2, homeTeam: { score: 41 } });
    vi.setSystemTime(clock + 30_000);
    expect(findLive(await getFullSchedule())).toBeUndefined();
    expect(raw).toHaveBeenCalledTimes(1);

    vi.setSystemTime(clock + ttl + 1);
    await getFullSchedule();
    await began;
    const completion = getCachedScheduleFeed();
    vi.setSystemTime(clock + delta);
    expect(findLive(await getFullSchedule())).toBeUndefined();
    release(response(age));
    const completed = await completion;
    expect(completed.observedAt).toBe(clock + Math.max(0, delta));
    // Read at the accepted wall time so a possible future-time guard doesn't
    // accidentally hide a wrongly reclassified observation.
    vi.setSystemTime(clock + Math.max(0, delta));
    const after = await getFullSchedule();
    expect(findLive(after)).toBeUndefined();
    if (delta > 0) expect(completed).toMatchObject({ liveObservedAt: null });
    expect(getWithheldScheduleLiveGames(after)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(archiveIds(after)).toContain(oldGame.gameId);
    expect(after).toContainEqual(emptyDay);
    expect(getScheduleCoverage(after)).toEqual(coverage);
    expect(raw).toHaveBeenCalledTimes(2);
    expect(projectRead).toHaveBeenCalledTimes(2);

    vi.setSystemTime(clock + 2 * ttl + 2);
    await getFullSchedule();
    await vi.waitFor(async () => expect(findLive(await getFullSchedule()))
      .toMatchObject({ gameStatus: 2, gameStatusText: "Q3 8:20", homeTeam: { score: 68 } }));
    expect(raw).toHaveBeenCalledTimes(3);
    expect(projectRead).toHaveBeenCalledTimes(3);
  });

  it.each([0, -1])("preserves live expiry when a readable partial observation is replaced at offset %i", async delta => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 4:48",
      homeTeam: { ...currentGame.homeTeam, score: 41 }, awayTeam: { ...currentGame.awayTeam, score: 39 } };
    const partial = { ...live, gameDateTimeUTC: live.gameDateTimeUTC.replace("Z", "+00:00") };
    const raw = vi.fn().mockImplementationOnce(async () => official({ ...currentDay, games: [partial] }))
      // A new response with canonical times and changed scores still is not a
      // later observation if the receive clock is equal or earlier.
      .mockImplementationOnce(async () => official({ ...currentDay, games: [{
        ...live, gameStatusText: "Q3 8:20", homeTeam: { ...live.homeTeam, score: 68 },
      }] }))
      .mockImplementationOnce(async () => official());
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => new URL(input).pathname === "/api/schedule-slim"
      ? new Response(null, { status: 503 }) : raw()));
    const { getCachedScheduleFeed, getFullSchedule, getRawScheduleDates, getWithheldScheduleLiveGames } = await import("./api");
    expect(archiveIds(await getFullSchedule())).toContain(live.gameId);
    expect((await getCachedScheduleFeed()).observedAt).toBeNull();
    vi.setSystemTime(clock + 30_000);
    expect(archiveIds(await getFullSchedule())).not.toContain(live.gameId);
    expect(raw).toHaveBeenCalledTimes(1);

    vi.setSystemTime(clock + delta);
    expect((await getRawScheduleDates()).observedAt).toBe(clock + delta);
    vi.setSystemTime(clock);
    const replaced = await getFullSchedule();
    expect(archiveIds(replaced)).not.toContain(live.gameId);
    expect(getWithheldScheduleLiveGames(replaced)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(raw).toHaveBeenCalledTimes(2);

    // The live-observation fence does not reject separately verified non-live
    // schedule data, even if its response lands in the same millisecond.
    await getRawScheduleDates();
    const final = (await getFullSchedule()).flatMap(day => day.games).find(g => g.gameId === live.gameId);
    expect(final).toMatchObject({ gameStatus: 3, homeTeam: { score: 126 }, awayTeam: { score: 110 } });
    expect(raw).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["without an Age", null, undefined, 30_000, 0],
    ["with 29 seconds of cache Age", "29", clock - 29_000, 1_000, 0],
    ["with 29 seconds of cache Age plus one second reading the body", "29", null, 0, 1_000],
    ["already beyond the live deadline", "7200", null, 0, 0],
  ] as const)("preserves the independent live deadline through a real slim response (%s)", async (_, age, expectedClock, remaining, bodyDelay) => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 4:48",
      homeTeam: { ...currentGame.homeTeam, score: 41 }, awayTeam: { ...currentGame.awayTeam, score: 39 } };
    const emptyDay = { gameDate: "12/15/2026 00:00:00", games: [] };
    const raw = vi.fn(async () => {
      const response = Response.json({ leagueSchedule: {
        seasonYear: coverage.season, gameDates: [oldDay, { ...currentDay, games: [live] }, emptyDay],
      } }, { headers: age === null ? {} : { Age: age } });
      return { ok: response.ok, headers: response.headers, json: async () => {
        vi.setSystemTime(clock + bodyDelay);
        return response.json();
      } };
    });
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      expect(new URL(input).pathname).toMatch(/scheduleLeagueV2[.]json$/);
      return raw();
    }));
    const producer = await import("@/app/api/schedule-slim/route");
    const response = await producer.GET(new Request("https://example.test/api/schedule-slim"));
    expect(response.status).toBe(200);
    expect(response.headers.get(observationHeader)).toBe(String(clock + bodyDelay));
    const bytes = await response.text();
    const wire = JSON.parse(bytes);
    if (expectedClock === undefined) expect(wire).not.toHaveProperty("liveObservedAt");
    else expect(wire).toMatchObject({ liveObservedAt: expectedClock });
    expect(raw).toHaveBeenCalledTimes(1);

    // The same serialized bytes are the only source for a cold consumer.
    vi.resetModules();
    const projection = vi.fn(async (input: URL | string) => {
      expect(new URL(input).pathname).toBe("/api/schedule-slim");
      return new Response(bytes, { headers: response.headers });
    });
    vi.stubGlobal("fetch", projection);
    const { getFullSchedule, getScheduleCoverage, getWithheldScheduleLiveGames } = await import("./api");
    if (remaining > 0) {
      vi.setSystemTime(clock + bodyDelay + remaining - 1);
      expect(archiveIds(await getFullSchedule())).toContain(live.gameId);
    }
    vi.setSystemTime(clock + bodyDelay + remaining);
    const visible = await getFullSchedule();
    expect(archiveIds(visible)).not.toContain(live.gameId);
    expect(archiveIds(visible)).toContain(oldGame.gameId);
    expect(visible).toContainEqual(emptyDay);
    expect(getScheduleCoverage(visible)).toEqual(coverage);
    expect(getWithheldScheduleLiveGames(visible)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(projection).toHaveBeenCalledTimes(1);
    expect(raw).toHaveBeenCalledTimes(1);
  });

  it.each([null, "not a number", clock + 1, clock - 0.5])("does not substitute the season time for an explicit invalid live timestamp %s", async liveObservedAt => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 4:48" };
    const fetcher = vi.fn(async (input: URL | string) => {
      expect(new URL(input).pathname).toBe("/api/schedule-slim");
      return Response.json({ ...scheduleProjection, seasonYear: "2026", coverage, liveObservedAt,
        dates: [oldDay, { ...currentDay, games: [live] }],
      }, { headers: { [observationHeader]: String(clock) } });
    });
    vi.stubGlobal("fetch", fetcher);
    const { getFullSchedule, getScheduleCoverage, getWithheldScheduleLiveGames } = await import("./api");
    const visible = await getFullSchedule();
    expect(archiveIds(visible)).not.toContain(live.gameId);
    expect(archiveIds(visible)).toContain(oldGame.gameId);
    expect(getScheduleCoverage(visible)).toEqual(coverage);
    expect(getWithheldScheduleLiveGames(visible)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(["a live view", "the projection alone"] as const)("does not relay an observation expired by %s after the producer clock rolls back", async read => {
    const live = { ...currentGame, gameStatus: 2, gameStatusText: "Q2 4:48" };
    const raw = vi.fn(async () => official({ ...currentDay, games: [live] }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      expect(new URL(input).pathname).toMatch(/scheduleLeagueV2[.]json$/);
      return raw();
    }));
    const source = await import("./api");
    const { GET } = await import("@/app/api/schedule-slim/route");
    const request = () => new Request("https://example.test/api/schedule-slim");
    await source.getRawScheduleDates();
    expect(archiveIds(await source.getFullSchedule())).toContain(live.gameId);

    vi.setSystemTime(clock + 30_000);
    if (read === "a live view") expect(archiveIds(await source.getFullSchedule())).not.toContain(live.gameId);
    else expect((await GET(request())).status).toBe(200);
    vi.setSystemTime(clock + 1);
    const replay = await GET(request());
    const bytes = await replay.text();
    expect(replay.headers.get(observationHeader)).toBe(String(clock));
    vi.resetModules();
    const projectRead = vi.fn(async (input: URL | string) => {
      expect(new URL(input).pathname).toBe("/api/schedule-slim");
      return new Response(bytes, { headers: replay.headers });
    });
    vi.stubGlobal("fetch", projectRead);
    const consumer = await import("./api");
    const view = await consumer.getFullSchedule();
    expect(archiveIds(view)).not.toContain(live.gameId);
    expect(consumer.getWithheldScheduleLiveGames(view)).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameDateTimeUTC }]);
    expect(JSON.parse(bytes)).toMatchObject({ liveObservedAt: null });
    expect(projectRead).toHaveBeenCalledTimes(1);
    expect(raw).toHaveBeenCalledTimes(1);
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
