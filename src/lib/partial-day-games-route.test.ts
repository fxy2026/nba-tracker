import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { NbaGame, ScheduleDate, ScheduleGame } from "./nba-contracts";
import type { EspnScoreboardView, EspnScoreGame } from "./espn-scoreboard";
import type { ObservedFinalGame } from "./observed-final-game";

const source = vi.hoisted(() => ({
  records: {} as Record<string, ObservedFinalGame>,
  schedule: [] as ScheduleDate[],
  coverage: null as null | { season: string; source: "nba-schedule" },
  scoreboardDate: null as string | null,
  scoreboard: [] as NbaGame[],
  espn: vi.fn(),
}));
vi.mock("@/data/observed-final-games.json", () => ({ default: source.records }));
vi.mock("@/lib/api", () => ({
  getFullSchedule: async () => source.schedule,
  getGamesByDate: async () => source.schedule.flatMap(day => day.games),
  getTodayScoreboard: async () => source.scoreboard,
  getRecorded2025SeasonSchedule: () => [],
  getScheduleCoverage: () => source.coverage,
  getScheduleLiveObservedAt: () => null, getScoreboardLiveObservedAt: () => null, getWithheldScheduleLiveGames: () => [], getWithheldScheduleFinals: () => [],
  getScoreboardSourceDate: () => source.scoreboardDate,
  formatDate: () => "2026-12-15",
}));
vi.mock("@/lib/espn-scoreboard-server", async original => ({
  ...await original<typeof import("./espn-scoreboard-server")>(),
  getEspnDailyScoreboard: source.espn,
}));
import { GET } from "@/app/api/games/route";
import { observedFinalsToSchedule } from "./observed-final-schedule";
import { TEAM_META } from "./teams";

const sg = "Asia/Singapore";
const ny = "America/New_York";
const id = "0022699999"; // Synthetic. No claim that this is a real NBA game.
const observed: ObservedFinalGame = {
  version: 1,
  game: {
    nbaGameId: id, season: "2026-27", phase: "regular", gameCode: "20261214/NYKSAS",
    gameDate: "2026-12-14", utcDate:"2026-12-15", gameDateTimeUTC: "2026-12-15T00:30:00Z",
    lookupDates: ["2026-12-14", "2026-12-15"],
    away: { teamId: TEAM_META.NYK.teamId, tricode: "NYK", score: 96 },
    home: { teamId: TEAM_META.SAS.teamId, tricode: "SAS", score: 91 },
  },
  source: { url: "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json",
    sha256: "a".repeat(64), observedAt: "2026-12-15T04:30:00.000Z" },
};
const unexpectedFetch = vi.fn(() => { throw new Error("Unexpected real transport"); });
const espnMatch: EspnScoreGame = {
  source: "espn", eventId: "90001", key: "espn:90001", tipoffUTC: "2026-12-15T00:30:00.000Z",
  seasonYear: 2027, seasonType: 2, status: "final", statusText: "Final", sourceUrl: null,
  away: { id: "18", name: "New York", abbreviation: "NYK", tricode: "NYK", score: 97 },
  home: { id: "24", name: "San Antonio", abbreviation: "SAS", tricode: "SAS", score: 91 },
};
const row = (eventId: string, patch: Partial<EspnScoreGame> = {}): EspnScoreGame =>
  ({ ...espnMatch, ...patch, eventId, key: "espn:" + eventId });
const providerEvent = (value: EspnScoreGame) => ({
  id: value.eventId, date: value.tipoffUTC, season: { year: value.seasonYear, type: value.seasonType },
  status: { type: { name: "STATUS_FINAL", state: "post", completed: true, shortDetail: "Final" } },
  competitions: [{ id: value.eventId, competitors: (["away", "home"] as const).map(side => ({
    id: value[side].id, homeAway: side, score: String(value[side].score),
    team: { id: value[side].id, displayName: value[side].name, abbreviation: value[side].abbreviation },
  })) }],
});
const fallback = row("90002", { away: { id: "13", name: "Los Angeles", abbreviation: "LAL", tricode: "LAL", score: 96 } });

function archive(game = observed) {
  source.records[game.game.nbaGameId] = game;
  source.schedule = observedFinalsToSchedule(source.records) as ScheduleDate[];
}
function espnRows(games: EspnScoreGame[], state: EspnScoreboardView["state"] = "ready") {
  source.espn.mockImplementation(async (date: string, timeZone: string) => ({
    source: "espn", state, date, timeZone, retrievedAtUTC: "2026-12-15T11:00:00.000Z", games,
  }));
}
async function request(date = "2026-12-15", tz: string | null = sg) {
  const query = new URLSearchParams({ date, ...(tz ? { tz } : {}) });
  const response = await GET(new NextRequest("http://example.test/api/games?" + query));
  expect(response.status).toBe(200);
  return { response, body: await response.json() };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
  for (const key of Object.keys(source.records)) delete source.records[key];
  source.schedule = [];
  source.coverage = null;
  source.scoreboardDate = null;
  source.scoreboard = [];
  source.espn.mockReset();
  espnRows([espnMatch, fallback]);
  unexpectedFetch.mockClear();
  vi.stubGlobal("fetch", unexpectedFetch);
});
afterEach(() => {
  expect(unexpectedFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("partially archived NBA days", () => {
  it.each([["2026-12-14",ny], ["2026-12-15",sg]])(
    "retains same-day ESPN rows alongside the one saved official final (%s %s)", async (date,tz) => {
      archive();
      const others = Array.from({ length: 10 }, (_,i) => row(String(90002+i), { away: fallback.away }));
      espnRows([espnMatch, ...others]);
      const { body } = await request(date,tz);
      expect(body.data).toMatchObject([{ gameId: id, gameStatus: 3, awayTeam: { score: 96 } }]);
      expect(body.espnSupplemental).toBe(true);
      expect(body.espn.games).toEqual(others);
      expect(body.espn.games.every((event: EspnScoreGame) => !("gameId" in event))).toBe(true);
      expect(source.espn).toHaveBeenCalledTimes(1);
    },
  );

  it("retains ambiguous, wrong-phase, wrong-year, differently timed, and swapped-side events", async () => {
    archive();
    const events = [
      espnMatch,
      row("90003"), // two indistinguishable ESPN events: do not infer either identity
      row("90004", {seasonType: 3}),
      row("90005", {seasonYear: 2026}),
      row("90006", {tipoffUTC: "2026-12-15T00:31:00.000Z"}),
      row("90007", {home: espnMatch.away, away: espnMatch.home}),
      row("90008", {away: {...espnMatch.away, id: "99", tricode: null}}),
    ];
    espnRows(events);
    const { body } = await request();
    expect(body.espn.games).toEqual(events);
  });

  it.each([
    { name: "phase", patch: { seasonType: 3 as const } },
    { name: "season", patch: { seasonYear: 2026 } },
    { name: "exact instant", patch: { tipoffUTC: "2026-12-15T00:31:00.000Z" } },
    { name: "home and away", patch: { home: espnMatch.away, away: espnMatch.home } },
    { name: "unknown team id", patch: { away: { ...espnMatch.away, id: "99", tricode: null } } },
    { name: "disagreeing team abbreviation", patch: { away: { ...espnMatch.away, abbreviation: "LAL" } } },
  ])("does not drop a unique ESPN event with a mismatching $name", async ({ patch }) => {
    archive();
    const nonMatch = row("90005", patch);
    espnRows([nonMatch]);
    const { body } = await request();
    expect(body.espn.games).toEqual([nonMatch]);
  });

  it.each([false,true])("keeps the local half-open day and avoids a covered ET query (coverage: %s)",async covered => {
    archive();
    source.scoreboardDate = covered ? "2026-12-15" : null;
    const provider = await vi.importActual<typeof import("./espn-scoreboard-server")>("./espn-scoreboard-server");
    source.espn.mockImplementation(provider.getEspnDailyScoreboard);
    const left = row("90014", { away:fallback.away, tipoffUTC:"2026-12-14T16:00:00Z" });
    const before = row("90015", { away:fallback.away, tipoffUTC:"2026-12-14T15:59:59Z" });
    const right = row("90016", { away:fallback.away, tipoffUTC:"2026-12-15T16:00:00Z" });
    const last = row("90017", { away:fallback.away, tipoffUTC:"2026-12-15T15:59:59Z" });
    const transport = vi.fn((url: string) => {
      const et = new URL(url).searchParams.get("dates");
      expect(["20261214","20261215"]).toContain(et);
      const items = et === "20261214" ? [before,left,espnMatch] : [last,right];
      return Promise.resolve(Response.json({events:items.map(providerEvent)}));
    });
    vi.stubGlobal("fetch",transport);
    const { body } = await request();
    expect(transport).toHaveBeenCalledTimes(covered ? 1 : 2);
    if (covered) expect(String(transport.mock.calls[0][0])).toContain("dates=20261214");
    expect(body.espn.games.map((g: EspnScoreGame) => g.eventId)).toEqual(covered ? [left.eventId] : [left.eventId,last.eventId]);
  });

  it("supplements the earlier New York segment when today's scoreboard covers the other", async () => {
    archive();
    const saved = source.schedule[0].games[0];
    const ordinary: NbaGame = { ...saved, gameId:"0022606044", gameStatus:1,
      gameStatusText:"Scheduled", gameCode:"20261215/NYKSAS", gameTimeUTC:"2026-12-15T15:00:00Z",
      gameEt:"2026-12-15T10:00:00Z",
      homeTeam:{...saved.homeTeam,wins:0,losses:0,seed:0},
      awayTeam:{...saved.awayTeam,wins:0,losses:0,seed:0},
    };
    source.scoreboardDate = "2026-12-15";
    source.scoreboard = [ordinary];
    const remaining = Array.from({length:10}, (_,index) => row(String(90002+index), {away:fallback.away}));
    espnRows([espnMatch,...remaining]);
    const { body } = await request("2026-12-15",sg);
    expect(body.data.map((game:ScheduleGame)=>game.gameId)).toEqual([id,ordinary.gameId]);
    expect(body.archivedFinalGameIds).toEqual([id]);
    expect(body.espnSupplemental).toBe(true);
    expect(body.espn.games).toEqual(remaining);
    expect(source.espn).toHaveBeenCalledExactlyOnceWith("2026-12-15",sg,["2026-12-15"],expect.any(AbortSignal));
  });

  it("does not use one stored final to start a supplement for a mixed ordinary segment", async () => {
    archive();
    const saved = source.schedule[0].games[0];
    source.schedule[0].games.push({...saved,gameId:"0022606044",gameStatus:1,gameStatusText:"Scheduled"});
    const { body } = await request("2026-12-15",sg);
    expect(body.data).toHaveLength(2);
    expect(body.archivedFinalGameIds).toEqual([id]);
    expect(body.espn).toBeUndefined();
    expect(source.espn).not.toHaveBeenCalled();
  });

  it("does not mistake an archive-only process cache for official coverage", async () => {
    archive();
    source.coverage = { season: "2026-27", source: "nba-schedule" };
    const { body } = await request();
    expect(body.espnSupplemental).toBe(true);
    expect(body.espn.games).toEqual([fallback]);
  });

  it("does not add an ESPN call for unobserved or conflicting NBA schedule rows", async () => {
    archive();
    const original = source.schedule[0].games[0];
    for (const change of [
      { gameId: "0022699998" },
      { gameDateTimeUTC: "2026-12-15T00:31:00Z" },
      { awayTeam: { ...original.awayTeam, score: 99 } },
      { homeTeam: { ...original.homeTeam, teamId: TEAM_META.LAL.teamId } },
    ] satisfies Partial<ScheduleGame>[]) {
      source.schedule[0].games = [{ ...original, ...change }];
      const { body } = await request();
      expect(body.data).toHaveLength(1);
      expect(body.espnSupplemental).toBeUndefined();
      expect(source.espn).not.toHaveBeenCalled();
    }
  });

  it("does not present a purported live revision of a verified archive as a live row",async()=>{
    archive();
    const archived = source.schedule[0].games[0];
    source.schedule[0].games[0] = {...archived,gameStatus:2,gameStatusText:"Q2",homeTeam:{...archived.homeTeam,score:40}};
    const { body } = await request();
    expect(body.data).toMatchObject([{gameId:id,gameStatus:3,awayTeam:{score:96},homeTeam:{score:91}}]);
    expect(body.archivedFinalGameIds).toEqual([id]);
    expect(body.liveObservations).toBeUndefined();
    expect(body.retryLive).toBeUndefined();
    expect(body.espn.games).toEqual([fallback]);
  });

  it("does not add a request to a legacy day or callers without a timezone", async () => {
    archive();
    expect((await request("2026-12-14", null)).body.data).toHaveLength(1);
    const historical: ObservedFinalGame = {...observed, game:{
      ...observed.game, nbaGameId:"0042500405", season:"2025-26", phase:"playoffs",
      gameCode:"20260613/NYKSAS", gameDate:"2026-06-13",utcDate:"2026-06-14",
      gameDateTimeUTC:"2026-06-14T00:30:00Z",lookupDates:["2026-06-13","2026-06-14"],
    }};
    archive(historical);
    expect((await request("2026-06-14",sg)).body.data).toHaveLength(1);
    expect(source.espn).not.toHaveBeenCalled();
  });

  it("does not query ESPN for a fully covered official day even with a confirmed final", async () => {
    const today: ObservedFinalGame = {...observed, game:{
      ...observed.game, gameCode:"20261215/NYKSAS", gameDate:"2026-12-15", utcDate:"2026-12-15",
      gameDateTimeUTC:"2026-12-15T06:30:00Z", lookupDates:["2026-12-15"],
    }, source:{...observed.source,observedAt:"2026-12-15T10:30:00.000Z"}};
    archive(today);
    source.scoreboardDate = "2026-12-15";
    const { body } = await request("2026-12-15",ny);
    expect(body.data).toHaveLength(1);
    expect(body.espn).toBeUndefined();
    expect(source.espn).not.toHaveBeenCalled();
  });

  it("does not send a premature revised result or its identity as a verified final", async () => {
    archive();
    const premature: ObservedFinalGame = { ...observed, game: { ...observed.game, nbaGameId:"0022699998",
      away:{...observed.game.away,teamId:TEAM_META.LAL.teamId,tricode:"LAL"},
      home:{...observed.game.home,teamId:TEAM_META.BOS.teamId,tricode:"BOS"},
      gameDate:"2026-12-15",lookupDates:["2026-12-15"],
      gameCode:"20261215/LALBOS",gameDateTimeUTC:"2026-12-15T11:30:00Z",
    },source:{...observed.source,observedAt:"2026-12-15T11:55:00.000Z"}};
    archive(premature);
    const revised=source.schedule.flatMap(day=>day.games).find(game=>game.gameId===premature.game.nbaGameId)!;
    revised.homeTeam={...revised.homeTeam,score:93};
    espnRows([], "unavailable");
    const { body, response } = await request();
    expect(body.data.map((row: ScheduleGame)=>row.gameId)).toEqual([id]);
    expect(body.archivedFinalGameIds).toEqual([id]);
    expect(body.archivedFinalIdentities).toEqual([expect.objectContaining({nbaGameId:id})]);
    expect(body.espn).toMatchObject({state:"unavailable"});
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("returns only shown, minimally described verified terminal identities when ESPN is unavailable", async () => {
    archive();
    // One pure archive segment starts the supplement. The later terminal
    // row is the same verified identity, but its displayed score was revised.
    const separate: ObservedFinalGame = { ...observed, game: { ...observed.game, nbaGameId:"0022699998",
      away:{...observed.game.away,teamId:TEAM_META.LAL.teamId,tricode:"LAL"},
      home:{...observed.game.home,teamId:TEAM_META.BOS.teamId,tricode:"BOS"},
      gameDate:"2026-12-15",lookupDates:["2026-12-15"],
      gameCode:"20261215/LALBOS",gameDateTimeUTC:"2026-12-15T10:30:00Z",
    },source:{...observed.source,observedAt:"2026-12-15T11:55:00.000Z"}};
    archive(separate);
    const revised=source.schedule.flatMap(day=>day.games).find(game=>game.gameId===separate.game.nbaGameId)!;
    revised.homeTeam={...revised.homeTeam,score:93};
    espnRows([], "unavailable");
    const { body, response } = await request();
    const minimal=(game:ObservedFinalGame["game"])=>({
      nbaGameId:game.nbaGameId,season:game.season,phase:game.phase,gameDateTimeUTC:game.gameDateTimeUTC,
      awayTeamId:game.away.teamId,homeTeamId:game.home.teamId,
    });
    expect(body.archivedFinalGameIds).toEqual([id]);
    expect(body.archivedFinalIdentities).toEqual(expect.arrayContaining([
      minimal(observed.game),minimal(separate.game),
    ]));
    expect(body.archivedFinalIdentities).toHaveLength(2);
    expect(body.espn).toMatchObject({state:"unavailable"});
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("retains the verified score when the supplemental source fails", async () => {
    archive();
    espnRows([], "unavailable");
    const { body, response } = await request();
    expect(body).toMatchObject({ data:[{gameId:id,gameStatus:3}],espnSupplemental:true,espn:{state:"unavailable"} });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("preserves source-only fallback but does not query for an authoritative empty day", async () => {
    const noNba = (await request("2026-12-15",ny)).body;
    expect(noNba).toMatchObject({data:[],espn:{state:"ready"}});
    source.espn.mockClear();
    source.scoreboardDate = "2026-12-15";
    const officialEmpty = (await request("2026-12-15",ny)).body;
    expect(officialEmpty.data).toEqual([]);
    expect(officialEmpty.espn).toBeUndefined();
    expect(source.espn).not.toHaveBeenCalled();
  });
});

it("distinguishes the old independently saved score from a process-confirmed correction on supplemental failure", async () => {
  archive();
  const saved = source.schedule[0].games[0];
  const { rememberKnownScoreboardFinal, forgetKnownScoreboardFinal } = await import("./scoreboard-evidence");
  const nbaTeam = (team: ScheduleGame["homeTeam"]) => ({ ...team, wins:0, losses:0, seed:0 });
  const corrected: NbaGame = { ...saved, gameTimeUTC: saved.gameDateTimeUTC, gameEt: "2026-12-14T19:30:00",
    homeTeam: nbaTeam({ ...saved.homeTeam, score:93 }), awayTeam: nbaTeam(saved.awayTeam) };
  rememberKnownScoreboardFinal(corrected);
  try {
    espnRows([], "unavailable");
    const {response,body}=await request();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toMatchObject({data:[{gameId:id,gameStatus:3,homeTeam:{score:91}}],
      archivedFinalGameIds:[id],archivedFinalIdentities:[{nbaGameId:id}],espn:{state:"unavailable"},espnSupplemental:true});
    expect(body).not.toHaveProperty("liveObservations");
  } finally {
    forgetKnownScoreboardFinal(id);
  }
});
