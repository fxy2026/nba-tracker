import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NbaGame } from "./nba-contracts";

const clock = Date.parse("2026-12-15T01:30:00.000Z");
const sourceDate = "2026-12-14";
const httpDate = (at = clock) => new Date(at).toUTCString();
const team = (teamId: number, teamTricode: string, score: number) =>
  ({ teamId, teamTricode, teamName: teamTricode, teamCity: teamTricode, teamSlug: teamTricode.toLowerCase(), score, wins: 0, losses: 0, seed: 0 });
const live: NbaGame = {
  gameId: "0022600240", gameCode: "20261214/MEMDET", gameStatus: 2, gameStatusText: "Q2 4:48",
  gameTimeUTC: "2026-12-15T00:45:00Z", gameEt: "2026-12-14T19:45:00",
  homeTeam: team(1610612765, "DET", 41), awayTeam: team(1610612763, "MEM", 39),
};
const final: NbaGame = {
  ...live, gameId: "0022600239", gameStatus: 3, gameStatusText: "Final",
  homeTeam: { ...live.homeTeam, score: 126 }, awayTeam: { ...live.awayTeam, score: 110 },
};
const later: NbaGame = {
  ...live, gameStatusText: "Q3 6:11", homeTeam: { ...live.homeTeam, score: 68 },
};
const scoreboard = (games = [live, final], headers: Record<string, string> = { Date: httpDate() }) =>
  Response.json({ scoreboard: { gameDate: sourceDate, games } }, { headers });

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network request"); }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("schedule and official scoreboard live observation getters", () => {
  it("returns the exact original schedule row clock, not a copy or final, and closes at 30 seconds", async () => {
    const observedAt = clock + 456;
    vi.setSystemTime(observedAt);
    const raw = vi.fn(async () => Response.json({ leagueSchedule: { seasonYear: "2026-27", gameDates: [
      { gameDate: "12/14/2026 00:00:00", games: [
        { ...live, gameDateTimeUTC: live.gameTimeUTC },
        { ...final, gameDateTimeUTC: "2026-12-15T00:40:00Z" }, // a separate game that could have finished regulation
      ] },
    ] } }));
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return new Response(null, { status: 503 });
      expect(url.pathname).toMatch(/scheduleLeagueV2[.]json$/);
      return raw();
    }));
    const { getFullSchedule, getScheduleLiveObservedAt, getWithheldScheduleLiveGames } = await import("./api");
    const rows = (await getFullSchedule()).flatMap(day => day.games);
    const original = rows.find(row => row.gameId === live.gameId)!;
    const finished = rows.find(row => row.gameId === final.gameId)!;
    expect(getScheduleLiveObservedAt(original)).toBe(observedAt);
    expect(getScheduleLiveObservedAt({ ...original })).toBeNull();
    expect(getScheduleLiveObservedAt(finished)).toBeNull();
    vi.setSystemTime(observedAt - 1);
    expect(getScheduleLiveObservedAt(original)).toBeNull();
    vi.setSystemTime(observedAt + 29_999);
    expect(getScheduleLiveObservedAt(original)).toBe(observedAt);
    vi.setSystemTime(observedAt + 30_000);
    expect(getScheduleLiveObservedAt(original)).toBeNull();
    vi.setSystemTime(observedAt + 1_000);
    expect(getScheduleLiveObservedAt(original)).toBeNull();
    expect(getWithheldScheduleLiveGames(await getFullSchedule())).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameTimeUTC }]);
    expect(raw).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["old Date without Age", 3_900_000, undefined, null],
    ["old Date with misleading fresh Age", 3_900_000, "0", null],
    ["old Age with fresh Date", 1_000, "3900", null],
    ["Date bounds the Age window", 29_000, "0", 29_000],
    ["Age bounds the Date window", 1_000, "29", 29_000],
  ] as const)("uses the stricter original clock for a raw schedule frame: %s", async (_, dateAge, age, expectedAge) => {
    const raw = vi.fn(async () => Response.json({ leagueSchedule: { seasonYear: "2026-27", gameDates: [
      { gameDate: "12/14/2026 00:00:00", games: [{ ...live, gameDateTimeUTC: live.gameTimeUTC }] },
    ] } }, { headers: { Date: httpDate(clock - dateAge), ...(age === undefined ? {} : { Age: age }) } }));
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = new URL(input);
      if (url.pathname === "/api/schedule-slim") return new Response(null, { status: 503 });
      expect(url.pathname).toMatch(/scheduleLeagueV2[.]json$/);
      return raw();
    }));
    const { getCachedScheduleFeed, getFullSchedule, getScheduleLiveObservedAt, getWithheldScheduleLiveGames } = await import("./api");
    const snap = await getFullSchedule();
    const frame = snap.flatMap(day => day.games).find(row => row.gameId === live.gameId);
    const observedAt = expectedAge === null ? null : clock - expectedAge;
    expect((await getCachedScheduleFeed()).observedAt).toBe(clock);
    expect(frame ? getScheduleLiveObservedAt(frame) : null).toBe(observedAt);
    if (expectedAge === null) expect(frame).toBeUndefined();
    else {
      expect(frame?.homeTeam.score).toBe(41);
      vi.setSystemTime(clock + 999);
      expect(frame && getScheduleLiveObservedAt(frame)).toBe(observedAt);
      vi.setSystemTime(clock + 1_000);
      expect(frame && getScheduleLiveObservedAt(frame)).toBeNull();
    }
    expect(getWithheldScheduleLiveGames(await getFullSchedule())).toEqual([{ gameId: live.gameId, gameDateTimeUTC: live.gameTimeUTC }]);
    expect(raw).toHaveBeenCalledTimes(1);
  });

  it("retains the original HTTP-Date second across cached reads and never extends it to receipt", async () => {
    vi.setSystemTime(clock + 555);
    const fetcher = vi.fn(async (input: URL | string, options?: RequestInit) => {
      expect(new URL(input).pathname).toMatch(/todaysScoreboard_00[.]json$/);
      expect(options).toMatchObject({ next: { revalidate: 30 } });
      return scoreboard();
    });
    vi.stubGlobal("fetch", fetcher);
    const { getTodayScoreboard, getScoreboardLiveObservedAt, getScoreboardSourceDate } = await import("./api");

    const original = await getTodayScoreboard();
    expect(getScoreboardLiveObservedAt(original)).toBe(clock);
    expect(getScoreboardLiveObservedAt([...original])).toBeNull();
    expect(getScoreboardSourceDate(original)).toBe(sourceDate);

    vi.setSystemTime(clock + 29_999);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock);
    vi.setSystemTime(clock + 30_000);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBeNull();
    vi.setSystemTime(clock + 1_000);
    const replayed = await getTodayScoreboard();
    expect(getScoreboardLiveObservedAt(replayed)).toBeNull();
    expect(getScoreboardLiveObservedAt(original)).toBeNull();
    expect(replayed).toEqual([live, final]);
    expect(getScoreboardSourceDate(replayed)).toBe(sourceDate);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("does not renew unchanged live content when headers and irrelevant final-row details change", async () => {
    const fetcher = vi.fn()
      .mockImplementationOnce(async () => scoreboard())
      .mockImplementationOnce(async () => scoreboard([{ ...final, seriesText: "other metadata" }, live], { Date: httpDate(clock + 15_000) }))
      .mockImplementationOnce(async () => scoreboard([live, final], { Date: httpDate(clock + 31_000) }))
      .mockImplementationOnce(async () => scoreboard([later, final], { Date: httpDate(clock + 40_000) }))
      .mockImplementationOnce(async () => scoreboard([live, final], { Date: httpDate(clock + 10_000) }));
    vi.stubGlobal("fetch", fetcher);
    const { getTodayScoreboard, getScoreboardLiveObservedAt } = await import("./api");
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock);
    vi.setSystemTime(clock + 15_000);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock);
    vi.setSystemTime(clock + 31_000);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBeNull();
    vi.setSystemTime(clock + 40_333);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock + 40_000);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("recognizes a repeated old frame even after a different frame has been observed", async () => {
    const fetcher = vi.fn()
      .mockImplementationOnce(async () => scoreboard())
      .mockImplementationOnce(async () => scoreboard([later, final], { Date: httpDate(clock + 10_000) }))
      .mockImplementationOnce(async () => scoreboard([live, final], { Date: httpDate(clock + 31_000) }))
      .mockImplementationOnce(async () => scoreboard([later, final], { Date: httpDate(clock + 32_000) }));
    vi.stubGlobal("fetch", fetcher);
    const { getTodayScoreboard, getScoreboardLiveObservedAt } = await import("./api");
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock);
    vi.setSystemTime(clock + 10_000);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock + 10_000);
    vi.setSystemTime(clock + 31_000);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBeNull();
    vi.setSystemTime(clock + 32_000);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock + 10_000);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("permits changed content in the same HTTP Date second without moving its deadline", async () => {
    const fetcher = vi.fn()
      .mockImplementationOnce(async () => scoreboard())
      .mockImplementationOnce(async () => scoreboard([later, final]));
    vi.stubGlobal("fetch", fetcher);
    const { getTodayScoreboard, getScoreboardLiveObservedAt } = await import("./api");
    vi.setSystemTime(clock + 300);
    expect(getScoreboardLiveObservedAt(await getTodayScoreboard())).toBe(clock);
    vi.setSystemTime(clock + 900);
    const next = await getTodayScoreboard();
    expect(next[0]).toMatchObject({ homeTeam: { score: 68 } });
    expect(getScoreboardLiveObservedAt(next)).toBe(clock);
    vi.setSystemTime(clock + 30_000);
    expect(getScoreboardLiveObservedAt(next)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["valid Age", "29", 0, clock - 29_000],
    ["Age expires while reading", "29", 1000, null],
    ["Date expires while reading", null, 30_000, null],
    ["explicit old Age", "7200", 0, null],
    ["invalid fractional Age", "1.5", 0, null],
    ["invalid signed Age", "-1", 0, null],
  ] as const)("checks %s without altering the retained terminal game", async (_, age, bodyDelay, expected) => {
    const fetcher = vi.fn(async () => {
      const res = scoreboard(undefined, age === null ? { Date: httpDate() } : { Date: httpDate(), Age: age });
      return { ok: res.ok, headers: res.headers, json: async () => {
        vi.setSystemTime(clock + bodyDelay);
        return res.json();
      } };
    });
    vi.stubGlobal("fetch", fetcher);
    const { getTodayScoreboard, getScoreboardLiveObservedAt, getScoreboardSourceDate } = await import("./api");
    const result = await getTodayScoreboard();
    expect(getScoreboardLiveObservedAt(result)).toBe(expected);
    expect(result).toContainEqual(final);
    expect(getScoreboardSourceDate(result)).toBe(sourceDate);
    if (expected !== null) {
      vi.setSystemTime(clock + 999);
      expect(getScoreboardLiveObservedAt(result)).toBe(expected);
      vi.setSystemTime(clock + 1000);
      expect(getScoreboardLiveObservedAt(result)).toBeNull();
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no Date even with Age", undefined, 0, 0],
    ["invalid Date", "2026-12-15", 0, 0],
    ["future Date", httpDate(clock + 1000), 0, 0],
    ["clock before request when headers arrive", httpDate(clock - 1000), -1000, 0],
    ["clock before headers when body completes", httpDate(clock), 1000, 500],
  ] as const)("fails closed for %s", async (_, date, headersDelta, endDelta) => {
    const fetcher = vi.fn(async () => {
      vi.setSystemTime(clock + headersDelta);
      const res = scoreboard(undefined, date === undefined ? { Age: "0" } : { Date: date });
      return { ok: res.ok, headers: res.headers, json: async () => {
        vi.setSystemTime(clock + endDelta);
        return res.json();
      } };
    });
    vi.stubGlobal("fetch", fetcher);
    const { getTodayScoreboard, getScoreboardLiveObservedAt } = await import("./api");
    const result = await getTodayScoreboard();
    expect(getScoreboardLiveObservedAt(result)).toBeNull();
    expect(result).toEqual([live, final]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not invent a live clock for a confirmed terminal row, a valid empty day, or HTTP failure", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(scoreboard([final])).mockResolvedValueOnce(scoreboard([]))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetcher);
    const { getTodayScoreboard, getScoreboardLiveObservedAt, getScoreboardSourceDate } = await import("./api");
    const confirmed = await getTodayScoreboard();
    const empty = await getTodayScoreboard();
    const missing = await getTodayScoreboard();
    expect(confirmed).toEqual([final]);
    expect(getScoreboardSourceDate(confirmed)).toBe(sourceDate);
    expect(getScoreboardSourceDate(empty)).toBe(sourceDate);
    expect(getScoreboardSourceDate(missing)).toBeNull();
    expect([confirmed, empty, missing].map(games => getScoreboardLiveObservedAt(games))).toEqual([null, null, null]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe("independent official live frames per game", () => {
  const second: NbaGame = { ...live, gameId: "0022600248", gameCode: "20261214/NYKBOS",
    gameStatusText: "Q2 2:10", homeTeam: team(1610612738, "BOS", 62), awayTeam: team(1610612752, "NYK", 56) };
  const third: NbaGame = { ...live, gameId:"0022600249", gameCode:"20261214/HOUATL",
    homeTeam:team(1610612737,"ATL",32), awayTeam:team(1610612745,"HOU",30) };
  const update = (game:NbaGame, score:number, status:string):NbaGame => ({
    ...game,gameStatusText:status,homeTeam:{...game.homeTeam,score},
  });
  const at=(delta:number,games:NbaGame[],age?:string)=>scoreboard(games,{
    Date:httpDate(clock+delta),...(age===undefined?{}:{Age:age}),
  });

  it.each([false,true])("does not let an optional replay lift the latest trusted threshold (%s)",async replay=>{
    const actualNext=update(live,71,"Q3 5:30");
    const followup=update(live,72,"Q3 4:24");
    const responses=[at(0,[live,final]),at(10_000,[later,final]),
      ...(replay?[at(31_000,[live,final])]:[]),at(30_000,[actualNext,final],"2"),at(33_000,[followup,final])];
    const fetcher=vi.fn(async()=>responses.shift()!);
    vi.stubGlobal("fetch",fetcher);
    const api=await import("./api");
    const read=async(delta:number)=>{
      vi.setSystemTime(clock+delta);
      const games=await api.getTodayScoreboard();
      expect(games).toContainEqual(final);
      return {score:games[0].homeTeam.score,observedAt:api.getScoreboardLiveObservedAt(games)};
    };
    expect(await read(0)).toEqual({score:41,observedAt:clock});
    expect(await read(10_000)).toEqual({score:68,observedAt:clock+10_000});
    if(replay) expect(await read(31_000)).toEqual({score:41,observedAt:null});
    expect(await read(32_000)).toEqual({score:71,observedAt:clock+30_000});
    expect(await read(33_000)).toEqual({score:72,observedAt:clock+33_000});
    expect(fetcher).toHaveBeenCalledTimes(replay?5:4);
  });

  it("binds changes, removals, additions and recoveries to each original game, not the frame's other games",async()=>{
    const b10=update(second,64,"Q2 1:52"), b31=update(second,71,"Q3 9:11"), a34=update(live,48,"Q3 8:56");
    const responses=[
      at(0,[live,second,final]),at(10_000,[second,live,final]),
      at(31_000,[b10,live,final]),at(32_000,[b31,third,final]),
      at(33_000,[live,b31,third,final]),at(34_000,[a34,b31,final]),
    ];
    const fetcher=vi.fn(async()=>responses.shift()!);
    vi.stubGlobal("fetch",fetcher);
    const api=await import("./api");
    const read=async(delta:number)=>{
      vi.setSystemTime(clock+delta);
      const games=await api.getTodayScoreboard();
      expect(games).toContainEqual(final);
      return games;
    };
    const first=await read(0), unchanged=await read(10_000);
    expect(api.getScoreboardLiveObservedAt(first)).toBe(clock);
    expect(api.getScoreboardLiveObservedAt(unchanged,unchanged[0])).toBe(clock);
    expect(api.getScoreboardLiveObservedAt(unchanged,first[1])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(unchanged,structuredClone(unchanged[0]))).toBeNull();
    expect(api.getScoreboardLiveObservedAt([...unchanged],unchanged[0])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(unchanged,unchanged[2])).toBeNull();
    const updated=await read(31_000);
    expect(api.getScoreboardLiveObservedAt(updated)).toBeNull();
    expect(api.getScoreboardLiveObservedAt(updated,updated[0])).toBe(clock+31_000);
    expect(api.getScoreboardLiveObservedAt(updated,updated[1])).toBeNull();
    const removed=await read(32_000);
    expect(api.getScoreboardLiveObservedAt(removed)).toBe(clock+32_000);
    expect(api.getScoreboardLiveObservedAt(removed,removed[1])).toBe(clock+32_000);
    const readded=await read(33_000);
    expect(api.getScoreboardLiveObservedAt(readded)).toBeNull();
    expect(api.getScoreboardLiveObservedAt(readded,readded[0])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(readded,readded[1])).toBe(clock+32_000);
    expect(api.getScoreboardLiveObservedAt(readded,readded[2])).toBe(clock+32_000);
    const recovered=await read(34_000);
    expect(api.getScoreboardLiveObservedAt(recovered)).toBe(clock+32_000);
    expect(api.getScoreboardLiveObservedAt(recovered,recovered[0])).toBe(clock+34_000);
    expect(api.getScoreboardLiveObservedAt(recovered,recovered[1])).toBe(clock+32_000);
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it("withholds a duplicate game ID but does not revoke the unrelated valid row",async()=>{
    vi.stubGlobal("fetch",vi.fn(async()=>at(0,[live,update(live,42,"Q2 4:29"),second,final])));
    const api=await import("./api");
    const games=await api.getTodayScoreboard();
    expect(games).toHaveLength(4);
    expect(api.getScoreboardLiveObservedAt(games)).toBeNull();
    expect(api.getScoreboardLiveObservedAt(games,games[0])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(games,games[1])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(games,games[2])).toBe(clock);
    expect(games).toContainEqual(final);
  });

  it("does not clock a same-game live frame arriving after its confirmed final",async()=>{
    const start = { gameTimeUTC:"2026-12-15T00:30:00Z",gameEt:"2026-12-14T19:30:00" };
    const opening={...live,...start}, next={...later,...start};
    const ended={...opening,gameStatus:3,gameStatusText:"Final",homeTeam:{...live.homeTeam,score:111}};
    const fetcher=vi.fn().mockResolvedValueOnce(at(0,[opening,final])).mockResolvedValueOnce(at(10_000,[ended,final]))
      .mockResolvedValueOnce(at(12_000,[next,final]));
    vi.stubGlobal("fetch",fetcher);
    const api=await import("./api");
    const first=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(first)).toBe(clock);
    vi.setSystemTime(clock+10_000);
    const terminal=await api.getTodayScoreboard();
    expect(terminal).toEqual([ended,final]);
    expect(api.getScoreboardLiveObservedAt(terminal)).toBeNull();
    vi.setSystemTime(clock+12_000);
    const delayed=await api.getTodayScoreboard();
    expect(delayed).toEqual([next,final]);
    expect(api.getScoreboardLiveObservedAt(delayed)).toBeNull();
    expect(api.getScoreboardLiveObservedAt(delayed,delayed[0])).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe("terminal evidence and immutable per-game proof identity",()=>{
  it.each([
    ["a tied apparent final", {gameStatusText:"Final",homeTeam:team(1610612765,"DET",39),awayTeam:team(1610612763,"MEM",39)}],
    ["an in-progress label", {gameStatusText:"Q2 4:48"}],
    ["explicitly scheduled text", {gameStatusText:"7:30 pm ET"}],
    ["missing terminal text", {gameStatusText:""}],
    ["a contradictory team ID", {homeTeam:team(1610612738,"DET",92)}],
    ["a zero team ID", {homeTeam:team(0,"DET",92)}],
    ["an out-of-range total", {homeTeam:team(1610612765,"DET",1001)}],
  ] satisfies [string,Partial<NbaGame>][])("does not let %s without a Date lock an active game",async(_case,patch)=>{
    const opening={...live,gameTimeUTC:new Date(clock-120_000).toISOString()};
    const disputed={...opening,gameStatus:3,gameStatusText:"Final",homeTeam:{...opening.homeTeam,score:92},...patch};
    const credible={...opening,gameStatusText:"Q1 10:12",homeTeam:{...opening.homeTeam,score:44}};
    const fetcher=vi.fn().mockResolvedValueOnce(scoreboard([opening,final]))
      .mockResolvedValueOnce(scoreboard([disputed,final],{}))
      .mockResolvedValueOnce(scoreboard([credible,final],{Date:httpDate(clock+2_000)}));
    vi.stubGlobal("fetch",fetcher);
    const api=await import("./api");
    const active=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(active,active[0])).toBe(clock);
    vi.setSystemTime(clock+1_000);
    const raw=await api.getTodayScoreboard();
    expect(raw).toEqual([disputed,final]);
    expect(api.getScoreboardSourceDate(raw)).toBe(sourceDate);
    expect(api.getScoreboardLiveObservedAt(raw,raw[0])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(active,active[0])).toBe(clock);
    vi.setSystemTime(clock+2_000);
    const returned=await api.getTodayScoreboard();
    expect(returned[0].homeTeam.score).toBe(44);
    expect(api.getScoreboardLiveObservedAt(returned,returned[0])).toBe(clock+2_000);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each(["Final","Final/2OT","Final (OT)"])("accepts an untied %s without a live clock and never downgrades it",async text=>{
    // This synthetic game has elapsed enough to test final authority without a LIVE clock.
    const start = { gameTimeUTC:"2026-12-15T00:30:00Z",gameEt:"2026-12-14T19:30:00" };
    const opening={...live,...start}, next={...later,...start};
    const terminal={...opening,gameStatus:3,gameStatusText:text,homeTeam:team(1610612765,"DET",112),awayTeam:team(1610612763,"MEM",103)};
    const fetcher=vi.fn().mockResolvedValueOnce(scoreboard([opening,final]))
      .mockResolvedValueOnce(scoreboard([terminal,final],{}))
      .mockResolvedValueOnce(scoreboard([next,final],{Date:httpDate(clock+2_000)}));
    vi.stubGlobal("fetch",fetcher);
    const api=await import("./api");
    const original=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(original,original[0])).toBe(clock);
    vi.setSystemTime(clock+1_000);
    const accepted=await api.getTodayScoreboard();
    expect(accepted).toEqual([terminal,final]);
    expect(api.isCredibleScoreboardFinal(accepted[0])).toBe(true);
    expect(api.getScoreboardLiveObservedAt(original,original[0])).toBeNull();
    vi.setSystemTime(clock+2_000);
    const replayed=await api.getTodayScoreboard();
    expect(replayed).toEqual([next,final]);
    expect(api.getScoreboardLiveObservedAt(replayed,replayed[0])).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not transfer a proof to a changed ID or a duplicate introduced after reading",async()=>{
    const second={...live,gameId:"0022600248",gameCode:"20261214/NYKBOS",
      homeTeam:team(1610612738,"BOS",62),awayTeam:team(1610612752,"NYK",56)};
    const third={...live,gameId:"0022600249",gameCode:"20261214/HOUATL",
      homeTeam:team(1610612737,"ATL",32),awayTeam:team(1610612745,"HOU",30)};
    vi.stubGlobal("fetch",vi.fn(async()=>scoreboard([live,second,third,final])));
    const api=await import("./api");
    const games=await api.getTodayScoreboard();
    const originalId = games[0].gameId;
    expect(api.getScoreboardLiveObservedAt(games)).toBe(clock);
    games[0].gameId="0022600600";
    expect(api.getScoreboardLiveObservedAt(games,games[0])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(games,games[1])).toBe(clock);
    expect(api.getScoreboardLiveObservedAt(games)).toBeNull();
    games[0].gameId=games[1].gameId;
    expect(api.getScoreboardLiveObservedAt(games,games[0])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(games,games[1])).toBeNull();
    expect(api.getScoreboardLiveObservedAt(games,games[2])).toBe(clock);
    expect(api.getScoreboardLiveObservedAt(games)).toBeNull();
    games[0].gameId=originalId;
    expect(api.getScoreboardLiveObservedAt(games)).toBe(clock);
  });
});

describe("official scoreboard decisions stay tied to the original read", () => {
  function boardAt(games: NbaGame[], declared: string, at: number, age?: string) {
    return Response.json({scoreboard:{gameDate:declared,games}}, {
      headers:{Date:httpDate(at),...(age === undefined ? {} : {Age:age})},
    });
  }

  it("does not turn a response read before regulation ends into a terminal while a consumer waits", async () => {
    const early = {...final,gameTimeUTC:new Date(clock-47*60_000-58_000).toISOString()};
    const transport = vi.fn().mockResolvedValueOnce(boardAt([early],sourceDate,clock))
      .mockResolvedValueOnce(boardAt([early],sourceDate,clock+2_000));
    vi.stubGlobal("fetch",transport);
    const api=await import("./api");
    const {getScoreboardRowConflict}=await import("./scoreboard-evidence");
    const read=await api.getTodayScoreboard();
    expect(read).toEqual([early]);
    const before=getScoreboardRowConflict(read,read[0]);
    vi.setSystemTime(clock+2_000);
    // A consumer that only checks the current wall clock would pass the old body now.
    expect(api.isCredibleScoreboardFinal(read[0])).toBe(true);
    const after=getScoreboardRowConflict(read,read[0]);
    const reread=await api.getTodayScoreboard();
    expect([before,after]).toEqual(["terminal-timing","terminal-timing"]);
    expect(getScoreboardRowConflict(reread,reread[0])).toBeNull();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("does not let a future declared slate expire a valid frame or poison the real day's later request", async () => {
    const tomorrow = {...live,gameStatusText:"Q4 0:21",homeTeam:{...live.homeTeam,score:93}};
    const transport=vi.fn().mockResolvedValueOnce(boardAt([live],sourceDate,clock))
      .mockResolvedValueOnce(boardAt([tomorrow],"2026-12-15",clock+1_000))
      .mockResolvedValueOnce(boardAt([later],sourceDate,clock+2_000));
    vi.stubGlobal("fetch",transport);
    const api=await import("./api");
    const original=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(original,original[0])).toBe(clock);
    vi.setSystemTime(clock+1_000);
    const future=await api.getTodayScoreboard();
    expect(future).toEqual([tomorrow]);
    const futureAt=api.getScoreboardLiveObservedAt(future,future[0]);
    const originalAt=api.getScoreboardLiveObservedAt(original,original[0]);
    vi.setSystemTime(clock+2_000);
    const real=await api.getTodayScoreboard();
    expect([futureAt,originalAt,api.getScoreboardLiveObservedAt(real,real[0])]).toEqual([null,clock,clock+2_000]);
  });

  it.each(["Date","Age"] as const)("does not grant LIVE proof before tipoff using %s, or remember that as the game's first frame", async bound => {
    const at=clock-3_000;
    const row={...live,gameTimeUTC:new Date(at).toISOString()};
    const first=bound==="Date"?boardAt([row],sourceDate,clock-5_000):boardAt([row],sourceDate,clock,"5");
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(boardAt([row],sourceDate,at)));
    const api=await import("./api");
    const early=await api.getTodayScoreboard();
    const before=api.getScoreboardLiveObservedAt(early,early[0]);
    vi.setSystemTime(clock+1_000);
    const verified=await api.getTodayScoreboard();
    expect([before,api.getScoreboardLiveObservedAt(verified,verified[0])]).toEqual([null,at]);
  });

  it.each(["homeTeam","awayTeam"] as const)("does not bind a clock or an identity to a known-team code with the wrong %s ID", async side => {
    const bad={...live,[side]:{...live[side],teamId:1610612738}};
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(boardAt([bad],sourceDate,clock))
      .mockResolvedValueOnce(boardAt([later],sourceDate,clock+1_000)));
    const api=await import("./api");
    const {getScoreboardRowConflict}=await import("./scoreboard-evidence");
    const input=await api.getTodayScoreboard();
    expect(input).toEqual([bad]);
    const untrusted=api.getScoreboardLiveObservedAt(input,input[0]);
    const mismatch=getScoreboardRowConflict(input,input[0]);
    vi.setSystemTime(clock+1_000);
    const fresh=await api.getTodayScoreboard();
    expect([untrusted,mismatch,api.getScoreboardLiveObservedAt(fresh,fresh[0])])
      .toEqual([null,"identity-conflict",clock+1_000]);
  });

  it("preserves a legitimate special-game visitor, independent empty evidence, and a slate advancing at ET midnight", async () => {
    const at=Date.parse("2026-12-15T04:59:59Z");
    vi.setSystemTime(at);
    const visitor={...live,gameId:"0012600240",gameCode:"20261214/RMDDET",gameTimeUTC:"2026-12-15T04:40:00Z",
      awayTeam:team(15000101,"RMD",39)};
    const continuing={...visitor,gameStatusText:"Q3 6:34",homeTeam:{...visitor.homeTeam,score:61}};
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(boardAt([visitor],sourceDate,at))
      .mockResolvedValueOnce(boardAt([continuing],"2026-12-15",at+2_000))
      .mockResolvedValueOnce(boardAt([],"2026-12-15",at+2_000)));
    const api=await import("./api");
    const first=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(first,first[0])).toBe(at);
    vi.setSystemTime(at+2_000);
    const second=await api.getTodayScoreboard(), empty=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(second,second[0])).toBe(at+2_000);
    expect(api.getScoreboardSourceDate(empty)).toBe("2026-12-15");
    expect(empty).toEqual([]);
  });
});

it("does not expose the stored original clock through a subsequently misidentified team code", async () => {
  vi.stubGlobal("fetch",vi.fn(async()=>scoreboard([live])));
  const api=await import("./api");
  const games=await api.getTodayScoreboard();
  expect(api.getScoreboardLiveObservedAt(games,games[0])).toBe(clock);
  games[0].homeTeam.teamTricode="BOS"; // still carries Detroit's NBA team ID
  expect(api.getScoreboardLiveObservedAt(games,games[0])).toBeNull();
});
