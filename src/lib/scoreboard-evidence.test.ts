import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NbaGame, ScheduleGame } from "./nba-contracts";
import projection from "@/data/schedule-projection-revision.json";
import { isCredibleScoreboardFinal as credible, isPrematureScheduleResult, minimumScheduleFinalDuration } from "./scoreboard-final";
import { bindScheduleFinalTimes, getScoreboardRowConflict, wasPrematureScheduleFinal } from "./scoreboard-evidence";

const now=Date.parse("2026-12-15T04:00:00Z"), date="2026-12-14";
const tipoff="2026-12-15T03:00:00Z", id="0022600241";
const team=(teamId:number,teamTricode:string,score:number)=>({teamId,teamTricode,score,teamCity:teamTricode,
  teamName:teamTricode,teamSlug:"",wins:0,losses:0,seed:0});
const original:NbaGame={gameId:id,gameCode:"20261214/LALBOS",gameStatus:3,gameStatusText:"Final",gameTimeUTC:tipoff,
  gameEt:"2026-12-14T22:00:00",homeTeam:team(1610612738,"BOS",110),awayTeam:team(1610612747,"LAL",102)};
const other:NbaGame={...original,gameId:"0022600242",gameCode:"20261214/NYKHOU",
  homeTeam:team(1610612745,"HOU",119),awayTeam:team(1610612752,"NYK",109)};
const changed=(score:number):NbaGame=>({...original,homeTeam:{...original.homeTeam,score}});
const header=(delta:number)=>new Date(now+delta).toUTCString();
const board=(rows:NbaGame[],delta?:number,age?:string)=>Response.json({scoreboard:{gameDate:date,games:rows}},
  {headers:{...(delta===undefined?{}:{Date:header(delta)}),...(age===undefined?{}:{Age:age})}});
const setTime=(delta:number)=>vi.setSystemTime(now+delta);

beforeEach(()=>{
  vi.resetModules();
  vi.useFakeTimers({toFake:["Date"]});
  setTime(0);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL","http://localhost");
  vi.stubGlobal("fetch",vi.fn(async()=>{throw new Error("Unexpected live transport");}));
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();vi.unstubAllGlobals();});

describe("original scoreboard evidence",()=>{
  it.each([false,true])("rejects both conflicting same-ID rows regardless of insertion order (%s)",async reverse=>{
    const conflict={...changed(111),homeTeam:team(1610612765,"DET",111)};
    const rows=reverse?[conflict,original,other]:[original,conflict,other];
    vi.stubGlobal("fetch",vi.fn(async()=>board(rows,0)));
    const [{getTodayScoreboard},proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const raw=await getTodayScoreboard();
    expect(raw).toEqual(rows);
    expect(proof.getScoreboardRowConflict(raw,raw[0])).toBe("duplicate-id");
    expect(proof.getScoreboardRowConflict(raw,raw[1])).toBe("duplicate-id");
    expect(proof.getScoreboardRowConflict(raw,raw[2])).toBeNull();
    expect(proof.getScoreboardRowConflict(raw,structuredClone(raw[2]))).toBe("different-row");
  });

  it("allows otherwise indistinguishable duplicate finals to be coalesced without changing the raw rows",async()=>{
    const clone={...original,homeTeam:{...original.homeTeam}};
    const raw=[original,clone,other];
    expect(getScoreboardRowConflict(raw,raw[0])).toBeNull();
    expect(getScoreboardRowConflict(raw,raw[1])).toBeNull();
    expect(raw).toHaveLength(3);
  });

  it("admits ordered score corrections after 30 seconds without renewing the old signature's watermark",async()=>{
    const corrected=changed(112),later=changed(109);
    const responses=[board([original,other],0),board([corrected,other],45_000),
      board([original,other],80_000),board([later,other],70_000,"11")];
    const fetcher=vi.fn(async()=>responses.shift()!);
    vi.stubGlobal("fetch",fetcher);
    const [{getTodayScoreboard},proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const first=await getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(first,first[0])).toBeNull();
    setTime(45_000);
    const accepted=await getTodayScoreboard();
    expect(accepted).toEqual([corrected,other]);
    expect(proof.getScoreboardRowConflict(accepted,accepted[0])).toBeNull();
    expect(proof.getScoreboardRowConflict(first,first[0])).toBe("older-final");
    setTime(80_000);
    const replayed=await getTodayScoreboard();
    expect(replayed).toEqual([original,other]);
    expect(proof.getScoreboardRowConflict(replayed,replayed[0])).toBe("older-final");
    expect(proof.getScoreboardRowConflict(replayed,replayed[1])).toBeNull();
    setTime(81_000);
    const legitimate=await getTodayScoreboard();
    expect(legitimate).toEqual([later,other]);
    expect(proof.getScoreboardRowConflict(legitimate,legitimate[0])).toBeNull();
    expect(proof.getScoreboardRowConflict(accepted,accepted[0])).toBe("older-final");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("keeps a first apparently valid untimed final but does not adopt a conflicting score with no comparable clock",async()=>{
    const conflicting=changed(108);
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(board([original,other])).mockResolvedValueOnce(board([conflicting,other])));
    const [{getTodayScoreboard},proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const prior=await getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(prior,prior[0])).toBeNull();
    setTime(60_000);
    const raw=await getTodayScoreboard();
    expect(raw).toEqual([conflicting,other]);
    expect(proof.getScoreboardRowConflict(raw,raw[0])).toBe("uncertain-final-order");
    expect(proof.getScoreboardRowConflict(raw,raw[1])).toBeNull();
    expect(proof.getScoreboardRowConflict(prior,prior[0])).toBeNull();
  });

  it("does not let a delayed lower-revision response replace a settled correction",async()=>{
    const old=Promise.withResolvers<Response>();
    const faster=changed(115), delayed=changed(109);
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(board([original,other],0)).mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(board([faster,other],2_000)));
    const [{getTodayScoreboard},proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    await getTodayScoreboard();
    setTime(1_000);
    const pending=getTodayScoreboard();
    setTime(2_000);
    const settled=await getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(settled,settled[0])).toBeNull();
    setTime(3_000);
    old.resolve(board([delayed,other],3_000));
    const late=await pending;
    expect(late).toEqual([delayed,other]);
    expect(proof.getScoreboardRowConflict(late,late[0])).toBe("uncertain-final-order");
    expect(proof.getScoreboardRowConflict(late,late[1])).toBeNull();
    expect(proof.getScoreboardRowConflict(settled,settled[0])).toBeNull();
  });

  it("does not make a confirmed final eligible to revert to scheduled or live in the original board",async()=>{
    const preview={...original,gameStatus:1,gameStatusText:"Scheduled"};
    const replay={...original,gameStatus:2,gameStatusText:"Q3 5:39"};
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(board([original,other],0))
      .mockResolvedValueOnce(board([preview,other],1_000)).mockResolvedValueOnce(board([replay,other],2_000)));
    const [{getTodayScoreboard},proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    await getTodayScoreboard();
    setTime(1_000);
    const scheduled=await getTodayScoreboard();
    expect(scheduled).toEqual([preview,other]);
    expect(proof.getScoreboardRowConflict(scheduled,scheduled[0])).toBe("older-final");
    setTime(2_000);
    const inProgress=await getTodayScoreboard();
    expect(inProgress).toEqual([replay,other]);
    expect(proof.getScoreboardRowConflict(inProgress,inProgress[0])).toBe("older-final");
    expect(proof.getScoreboardRowConflict(inProgress,inProgress[1])).toBeNull();
  });

  it("rejects a different opponent on a known ID even if the replacement clock is newer",async()=>{
    const switched={...original,gameCode:"20261214/NYKBOS",awayTeam:team(1610612752,"NYK",102)};
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(board([original,other],0))
      .mockResolvedValueOnce(board([switched,other],2_000)));
    const [{getTodayScoreboard},proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    await getTodayScoreboard();
    setTime(2_000);
    const raw=await getTodayScoreboard();
    expect(raw).toEqual([switched,other]);
    expect(proof.getScoreboardRowConflict(raw,raw[0])).toBe("identity-conflict");
    expect(proof.getScoreboardRowConflict(raw,raw[1])).toBeNull();
  });
});
describe("opaque withheld schedule evidence",()=>{
  it("only matches the original two-field placeholder to the same tipoff and home/away official IDs",async()=>{
    const game:ScheduleGame={...original,gameStatus:2,gameStatusText:"Q2",gameDateTimeUTC:tipoff};
    const fetcher=vi.fn(async(input:string|URL)=>{
      const url=new URL(input);
      expect(url.pathname).toBe("/api/schedule-slim");
      return Response.json({...projection,seasonYear:"2026",coverage:{source:"nba-schedule",season:"2026-27"},
        dates:[{gameDate:"12/14/2026 00:00:00",games:[game]}]}, {headers:{"X-NBA-Schedule-Observed-At":String(now-30_000)}});
    });
    vi.stubGlobal("fetch",fetcher);
    const [api,proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const schedule=await api.getFullSchedule();
    const placeholders=api.getWithheldScheduleLiveGames(schedule);
    expect(placeholders).toEqual([{gameId:id,gameDateTimeUTC:tipoff}]);
    expect(Reflect.ownKeys(placeholders[0]).sort()).toEqual(["gameDateTimeUTC","gameId"]);
    expect(JSON.stringify(placeholders[0])).not.toMatch(/score|team/i);
    const held=placeholders[0];
    expect(proof.matchesWithheldScheduleLiveGame(held,{...original,gameTimeUTC:"2026-12-15T03:00:00+00:00"})).toBe(true);
    expect(proof.matchesWithheldScheduleLiveGame({...held},original)).toBe(false);
    expect(proof.matchesWithheldScheduleLiveGame(held,{...original,homeTeam:original.awayTeam,awayTeam:original.homeTeam})).toBe(false);
    expect(proof.matchesWithheldScheduleLiveGame(held,{...original,awayTeam:team(1610612752,"NYK",102)})).toBe(false);
    expect(proof.matchesWithheldScheduleLiveGame(held,{...original,gameTimeUTC:"2026-12-15T03:01:00Z"})).toBe(false);
    expect(proof.matchesWithheldScheduleLiveGame(held,other)).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("declared day and elapsed terminal evidence",()=>{
  it("does not confirm a new declared ET date with only previous-date scores; that older live row may still be used",async()=>{
    const nextDate="2026-12-15";
    const midnight=Date.parse("2026-12-15T05:02:00Z");
    const continuing={...original,gameStatus:2,gameStatusText:"Q4 1:51"};
    vi.setSystemTime(midnight);
    vi.stubGlobal("fetch",vi.fn(async()=>Response.json({scoreboard:{gameDate:nextDate,games:[continuing]}},
      {headers:{Date:new Date(midnight).toUTCString()}})));
    const [api,proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const raw=await api.getTodayScoreboard();
    expect(api.getScoreboardSourceDate(raw)).toBe(nextDate);
    expect(raw).toEqual([continuing]);
    expect(api.getScoreboardLiveObservedAt(raw,raw[0])).toBe(midnight);
    expect(proof.canScoreboardConfirmDate(raw,nextDate)).toBe(false);
    expect(proof.canScoreboardConfirmDate(raw,date)).toBe(true);
    expect(proof.canScoreboardConfirmDate([],nextDate)).toBe(true);
    expect(proof.canScoreboardConfirmDate([other,{...other,gameTimeUTC:"2026-12-15T05:01:00Z",gameId:"0022600315"}],nextDate)).toBe(true);
  });

  it.each(["002","004"])("does not let an impossible early %s terminal revoke actual live evidence",async prefix=>{
    const sample={...original,gameId:prefix+original.gameId.slice(3),gameTimeUTC:new Date(now-1000).toISOString(),
      gameStatus:2,gameStatusText:"Q1 11:59",homeTeam:{...original.homeTeam,score:0},awayTeam:{...original.awayTeam,score:0}};
    const disputed={...sample,gameStatus:3,gameStatusText:"Final",homeTeam:{...sample.homeTeam,score:2}};
    const progress={...sample,gameStatusText:"Q1 11:56",homeTeam:{...sample.homeTeam,score:1}};
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(board([sample],0)).mockResolvedValueOnce(board([disputed],1_000))
      .mockResolvedValueOnce(board([progress],2_000)));
    const api=await import("./api");
    const previous=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(previous,previous[0])).toBe(now);
    setTime(1_000);
    const raw=await api.getTodayScoreboard();
    expect(raw).toEqual([disputed]);
    expect(api.isCredibleScoreboardFinal(raw[0],now+1_000)).toBe(false);
    expect(api.getScoreboardLiveObservedAt(previous,previous[0])).toBe(now);
    setTime(2_000);
    const next=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(next,next[0])).toBe(now+2_000);
  });

  it("honors exact regulation and documented overtime lower limits without a guessed waiting period",()=>{
    const frames=Array.from({length:6},(_,index)=>({period:index+1,periodType:index<4?"REGULAR":"OVERTIME",score:20}));
    const overtime={...original,gameStatusText:"Final/2OT",homeTeam:{...original.homeTeam,periods:frames},
      awayTeam:{...original.awayTeam,periods:frames}};
    const tip=Date.parse(tipoff);
    expect(credible(original,tip+48*60_000-1)).toBe(false);
    expect(credible(original,tip+48*60_000)).toBe(true);
    expect(credible(overtime,tip+58*60_000-1)).toBe(false);
    expect(credible(overtime,tip+58*60_000)).toBe(true);
    expect(credible({...overtime,gameStatusText:"Final/OT"},tip+60*60_000)).toBe(false);
  });
});

describe("shared minimum duration for NBA schedule and scoreboard finals",()=>{
  const min=60_000;
  const start=Date.parse(tipoff);
  const frames=(...numbers:number[])=>numbers.map(period=>({period,periodType:period<=4?"REGULAR":"OVERTIME",score:20}));
  type Periods=NbaGame["homeTeam"]["periods"];
  function result(status:string, home?:Periods, away?:Periods, gameId=id):NbaGame{
    return {...original,gameId,gameStatusText:status,
      homeTeam:{...original.homeTeam,periods:home},awayTeam:{...original.awayTeam,periods:away}};
  }
  const schedule=(row:NbaGame):ScheduleGame=>({...row,gameDateTimeUTC:row.gameTimeUTC});
  function check(row:NbaGame, elapsed:number, expected:boolean){
    const observedAt=Date.parse(row.gameTimeUTC)+elapsed;
    const scheduled=schedule(row);
    const datestr=row.gameCode.slice(0,8), gameDate=`${datestr.slice(4,6)}/${datestr.slice(6,8)}/${datestr.slice(0,4)} 00:00:00`;
    const marks=bindScheduleFinalTimes([{gameDate,games:[scheduled]}],observedAt);
    expect(isPrematureScheduleResult(scheduled,observedAt)).toBe(!expected);
    expect(credible(row,observedAt)).toBe(expected);
    expect(marks.prematureFinalIds).toEqual(expected?undefined:[row.gameId]);
    expect(wasPrematureScheduleFinal(scheduled)).toBe(!expected);
  }

  it.each([
    ["Final",0,48],
    ["Final/OT",1,53],
    ["Final/2OT",2,58],
    ["Final (3OT)",3,63],
  ] as const)("shares the exact last millisecond and inclusive lower bound for %s", (label,count,bound)=>{
    const scores=frames(...Array.from({length:4+count},(_,i)=>i+1));
    const row=result(label,scores,scores);
    expect(minimumScheduleFinalDuration(schedule(row))).toBe(bound*min);
    if(count===2)check(row,49*min,false);
    check(row,bound*min-1,false);
    check(row,bound*min,true);
  });
  it("also reads explicitly typed overtime periods behind a plain Final label",()=>{
    const detailed=frames(1,2,3,4,5,6);
    const row=result("Final",detailed,detailed);
    check(row,58*min-1,false);
    check(row,58*min,true);
  });
  it("allows one detailed side and preserves duration for older files without period data",()=>{
    const row=result("Final/2OT",frames(1,2,3,4,5,6));
    check(row,58*min-1,false);
    check(row,58*min,true);
    const old={...result("Final/2OT",undefined,[],"0042500405"),gameCode:"20260612/LALBOS",gameTimeUTC:"2026-06-13T02:00:00Z"};
    expect(minimumScheduleFinalDuration(schedule(old))).toBe(48*min);
    check(old,48*min-1,false);
    check(old,48*min,true);
  });
  it.each(["gap","different-side","normal-vs-OT","label-vs-periods"] as const)(
    "refuses contradictory overtime evidence rather than falling back to 48m (%s)", kind=>{
      const good=frames(1,2,3,4,5,6);
      const ambiguous=kind==="gap"?result("Final/2OT",frames(1,2,3,4,6),good):
        kind==="different-side"?result("Final/2OT",good,frames(1,2,3,4,5)):
        kind==="normal-vs-OT"?result("Final/2OT",good,good.map(p=>p.period===6?{...p,periodType:"REGULAR"}:p)):
        result("Final/OT",good,good);
      expect(minimumScheduleFinalDuration(schedule(ambiguous))).toBeNull();
      check(ambiguous,65*min,false);
    },
  );
  it("does not invent a regulation minimum for a valid nonstandard match",()=>{
    const game=result("Final",undefined,[],"0032600001");
    expect(minimumScheduleFinalDuration(schedule(game))).toBe(0);
    check(game,10*min,true);
  });
  it("caps explicit overtime evidence at 20 without treating impossible counts as regulation",()=>{
    const twenty=frames(...Array.from({length:24},(_,i)=>i+1));
    const limit=result("Final/20OT",twenty);
    expect(minimumScheduleFinalDuration(schedule(limit))).toBe(148*min);
    check(limit,148*min-1,false);
    check(limit,148*min,true);
    const outside=result("Final/21OT",[...twenty,...frames(25)]);
    expect(minimumScheduleFinalDuration(schedule(outside))).toBeNull();
    check(outside,200*min,false);
  });
  it("does not promote an invalid source clock, real LIVE frame or timezone-less start to a timing decision",()=>{
    const row=result("Final/2OT",frames(1,2,3,4,5,6));
    const scheduled:ScheduleGame={...row,gameDateTimeUTC:row.gameTimeUTC};
    expect(isPrematureScheduleResult(scheduled,NaN)).toBe(false);
    expect(isPrematureScheduleResult({...scheduled,gameStatus:2},start+49*min)).toBe(false);
    expect(isPrematureScheduleResult({...scheduled,gameDateTimeUTC:"2026-12-15T03:00:00"},start+49*min)).toBe(false);
    expect(isPrematureScheduleResult({...scheduled,gameDateTimeUTC:"2026-12-15T03:00:00+00:00"},start+49*min)).toBe(true);
    expect(credible(row,NaN)).toBe(false);
  });
});

describe("same-identity known terminal evidence for other read paths",()=>{
  const scheduled=(g:NbaGame, overrides:Partial<ScheduleGame>={}):ScheduleGame=>({
    ...g,gameDateTimeUTC:g.gameTimeUTC,...overrides,
  });
  function projectionFor(games:ScheduleGame[], delta:number) {
    return Response.json({...projection,seasonYear:"2026",coverage:{source:"nba-schedule",season:"2026-27"},
      dates:[{gameDate:"12/14/2026 00:00:00",games}]},{headers:{"X-NBA-Schedule-Observed-At":String(now+delta)}});
  }
  const liveCard=scheduled(original,{gameStatus:2,gameStatusText:"Q3 7:40",
    homeTeam:{...original.homeTeam,score:68},awayTeam:{...original.awayTeam,score:65}});
  const watch=(scoreboards:Response[], scheduleBody:()=>Response)=>{
    const fetcher=vi.fn(async(input:URL|string)=>{
      const url=new URL(input);
      if (url.pathname.endsWith("/todaysScoreboard_00.json")) return scoreboards.shift()!;
      if (url.pathname==="/api/schedule-slim") return scheduleBody();
      throw new Error("Unexpected offline provider route");
    });
    vi.stubGlobal("fetch",fetcher);
    return fetcher;
  };

  it("finds a confirmed same-game terminal when the official read fails, not for another identity",async()=>{
    const independent=scheduled(other);
    const transport=watch([board([original],0),new Response(null,{status:403})],()=>projectionFor([liveCard],0));
    const [api,proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const seen=await api.getTodayScoreboard();
    expect(seen).toEqual([original]);
    setTime(2_000);
    expect(await api.getTodayScoreboard()).toEqual([]);
    const schedule=await api.getFullSchedule();
    const game=schedule.flatMap(day=>day.games).find(row=>row.gameId===id)!;
    expect(game).toMatchObject({gameStatus:2,homeTeam:{score:68},awayTeam:{score:65}});
    expect(proof.getKnownScoreboardFinalState(game)).toBe("nonfinal-after-final");
    expect(proof.getKnownScoreboardFinalState(scheduled(original,{gameDateTimeUTC:"2026-12-15T03:00:00+00:00"}))).toBe("matches-final");
    expect(proof.getKnownScoreboardFinalState(scheduled(original,{gameDateTimeUTC:"2026-12-15T03:00:01Z"}))).toBeNull();
    expect(proof.getKnownScoreboardFinalState(scheduled(original,{homeTeam:original.awayTeam,awayTeam:original.homeTeam}))).toBeNull();
    expect(proof.getKnownScoreboardFinalState(independent)).toBeNull();
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("will not certify a reverted, unarchived schedule final or reveal a replacement score",async()=>{
    const transport=watch([board([original],0),board([changed(112)],2_000),board([original],3_000)],
      ()=>projectionFor([scheduled(original)],0));
    const [api,proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    await api.getTodayScoreboard();
    setTime(2_000);
    const correction=await api.getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(correction,correction[0])).toBeNull();
    setTime(3_000);
    const replay=await api.getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(replay,replay[0])).toBe("older-final");
    const schedule=await api.getFullSchedule();
    const candidate=schedule.flatMap(day=>day.games).find(row=>row.gameId===id)!;
    expect(candidate.homeTeam.score).toBe(110);
    expect(proof.getKnownScoreboardFinalState(candidate)).toBe("conflicts-final");
    expect(proof.getKnownScoreboardFinalState(scheduled(changed(112)))).toBe("matches-final");
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it.each([false,true])("does not let the wrong team pairing keep the ID from an independently anchored true final (%s)",async scheduleFirst=>{
    const wrong={...original,gameCode:"20261214/NYKHOU",homeTeam:other.homeTeam,awayTeam:other.awayTeam};
    const transport=watch([board([wrong],0),board([original],2_000)],()=>projectionFor([liveCard],-30_000));
    const [api,proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const readAnchor=async()=>{
      const slates=await api.getFullSchedule();
      const [hidden]=api.getWithheldScheduleLiveGames(slates);
      expect(hidden).toEqual({gameId:id,gameDateTimeUTC:tipoff});
      expect(proof.matchesWithheldScheduleLiveGame(hidden,wrong)).toBe(false);
      expect(proof.matchesWithheldScheduleLiveGame(hidden,original)).toBe(true);
    };
    if(scheduleFirst) await readAnchor();
    const bad=await api.getTodayScoreboard();
    expect(bad).toEqual([wrong]);
    if(!scheduleFirst) await readAnchor();
    expect(proof.getScoreboardRowConflict(bad,bad[0])).toBe("identity-conflict");
    expect(proof.getKnownScoreboardFinalState(scheduled(wrong))).toBeNull();
    setTime(2_000);
    const verified=await api.getTodayScoreboard();
    expect(verified).toEqual([original]);
    expect(proof.getScoreboardRowConflict(verified,verified[0])).toBeNull();
    expect(proof.getKnownScoreboardFinalState(scheduled(original))).toBe("matches-final");
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("anchors an initially untimed exact final once; later repeats do not displace a proven correction",async()=>{
    const correction=changed(112);
    const transport=watch([board([original]),board([original],20_000),board([original],35_000),
      board([correction],30_000,"6"),board([original],40_000)],()=>projectionFor([],0));
    const [api,proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const initial=await api.getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(initial,initial[0])).toBeNull();
    setTime(20_000);
    const anchored=await api.getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(anchored,anchored[0])).toBeNull();
    setTime(35_000);
    const repeat=await api.getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(repeat,repeat[0])).toBeNull();
    setTime(36_000);
    const newer=await api.getTodayScoreboard();
    expect(newer).toEqual([correction]);
    expect(proof.getScoreboardRowConflict(newer,newer[0])).toBeNull();
    expect(proof.getScoreboardRowConflict(initial,initial[0])).toBe("older-final");
    setTime(40_000);
    const old=await api.getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(old,old[0])).toBe("older-final");
    expect(transport).toHaveBeenCalledTimes(5);
  });
});

describe("terminal validity belongs to the source clock, not a delayed receipt",()=>{
  it("rejects a one-second terminal frame received after the floor, then accepts a genuinely later identical result",async()=>{
    const start=Date.parse("2026-12-15T04:05:00Z"), recv=Date.parse("2026-12-15T05:10:00Z");
    const gameTimeUTC=new Date(start).toISOString();
    const known={...original,gameTimeUTC,gameStatus:2,gameStatusText:"Q1 11:59",
      homeTeam:{...original.homeTeam,score:0},awayTeam:{...original.awayTeam,score:0}};
    const timedFinal={...original,gameTimeUTC,homeTeam:{...original.homeTeam,score:105},awayTeam:{...original.awayTeam,score:98}};
    vi.setSystemTime(start+1_000);
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(board([known],start+1_000-now))
      .mockResolvedValueOnce(board([timedFinal],start+1_000-now,"3899"))
      .mockResolvedValueOnce(board([timedFinal],recv+60_000-now)));
    const [api,proof]=await Promise.all([import("./api"),import("./scoreboard-evidence")]);
    const active=await api.getTodayScoreboard();
    expect(api.getScoreboardLiveObservedAt(active,active[0])).toBe(start+1_000);
    vi.setSystemTime(recv);
    const early=await api.getTodayScoreboard();
    expect(early).toEqual([timedFinal]);
    expect(proof.getScoreboardRowConflict(early,early[0])).toBe("terminal-timing");
    expect(proof.getKnownScoreboardFinalState({...timedFinal,gameDateTimeUTC:gameTimeUTC})).toBeNull();
    vi.setSystemTime(recv+60_000);
    const verified=await api.getTodayScoreboard();
    expect(proof.getScoreboardRowConflict(verified,verified[0])).toBeNull();
    expect(proof.getKnownScoreboardFinalState({...timedFinal,gameDateTimeUTC:gameTimeUTC})).toBe("matches-final");
  });
});

describe("scope-limited terminal identities for independent provider matching", () => {
  const scheduled: ScheduleGame = { ...original, gameDateTimeUTC: tipoff, gameStatus: 2 };
  it("requires an accepted terminal and the original withheld identity, without exporting scores", async () => {
    const proof = await import("./scoreboard-evidence");
    const placeholder = proof.createWithheldSchedulePlaceholder({
      gameId: id, gameDateTimeUTC: tipoff, homeTeam: {teamId: scheduled.homeTeam.teamId}, awayTeam: {teamId: scheduled.awayTeam.teamId},
    });
    expect(proof.getKnownScoreboardTerminalIdentities([scheduled, placeholder])).toEqual([]);
    proof.rememberKnownScoreboardFinal(original);
    const identity = { nbaGameId: id, season: "2026-27", phase: "regular", gameDateTimeUTC: tipoff,
      homeTeamId: scheduled.homeTeam.teamId, awayTeamId: scheduled.awayTeam.teamId };
    expect(proof.getKnownScoreboardTerminalIdentities([scheduled, placeholder])).toEqual([identity]);
    expect(proof.getKnownScoreboardTerminalIdentities([placeholder])).toEqual([identity]);
    expect(proof.getKnownScoreboardTerminalIdentities([{...placeholder}])).toEqual([]);
    expect(Reflect.ownKeys(placeholder).sort()).toEqual(["gameDateTimeUTC","gameId"]);
    proof.forgetKnownScoreboardFinal(id);
    expect(proof.getKnownScoreboardTerminalIdentities([scheduled, placeholder])).toEqual([]);
  });

  it("does not bind an ambiguous identifier or another team, phase, season or instant", async () => {
    const proof = await import("./scoreboard-evidence");
    proof.rememberKnownScoreboardFinal(original);
    const wrongRoles = { ...scheduled, homeTeam: scheduled.awayTeam, awayTeam: scheduled.homeTeam };
    const wrongTime = { ...scheduled, gameDateTimeUTC: "2026-12-15T03:01:00Z" };
    const equivalent = { ...scheduled, gameDateTimeUTC: "2026-12-14T22:00:00-05:00" };
    const otherId = { ...scheduled, gameId: other.gameId };
    expect(proof.getKnownScoreboardTerminalIdentities([equivalent])).toHaveLength(1);
    expect(proof.getKnownScoreboardTerminalIdentities([wrongRoles])).toEqual([]);
    expect(proof.getKnownScoreboardTerminalIdentities([wrongTime])).toEqual([]);
    expect(proof.getKnownScoreboardTerminalIdentities([scheduled, wrongRoles])).toEqual([]);
    expect(proof.getKnownScoreboardTerminalIdentities([scheduled, otherId])).toEqual([]);
    for (const gameId of ["0042600241", "0022500241"]) {
      proof.rememberKnownScoreboardFinal({...original,gameId});
      expect(proof.getKnownScoreboardTerminalIdentities([{...scheduled,gameId}])).toEqual([]);
    }
  });
});
