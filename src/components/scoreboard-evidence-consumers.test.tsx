import { NextRequest } from "next/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { NbaGame, ScheduleDate, ScheduleGame } from "@/lib/nba-contracts";
import type { ObservedFinalGame } from "@/lib/observed-final-game";

const fixtures = vi.hoisted(() => ({
  archive: {} as Record<string, ObservedFinalGame>,
  espn: vi.fn(async () => ({ source: "espn", state: "unavailable", games: [] })),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/data/observed-final-games.json", () => ({ default: fixtures.archive }));
vi.mock("@/lib/espn-scoreboard-server", async original => ({
  ...await original<typeof import("@/lib/espn-scoreboard-server")>(), getEspnDailyScoreboard: fixtures.espn,
}));
vi.mock("./HomeClient", () => ({ default: () => null }));

import { OFFICIAL_RECOVERY_SCHEDULE_URL, projectOfficialRecoverySchedule } from "@/lib/recovery-official-schedule";
import scheduleProjection from "@/data/schedule-projection-revision.json";

const day = "2026-12-14";
const nextDay = "2026-12-15";
const t = Date.parse("2026-12-15T04:30:00Z");
const team = (teamId: number, teamTricode: string, score: number) => ({
  teamId, teamTricode, score, teamName: teamTricode, teamCity: teamTricode, teamSlug: "", wins: 0, losses: 0, seed: 0,
});
const closed: NbaGame = {
  gameId: "0022600981", gameCode: "20261214/MEMDET", gameStatus: 3, gameStatusText: "Final",
  gameTimeUTC: "2026-12-15T00:00:00Z", gameEt: "2026-12-14T19:00:00",
  homeTeam: team(1610612765, "DET", 105), awayTeam: team(1610612763, "MEM", 98),
};
const active: NbaGame = {
  gameId: "0022600982", gameCode: "20261214/LALBOS", gameStatus: 2, gameStatusText: "Q3 6:11",
  gameTimeUTC: "2026-12-15T03:00:00Z", gameEt: "2026-12-14T22:00:00",
  homeTeam: team(1610612738, "BOS", 68), awayTeam: team(1610612747, "LAL", 65),
};
const points = (game: NbaGame, score: number) => ({ ...game, homeTeam: { ...game.homeTeam, score } });
const slate = (...games: ScheduleGame[]): ScheduleDate[] => [{ gameDate: "12/14/2026 00:00:00", games }];
const row = (game: NbaGame): ScheduleGame => ({ ...game, gameDateTimeUTC: game.gameTimeUTC });
function archiveFinal() {
  const source = { url: OFFICIAL_RECOVERY_SCHEDULE_URL, sha256: "a".repeat(64), observedAt: new Date(t - 60_000).toISOString() } as const;
  const result = projectOfficialRecoverySchedule({ leagueSchedule: { seasonYear: "2026-27", gameDates: slate(row(closed)) } },
    { expectedSeason: "2026-27", now: source.observedAt, source });
  if (result.status !== "ready") throw new Error("Synthetic archived final did not validate");
  fixtures.archive[closed.gameId] = { version: 1, game: result.games[0], source };
}
const official = (games: NbaGame[], observed = t, date = day) =>
  Response.json({ scoreboard: { gameDate: date, games } }, { headers: { Date: new Date(observed).toUTCString() } });
const request = (date = day, zone: string | null = "America/New_York") => new NextRequest(
  "https://example.test/api/games?date=" + date + (zone ? "&tz=" + encodeURIComponent(zone) : ""),
);
const seed = async (date = day) => {
  const { default: HomeGames } = await import("./HomeGames");
  return (await HomeGames({ initialDate: date, initialIsToday: true })).props;
};
const GET = async (input: NextRequest) => (await import("@/app/api/games/route")).GET(input);
function sources(board: () => Response, schedule: ScheduleDate[] = [], scheduleAt = t) {
  const reads = { board: 0, slim: 0, raw: 0 };
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/todaysScoreboard_00.json")) { reads.board++; return board(); }
    if (url.pathname === "/api/schedule-slim") {
      reads.slim++;
      if (!schedule.length) return new Response(null, { status: 403 });
      return Response.json({ ...scheduleProjection, seasonYear: "2026", dates: schedule,
        coverage: { source: "nba-schedule", season: "2026-27" } }, { headers: { "X-NBA-Schedule-Observed-At": String(scheduleAt) } });
    }
    if (url.pathname.endsWith("/scheduleLeagueV2.json")) { reads.raw++; return new Response(null, { status: 403 }); }
    throw new Error("Unexpected network request");
  }));
  return reads;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(t);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost");
  vi.spyOn(console, "error").mockImplementation(() => {});
  fixtures.espn.mockClear();
  for (const id of Object.keys(fixtures.archive)) delete fixtures.archive[id];
});
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe("scoreboard proof at the homepage and date-route boundary", () => {
  it.each([false, true])("rejects both conflicting same-ID rows regardless of order; preserves separate LIVE and verified archive (%s)", async reverse => {
    archiveFinal();
    const conflict = reverse ? [points(closed, 101), closed] : [closed, points(closed, 101)];
    sources(() => official([...conflict, active]), slate(row(closed)));
    expect((await seed()).initialGames).toBeUndefined();
    const response = await GET(request());
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      data: [
        { gameId: closed.gameId, homeTeam: { score: 105 }, awayTeam: { score: 98 }, gameStatus: 3 },
        { gameId: active.gameId, homeTeam: { score: 68 }, gameStatus: 2 },
      ],
      archivedFinalGameIds: [closed.gameId],
      liveObservations: { [active.gameId]: { source: "scoreboard", observedAt: t } },
    });
  });

  it("collapses exact duplicate finals without removing a different game's original proof", async () => {
    sources(() => official([closed, structuredClone(closed), active]));
    const result = await seed();
    expect(result.initialGames?.map((game: ScheduleGame) => game.gameId)).toEqual([closed.gameId, active.gameId]);
    expect(result.initialLiveObservations).toEqual({ [active.gameId]: { source: "scoreboard", observedAt: t } });
    const data = await (await GET(request(day, null))).json();
    expect(data.data.map((game: ScheduleGame) => game.gameId)).toEqual([closed.gameId, active.gameId]);
  });

  it.each([false, true])("uses the exact withheld tipoff and home/away binding, not merely the same ID (%s)", async sameIdentity => {
    const candidate = { ...active, gameStatus: 3, gameStatusText: "Final",
      homeTeam: sameIdentity ? { ...active.homeTeam, score: 112 } : team(1610612745, "HOU", 112),
      awayTeam: sameIdentity ? { ...active.awayTeam, score: 104 } : team(1610612752, "NYK", 104),
    };
    sources(() => official([candidate, closed]), slate(row(active)), t - 31_000);
    const response = await GET(request());
    const body = await response.json();
    expect(body.data.some((game: ScheduleGame) => game.gameId === candidate.gameId)).toBe(sameIdentity);
    expect(body.data).toContainEqual(expect.objectContaining({ gameId: closed.gameId, gameStatus: 3 }));
    if (!sameIdentity) {
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(body.retryLive).toBe(true);
    } else {
      expect(body.data).toContainEqual(expect.objectContaining({ gameId: active.gameId, gameStatus: 3, homeTeam: expect.objectContaining({ teamTricode: "BOS" }) }));
    }
  });

  it("does not present an older terminal replay as a new result; an exact archived result can still render as archived", async () => {
    archiveFinal();
    let board = () => official([closed], t - 8_000);
    sources(() => board(), slate(row(closed)));
    expect((await seed()).initialGames?.[0]).toMatchObject({ homeTeam: { score: 105 } });
    board = () => official([points(closed, 106)], t - 4_000);
    const revised = await (await GET(request(day, null))).json();
    expect(revised.data[0]).toMatchObject({ homeTeam: { score: 106 } });
    expect(revised).not.toHaveProperty("archivedFinalGameIds");

    board = () => official([closed], t - 8_000);
    expect((await seed()).initialGames).toBeUndefined();
    const replay = await GET(request(day, null));
    expect(replay.headers.get("Cache-Control")).toBe("no-store");
    const retained = await replay.json();
    expect(retained.data[0]).toMatchObject({ homeTeam: { score: 105 }, awayTeam: { score: 98 } });
    expect(retained.archivedFinalGameIds).toEqual([closed.gameId]);
    expect(retained).not.toHaveProperty("liveObservations");
  });

  it("does not serialize a final superseded while an independent fallback is pending", async () => {
    archiveFinal();
    const late = Date.parse("2026-12-15T06:10:00Z");
    vi.setSystemTime(late);
    const terminal: NbaGame = { ...active, gameCode: "20261215/LALBOS",
      gameTimeUTC: "2026-12-15T05:01:00Z", gameEt: "2026-12-15T00:01:00",
      gameStatus: 3, gameStatusText: "Final", homeTeam: { ...active.homeTeam, score: 112 },
      awayTeam: { ...active.awayTeam, score: 109 },
    };
    const waiting = Promise.withResolvers<void>();
    const backup = Promise.withResolvers<{ source: string; state: string; games: never[] }>();
    fixtures.espn.mockImplementationOnce(() => { waiting.resolve(); return backup.promise; });
    let board = () => official([terminal], late - 8_000, nextDay);
    sources(() => board(), slate(row(closed)), late);
    const unfinished = GET(request(nextDay, "Asia/Singapore"));
    await waiting.promise;

    board = () => official([points(terminal, 113)], late - 4_000, nextDay);
    expect(await (await GET(request(nextDay, null))).json()).toMatchObject({
      data: [{ gameId: terminal.gameId, homeTeam: { score: 113 } }],
    });

    backup.resolve({ source: "espn", state: "ready", games: [] });
    const older = await unfinished;
    expect(older.headers.get("Cache-Control")).toBe("no-store");
    expect(await older.json()).toMatchObject({
      data: [{ gameId: closed.gameId, homeTeam: { score: 105 } }],
      archivedFinalGameIds: [closed.gameId],
    });
    expect(fixtures.espn).toHaveBeenCalledOnce();
  });

  it("does not put a previous-day-only board into a new ET day or suppress recovery for it", async () => {
    const afterMidnight = Date.parse("2026-12-15T05:01:00Z");
    vi.setSystemTime(afterMidnight);
    const reads = sources(() => official([active], afterMidnight, nextDay));
    expect((await seed(nextDay)).initialGames).toBeUndefined();
    const response = await GET(request(nextDay, null));
    expect(await response.json()).toMatchObject({ data: [], espn: { state: "unavailable" } });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(reads.slim).toBe(1);
    expect(fixtures.espn).toHaveBeenCalledOnce();

    expect((await (await GET(request(nextDay, "Asia/Singapore"))).json())).toMatchObject({
      data: [{ gameId: active.gameId, gameStatus: 2 }],
      liveObservations: { [active.gameId]: { source: "scoreboard", observedAt: afterMidnight } },
    });
  });
});

describe("read-only terminal decisions survive a missing or reordered scoreboard", () => {
  const unavailable = () => new Response(null, { status: 403 });

  it.each(["unavailable", "omitted"] as const)("does not revive a schedule LIVE after an accepted terminal when its board row is %s", async state => {
    const terminal = { ...active, gameStatus: 3, gameStatusText: "Final",
      homeTeam: { ...active.homeTeam, score: 105 }, awayTeam: { ...active.awayTeam, score: 98 } };
    const independent = { ...closed, gameStatus: 2, gameStatusText: "Q4", homeTeam: { ...closed.homeTeam, score: 72 } };
    let board = () => official([terminal, independent], t - 4_000);
    const reads = sources(() => board(), slate(row(active), row(independent)));
    expect((await seed()).initialGames).toContainEqual(expect.objectContaining({ gameId: active.gameId, gameStatus: 3 }));
    board = state === "unavailable" ? unavailable : () => official([independent]);
    const response = await GET(request());
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.data).toMatchObject([{ gameId: independent.gameId, gameStatus: 2 }]);
    expect(body.liveObservations).toEqual({ [independent.gameId]: expect.objectContaining({ observedAt: t }) });
    expect(reads.slim).toBe(1);
    board = () => official([terminal, independent]);
    expect(await (await GET(request())).json()).toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ gameId: active.gameId, gameStatus: 3,
        homeTeam: expect.objectContaining({ score: 105 }) })]),
    });
  });

  it.each(["none", "old", "matching"] as const)("distinguishes %s independent archive after a scoreboard correction", async archive => {
    if (archive !== "none") archiveFinal();
    const first = archive === "matching" ? points(closed, 104) : closed;
    const revision = archive === "matching" ? closed : points(closed, 106);
    let board = () => official([first], t - 8_000);
    sources(() => board(), slate(row(closed)));
    expect((await seed()).initialGames?.[0]).toMatchObject({ homeTeam: { score: first.homeTeam.score } });
    board = () => official([revision], t - 4_000);
    expect(await (await GET(request())).json()).toMatchObject({ data: [{ homeTeam: { score: revision.homeTeam.score } }] });
    board = unavailable;
    const response = await GET(request());
    const body = await response.json();
    if (archive === "none") {
      expect(body).toMatchObject({ data: [], espn: { state: "unavailable" } });
      expect(body.planned.state).not.toBe("canonical");
      expect(body).not.toHaveProperty("archivedFinalGameIds");
    } else {
      expect(body).toMatchObject({ data: [{ gameId: closed.gameId, gameStatus: 3, homeTeam: { score: 105 } }],
        archivedFinalGameIds: [closed.gameId] });
    }
    if (archive !== "matching") expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body).not.toHaveProperty("liveObservations");
  });

  it("keeps a provisional wrong-team final from poisoning the corrected independent identity in either entry", async () => {
    const impostor = { ...closed, homeTeam: team(1610612745, "HOU", 105), awayTeam: team(1610612752, "NYK", 98) };
    let board = () => official([impostor], t - 8_000);
    const reads = sources(() => board(), slate(row(closed)));
    const first = await GET(request());
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect((await first.json()).data).not.toContainEqual(expect.objectContaining({ homeTeam: expect.objectContaining({ teamId: impostor.homeTeam.teamId }) }));
    expect((await seed()).initialGames).toBeUndefined();
    board = () => official([points(closed, 106), active], t - 4_000);
    expect((await seed()).initialGames).toMatchObject([{ gameId: closed.gameId, homeTeam: { score: 106, teamId: closed.homeTeam.teamId } }, { gameId: active.gameId }]);
    const corrected = await GET(request());
    expect(await corrected.json()).toMatchObject({
      data: [{ gameId: closed.gameId, homeTeam: { score: 106, teamId: closed.homeTeam.teamId } }, { gameId: active.gameId }],
      liveObservations: { [active.gameId]: { source: "scoreboard", observedAt: t - 4_000 } },
    });
    expect(reads.slim).toBe(1);
  });

  it("rejects a delayed one-second final also present in the ordinary schedule, but keeps another team's genuine LIVE", async () => {
    const late = Date.parse("2026-12-15T05:10:00Z");
    const sourceAt = Date.parse("2026-12-15T04:05:01Z");
    vi.setSystemTime(late);
    const early = { ...closed, gameTimeUTC: "2026-12-15T04:05:00Z", gameEt: "2026-12-14T23:05:00" };
    const unrelated = { ...active, gameCode: "20261215/LALBOS", gameTimeUTC: "2026-12-15T05:00:00Z", gameEt: "2026-12-15T00:00:00" };
    let board = () => Response.json({ scoreboard: { gameDate: nextDay, games: [early] } },
      { headers: { Date: new Date(sourceAt).toUTCString(), Age: "3899" } });
    sources(() => board(), slate(row(early), row(unrelated)), late);
    expect((await seed(nextDay)).initialGames).toBeUndefined();
    const disputed = await GET(request(nextDay, "Asia/Singapore"));
    expect(disputed.headers.get("Cache-Control")).toBe("no-store");
    expect(await disputed.json()).toMatchObject({ data: [{ gameId: unrelated.gameId, gameStatus: 2 }],
      liveObservations: { [unrelated.gameId]: { source: "schedule", observedAt: late } } });
    board = unavailable;
    const repeated = await GET(request(nextDay, "Asia/Singapore"));
    expect(repeated.headers.get("Cache-Control")).toBe("no-store");
    expect(await repeated.json()).toMatchObject({ data: [{ gameId: unrelated.gameId, gameStatus: 2 }] });
    board = () => official([early, unrelated], late, nextDay);
    expect(await (await GET(request(nextDay, "Asia/Singapore"))).json()).toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ gameId: early.gameId, gameStatus: 3, homeTeam: expect.objectContaining({ score: 105 }) })]),
    });
  });

  it.each(["unavailable", "malformed"] as const)("does not turn a one-second-old schedule final into a verified empty day with a %s board", async mode => {
    vi.setSystemTime(Date.parse("2026-12-15T04:05:01Z"));
    const early = { ...closed, gameTimeUTC: "2026-12-15T04:05:00Z", gameEt: "2026-12-14T23:05:00" };
    sources(mode === "unavailable" ? unavailable : () => official([
      { ...early, gameStatusText: "Q2", homeTeam: { ...early.homeTeam, score: 98 } },
    ], Date.now()), slate(row(early)), Date.now());
    const response = await GET(request());
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ data: [], espn: { state: "unavailable" } });
  });

  it("rechecks the original schedule when a parallel board confirms a correction before ESPN returns", async () => {
    archiveFinal();
    const late = Date.parse("2026-12-15T06:10:00Z");
    vi.setSystemTime(late);
    const terminal = { ...active, gameCode: "20261215/LALBOS",
      gameTimeUTC: "2026-12-15T05:01:00Z", gameEt: "2026-12-15T00:01:00",
      gameStatus: 3, gameStatusText: "Final", homeTeam: { ...active.homeTeam, score: 112 },
      awayTeam: { ...active.awayTeam, score: 109 } };
    const waiting = Promise.withResolvers<void>();
    const backup = Promise.withResolvers<{ source: string; state: string; games: never[] }>();
    fixtures.espn.mockImplementationOnce(() => { waiting.resolve(); return backup.promise; });
    let board = unavailable;
    sources(() => board(), [...slate(row(closed)), { gameDate: "12/15/2026 00:00:00", games: [row(terminal)] }], late);
    const unfinished = GET(request(nextDay, "Asia/Singapore"));
    await waiting.promise;
    board = () => official([points(terminal, 113)], late, nextDay);
    expect(await (await GET(request(nextDay, null))).json()).toMatchObject({
      data: [{ gameId: terminal.gameId, homeTeam: { score: 113 } }],
    });
    backup.resolve({ source: "espn", state: "ready", games: [] });
    const response = await unfinished;
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      data: [{ gameId: closed.gameId, homeTeam: { score: 105 } }], archivedFinalGameIds: [closed.gameId],
    });
    expect(fixtures.espn).toHaveBeenCalledOnce();
  });
});
