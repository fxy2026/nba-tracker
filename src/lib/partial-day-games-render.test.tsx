import { createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTranslations } from "@/locales";
import type { ScheduleGame } from "./nba-contracts";
import type { EspnScoreGame, EspnScoreboardView } from "./espn-scoreboard";
import { TEAM_META } from "./teams";

const hooks = vi.hoisted(() => ({
  values: [] as unknown[], cursor: 0, effects: [] as (() => void | (() => void))[],
  locale: "en" as "en" | "zh",
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState(initial: unknown) {
    const i=hooks.cursor++;
    if (!(i in hooks.values)) hooks.values[i]=typeof initial==="function" ? initial() : initial;
    return [hooks.values[i], (next: unknown) => { hooks.values[i]=typeof next==="function" ? next(hooks.values[i]) : next; }];
  },
  useRef(initial: unknown) {
    const i=hooks.cursor++;
    if (!(i in hooks.values)) hooks.values[i]={current:initial};
    return hooks.values[i];
  },
  useCallback: (f:unknown) => f,
  useMemo: (f:()=>unknown) => f(),
  useEffect: (f:()=>void|(()=>void)) => { hooks.effects.push(f); },
}));
vi.mock("@/components/LocaleProvider", () => ({ useLocale: () => ({ locale: hooks.locale,t:getTranslations(hooks.locale) }) }));
vi.mock("@/components/LiveScoreRefresher", () => ({ default: () => null }));
vi.mock("@/components/TodayStars", () => ({ default: () => null }));
vi.mock("@/components/TeamLogo", () => ({default:()=>null}));
vi.mock("@/components/GameCard", () => ({default:({game,stale}:{game:ScheduleGame;stale?:boolean})=><a href={`/game/${game.gameId}`} data-away={game.awayTeam.score} data-stale={stale||undefined}>{game.gameId}</a>}));
import GameCard from "@/components/GameCard";
import GamesList from "@/components/GamesList";
import LiveScoreRefresher from "@/components/LiveScoreRefresher";
import ScoreTicker from "@/components/ScoreTicker";

const date = "2026-12-15", sg = "Asia/Singapore", ny = "America/New_York";
const savedId = "0022699999", otherId = "0022699998";
const game = (id:string) => ({
  gameId:id,gameStatus:3,gameStatusText:"Final",gameCode:"20261214/NYKSAS",gameDateTimeUTC:"2026-12-15T00:30:00Z",
  awayTeam:{teamTricode:"NYK",score:124},homeTeam:{teamTricode:"SAS",score:91},
});
function provider(day = date, zone = sg, eventId = "90001", retrievedAtUTC="2026-12-15T01:00:00.000Z"): EspnScoreboardView {
  return {
    source:"espn",state:"ready",date:day,timeZone:zone,retrievedAtUTC,
    games:[{source:"espn",eventId,key:"espn:"+eventId,tipoffUTC:day+"T12:00:00.000Z",
      seasonYear:2027,seasonType:2,status:"live",statusText:"Q2",sourceUrl:`https://www.espn.com/nba/game/_/gameId/${eventId}`,
      away:{id:"13",name:"Los Angeles",abbreviation:"LAL",tricode:"LAL",score:67},
      home:{id:"2",name:"Boston",abbreviation:"BOS",tricode:"BOS",score:62}}],
  };
}
// Synthetic same-slate provider identity; its scores and display names may
// disagree with the authoritative terminal NBA result.
const newFinal = {
  ...game(otherId), gameCode:"20261214/LALBOS",gameDateTimeUTC:"2026-12-15T02:30:00Z",
  awayTeam:{teamId:TEAM_META.LAL.teamId,teamTricode:"LAL",score:115},
  homeTeam:{teamId:TEAM_META.BOS.teamId,teamTricode:"BOS",score:109},
};
const proof = {
  nbaGameId:otherId,season:"2026-27",phase:"regular",gameDateTimeUTC:newFinal.gameDateTimeUTC,
  awayTeamId:newFinal.awayTeam.teamId,homeTeamId:newFinal.homeTeam.teamId,
};
const sameGame = (eventId = "90001", patch: Partial<EspnScoreGame> = {}): EspnScoreGame => ({
  ...provider().games[0],eventId,key:"espn:"+eventId,sourceUrl:"https://www.espn.com/nba/game/_/gameId/"+eventId,
  tipoffUTC:"2026-12-15T02:30:00.000Z",status:"final",statusText:"Final",...patch,
});
const reply = (data: ReturnType<typeof game>[], espn?: EspnScoreboardView, espnSupplemental?: boolean,
  archivedFinalGameIds = espnSupplemental ? data.filter(row=>row.gameStatus===3).map(row=>row.gameId) : [],
  archivedFinalIdentities?: unknown) =>
  ({ok:true,json:async()=>({data,espn,espnSupplemental,archivedFinalGameIds,archivedFinalIdentities})}) as Response;
const fetcher = vi.fn<typeof fetch>();
const clockCleanups: (() => void)[] = [];
const settle = async () => { for(let i=0;i<12;i++)await Promise.resolve(); };
const mismatch = (id:string) => "https://www.espn.com/nba/game/_/gameId/"+id;

function render(day=date,zone=sg) {
  hooks.cursor=0;
  hooks.effects=[];
  const tree=GamesList({selectedDate:day,timeZone:zone,isToday:false});
  return {tree,html:renderToStaticMarkup(tree)};
}
type NodeProps = {children?:ReactNode;onRefresh?:()=>void;onClick?:()=>void;hidden?:boolean;hasLiveGames?:boolean};
function children(node:ReactNode): ReactElement<NodeProps>[] {
  if(Array.isArray(node)) return node.flatMap(children);
  if(!isValidElement<NodeProps>(node)) return [];
  return [node,...children(node.props.children)];
}
const refresh=(tree:ReactNode)=>children(tree).find(x=>x.type===LiveScoreRefresher)?.props.onRefresh!();
function start(day=date,zone=sg) {
  render(day,zone);
  return hooks.effects[0]();
}
beforeEach(()=>{
  hooks.values=[];
  hooks.locale="en";
  fetcher.mockReset();
  vi.stubGlobal("fetch",fetcher);
});
afterEach(()=>{clockCleanups.splice(0).forEach(cleanup=>cleanup());vi.unstubAllGlobals();vi.useRealTimers();});

describe("separate NBA and supplemental ESPN groups",()=>{
  it.each(["en", "zh"] as const)("does not replace a confirmed final by a matching LIVE from a different worker (%s)", async locale => {
    hooks.locale=locale;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T05:00:00.000Z"));
    const delayed=sameGame("90001",{status:"live",statusText:"Q2 6:04"});
    const different=sameGame("90002",{status:"live",statusText:"Q4",tipoffUTC:"2026-12-15T04:00:00.000Z"});
    const fallback={...provider(date,sg,"90001",new Date().toISOString()),games:[delayed,different]};
    // Keep the list-level checks separate: both the fallback notice and
    // the actual card may say "previously confirmed" for different reasons.
    const {default:RealGameCard}=await vi.importActual<typeof import("@/components/GameCard")>("@/components/GameCard");
    function checkFinal({tree,html}:ReturnType<typeof render>,pending?:number) {
      const cards=children(tree).filter(node=>node.type===GameCard);
      expect(cards).toHaveLength(1);
      const [card]=cards;
      if (!isValidElement<ComponentProps<typeof GameCard>>(card)) throw new Error("Expected a game card");
      expect(html).toContain('data-away="115"');
      const actual=renderToStaticMarkup(<RealGameCard {...card.props}/>);
      expect(actual).toContain('href="/game/'+otherId);
      expect(actual).toContain('aria-label="LAL 115 vs BOS 109 — ');
      const label=locale==="zh"?"上次确认的终场 · 暂无法确认更新":"Previously confirmed final · Update not verified";
      const received=locale==="zh"?"收到的待核比分：":"Received score awaiting verification:";
      if (pending===undefined) {
        expect(actual).not.toContain(label);
        expect(actual).not.toContain(received);
        return;
      }
      expect(actual).toContain('aria-label="LAL 115 vs BOS 109 — '+label+'"');
      expect(actual.split(received)).toHaveLength(2);
      expect(actual).toContain(locale==="zh"
        ? received+"客队 LAL "+pending+"，主队 BOS 109"
        : received+" away LAL "+pending+", home BOS 109");
      expect(actual).not.toContain("Q2 6:04");
    }
    const corrected={...newFinal,awayTeam:{...newFinal.awayTeam,score:116}};
    fetcher.mockResolvedValueOnce(reply([newFinal])).mockResolvedValueOnce(reply([corrected]))
      .mockResolvedValueOnce(reply([],fallback)).mockResolvedValueOnce(reply([], {...fallback,games:[delayed]}))
      .mockResolvedValueOnce(reply([{...newFinal,awayTeam:{...newFinal.awayTeam,score:114}}]));
    start();await settle();
    checkFinal(render());
    refresh(render().tree);await settle();
    checkFinal(render(),116);
    for (const alsoDifferent of [true,false]) {
      refresh(render().tree);await settle();
      const result=render();
      expect(result.html).not.toContain(mismatch("90001"));
      expect(result.html.includes(mismatch("90002"))).toBe(alsoDifferent);
      checkFinal(result,116);
      expect(result.html).not.toContain(locale==="zh"?"场已保存的 NBA 终场":"archived NBA finals");
      expect(result.html).toContain(locale==="zh"?"上次确认的终场":"previously confirmed final");
      expect(result.html).not.toContain(locale==="zh"?"未列出比赛":"ESPN lists no games");
      expect(result.html).not.toContain("Q2 6:04");
      if (alsoDifferent) {
        expect(result.html).toContain("Q4");
        expect(result.html).toContain(fallback.retrievedAtUTC);
      }
    }
    refresh(render().tree);await settle();
    const restored=render();
    checkFinal(restored,114);
    expect(restored.html).not.toContain(locale==="zh"?"上次确认的终场":"previously confirmed final");
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("keeps an independently confirmed final visible when conflicting sources leave no usable fallback",async()=>{
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T05:00:00.000Z"));
    const unavailable={...provider(),state:"unavailable" as const,games:[]};
    fetcher.mockResolvedValueOnce(reply([newFinal])).mockResolvedValueOnce(reply([],unavailable));
    start();await settle();
    refresh(render().tree);await settle();
    const {html}=render();
    expect(html).toContain('data-away="115"');
    expect(html).toContain("previously confirmed final");
    expect(html).not.toContain("archived NBA finals");
    expect(html).not.toContain("ESPN lists no games");
    expect(html).toContain("Refresh failed");
  });

  it.each([
    ["different season", {seasonYear:2026}],
    ["postseason", {seasonType:3 as const}],
    ["different time", {tipoffUTC:"2026-12-15T02:31:00Z"}],
    ["ESPN final", {status:"final" as const,statusText:"Final"}],
    ["different teams", {away:provider().games[0].home,home:provider().games[0].away}],
  ] as const)("keeps an unmatched provider event independent: %s", async (_reason, patch) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T05:00:00.000Z"));
    const other=sameGame("90001",{status:"live",statusText:"Q2",...patch});
    fetcher.mockResolvedValueOnce(reply([newFinal])).mockResolvedValueOnce(reply([],{...provider(),games:[other]}));
    start();await settle();
    refresh(render().tree);await settle();
    const {html}=render();
    expect(html).toContain(mismatch("90001"));
    expect(html).not.toContain("previously confirmed final");
  });

  it("requires exactly one matching occurrence in both sources, and a valid NBA identity",async()=>{
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T05:00:00.000Z"));
    const one=sameGame("90001",{status:"live",statusText:"Q2"});
    const two=sameGame("90002",{status:"live",statusText:"Q2"});
    for(const [nba,events] of [
      [[newFinal,{...newFinal,homeTeam:{...newFinal.homeTeam,score:108}}],[one]],
      [[newFinal,{...newFinal,gameId:savedId,gameStatus:2,gameStatusText:"Q2"}],[one]],
      [[newFinal],[one,two]],
      [[newFinal,{...newFinal,gameId:savedId}],[one]],
      [[{...newFinal,awayTeam:{...newFinal.awayTeam,teamTricode:"NYK"}}],[one]],
      [[{...newFinal,gameId:"0022599998"}],[one]],
      [[{...newFinal,gameStatus:2,gameStatusText:"Q3"}],[one]],
    ] as const) {
      hooks.values=[];
      fetcher.mockResolvedValueOnce(reply([...nba])).mockResolvedValueOnce(reply([], {...provider(),games:[...events]}));
      const cleanup=start();await settle();
      refresh(render().tree);await settle();
      const {html}=render();
      for (const event of events) expect(html).toContain(mismatch(event.eventId));
      expect(html).not.toContain("previously confirmed final");
      if (typeof cleanup==="function") cleanup();
    }
  });

  it("does not use a previous ID to silence an ambiguous new live game in the same slot",async()=>{
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T05:00:00.000Z"));
    const one=sameGame("90001",{status:"live",statusText:"Q2"});
    const distinct={...newFinal,gameId:savedId,gameStatus:2,gameStatusText:"Q2"};
    fetcher.mockResolvedValueOnce(reply([newFinal]))
      .mockResolvedValueOnce(reply([distinct],{...provider(),games:[one]},true,[]));
    start();await settle();
    refresh(render().tree);await settle();
    expect(render().html).toContain(mismatch("90001"));
    expect(render().html).not.toContain("previously confirmed final");
  });

  it("never applies a previous timezone's terminal state to another worker response", async()=>{
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T05:00:00.000Z"));
    const providerDate="2026-12-14";
    const delayed=sameGame("90001",{status:"live",statusText:"Q2"});
    const next={...provider(providerDate,ny),games:[delayed]};
    fetcher.mockResolvedValueOnce(reply([newFinal])).mockResolvedValueOnce(reply([],next));
    const cleanup=start();await settle();
    if(typeof cleanup==="function")cleanup();
    start(providerDate,ny);await settle();
    const {html}=render(providerDate,ny);
    expect(html).toContain(mismatch("90001"));
    expect(html).not.toContain('href="/game/'+otherId+'"');
    expect(html).not.toContain("previously confirmed final");
  });

  it.each(["en","zh"] as const)("shows both sources and separate links in %s",async locale=>{
    hooks.locale=locale;
    fetcher.mockResolvedValue(reply([game(savedId)],provider(),true));
    start(); await settle();
    const html=render().html;
    expect(html).toContain(`href="/game/${savedId}"`);
    expect(html).toContain(mismatch("90001"));
    expect(html).not.toContain('href="/game/90001"');
    expect(html).toContain(locale==="zh"?"场已保存的 NBA 终场":"archived NBA finals");
    expect(html).toContain(locale==="zh"?"ESPN 备用比分":"ESPN supplemental scores");
    expect(html).not.toContain(locale==="zh"?"NBA 数据暂缺":"NBA data is unavailable");
  });

  it("retains confirmed scores and last successful fallback timestamps on failures, then recovers", async()=>{
    const old=provider();
    const unavailable={...old,state:"unavailable" as const,games:[],retrievedAtUTC:"2026-12-15T02:00:00.000Z"};
    const retried=Promise.withResolvers<Response>();
    fetcher.mockResolvedValueOnce(reply([game(savedId)],old,true))
      .mockResolvedValueOnce(reply([],unavailable))
      .mockReturnValueOnce(retried.promise);
    start(); await settle();
    refresh(render().tree); await settle();
    const failed=render();
    expect(failed.html).toContain('href="/game/'+savedId+'"');
    expect(failed.html).toContain(mismatch("90001"));
    expect(failed.html).toContain(old.retrievedAtUTC);
    expect(failed.html).not.toContain(unavailable.retrievedAtUTC);
    expect(failed.html).toContain("Last known: in progress");
    expect(failed.html).toContain("Refresh failed");
    refresh(failed.tree); await settle();
    const retrying=render().html;
    expect(retrying).toContain("Last known: in progress");
    expect(retrying).toContain(old.retrievedAtUTC);
    retried.resolve(reply([game(savedId)],provider(date,sg,"90002","2026-12-15T03:00:00.000Z"),true));
    await settle();
    const recovered=render().html;
    expect(recovered).toContain(mismatch("90002"));
    expect(recovered).not.toContain(mismatch("90001"));
    expect(recovered).not.toContain("Refresh failed");
  });

  it.each(["en","zh"] as const)("only removes the newly verified stale ESPN duplicate across failures and retry (%s)", async locale => {
    hooks.locale=locale;
    const old=provider();
    const otherScores=Array.from({length:9},(_,i)=>sameGame(String(90002+i), {
      tipoffUTC:"2026-12-15T03:"+String(i).padStart(2,"0")+":00.000Z",
    }));
    const previouslyReady={...old,games:[sameGame(),...otherScores]};
    const unavailable={...old,state:"unavailable" as const,games:[],retrievedAtUTC:"2026-12-15T04:45:00.000Z"};
    const revised={...newFinal,awayTeam:{...newFinal.awayTeam,score:116}};
    const retried=Promise.withResolvers<Response>();
    fetcher.mockResolvedValueOnce(reply([game(savedId)],previouslyReady,true))
      .mockResolvedValueOnce(reply([newFinal],unavailable,true,[otherId],[proof]))
      .mockResolvedValueOnce(reply([revised],unavailable,true,[otherId],[proof]))
      .mockReturnValueOnce(retried.promise);
    start(); await settle();
    const first=render();
    expect(first.html).toContain(mismatch("90001"));
    expect((first.html.match(new RegExp("https://www.espn.com/nba/game/_/gameId/","g"))??[])).toHaveLength(10);
    const assertFailed=(html:string, score:number) => {
      expect(html).toContain('href="/game/'+savedId+'"');
      expect(html).toContain('href="/game/'+otherId+'"');
      expect(html).toContain('data-away="'+score+'"');
      expect(html).not.toContain(mismatch("90001"));
      for (const event of otherScores) expect(html).toContain(mismatch(event.eventId));
      expect((html.match(new RegExp("https://www.espn.com/nba/game/_/gameId/","g"))??[])).toHaveLength(9);
      expect(html).toContain(old.retrievedAtUTC);
      expect(html).not.toContain(unavailable.retrievedAtUTC);
      expect(html).toContain(locale==="zh"?"刷新失败，正在显示上次成功获取的 ESPN 比分。":"Refresh failed. Showing the last successfully retrieved ESPN scores.");
    };
    refresh(first.tree); await settle();
    assertFailed(render().html,115);
    refresh(render().tree); await settle();
    assertFailed(render().html,116);
    refresh(render().tree); await settle();
    assertFailed(render().html,116);
    const later={...provider(date,sg,"90101","2026-12-15T04:00:00.000Z")};
    retried.resolve(reply([game(savedId),revised],later,true,[savedId,otherId],[proof]));
    await settle();
    const recovered=render().html;
    expect(recovered).toContain(mismatch("90101"));
    expect(recovered).toContain(later.retrievedAtUTC);
    expect(recovered).not.toContain(mismatch("90001"));
    expect(recovered).not.toContain(old.retrievedAtUTC);
    expect(recovered).not.toContain(locale==="zh"?"正在显示上次成功获取":"last successfully retrieved");
  });

  it.each([
    ["no prior or current identity", undefined, [sameGame()]],
    ["an identity with wrong instant", [{...proof,gameDateTimeUTC:"2026-12-15T02:31:00Z"}], [sameGame()]],
    ["an identity with wrong season", [{...proof,season:"2025-26"}], [sameGame()]],
    ["an identity with wrong phase", [{...proof,phase:"playoffs"}], [sameGame()]],
    ["an identity with wrong away team", [{...proof,awayTeamId:TEAM_META.NYK.teamId}], [sameGame()]],
    ["a duplicate proof for NBA ID", [proof,proof], [sameGame()]],
    ["two provider events tied on one key", [proof], [sameGame(),sameGame("90002")]],
  ] as const)("keeps the sources separate on failed refresh with %s", async (_scenario,identities,scores)=>{
    const old={...provider(),games:[...scores]};
    fetcher.mockResolvedValueOnce(reply([game(savedId)],old,true))
      .mockResolvedValueOnce(reply([newFinal],{...old,state:"unavailable",games:[]},true,[otherId],identities));
    start(); await settle();
    refresh(render().tree); await settle();
    const html=render().html;
    expect(html).toContain('href="/game/'+otherId+'"');
    expect(html).toContain(old.retrievedAtUTC);
    for (const event of scores) expect(html).toContain(mismatch(event.eventId));
  });

  it("does not describe an entirely matched last successful snapshot as an ESPN empty day or phantom live", async()=>{
    const old={...provider(),games:[sameGame("90001",{status:"live",statusText:"Q2"})]};
    const failed={...old,state:"unavailable" as const,games:[]};
    fetcher.mockResolvedValueOnce(reply([game(savedId)],old,true))
      .mockResolvedValueOnce(reply([game(savedId),newFinal],failed,true,[savedId,otherId],[proof]));
    start(); await settle();
    refresh(render().tree); await settle();
    const after=render();
    expect(after.html).not.toContain(mismatch("90001"));
    expect(after.html).not.toContain("ESPN lists no games");
    expect(after.html).not.toContain("Showing the last successfully retrieved ESPN scores");
    expect(after.html).not.toContain("Last known: in progress");
    expect(after.html).toContain("Refresh failed");
    expect(after.html).toContain('href="/game/'+savedId+'"');
    expect(after.html).toContain('href="/game/'+otherId+'"');
    const refresher=children(after.tree).find(x=>x.type===LiveScoreRefresher);
    expect(refresher?.props).toMatchObject({hasLiveGames:false});
  });

  it.each([["2026-12-16",sg],[date,ny]])("does not reconcile or show a previous ESPN snapshot for a changed %s %s scope", async(day,zone)=>{
    const old={...provider(),games:[sameGame()]};
    const next={...provider(day,zone),state:"unavailable" as const,games:[],retrievedAtUTC:"2026-12-16T01:00:00.000Z"};
    fetcher.mockResolvedValueOnce(reply([game(savedId)],old,true))
      .mockResolvedValueOnce(reply([newFinal],next,true,[otherId],[proof]));
    const cancel=start(); await settle();
    if(typeof cancel==="function") cancel();
    start(day,zone); await settle();
    const html=render(day,zone).html;
    expect(html).not.toContain(mismatch("90001"));
    expect(html).not.toContain('href="/game/'+savedId+'"');
    expect(html).not.toContain(old.retrievedAtUTC);
    expect(html).toContain('href="/game/'+otherId+'"');
    expect(html).toContain("ESPN supplemental scores are unavailable");
  });

  it.each(["en","zh"] as const)("does not preserve unverified NBA live cards after both sources fail (%s)", async locale=>{
    hooks.locale=locale;
    const oldLive={...game(otherId),gameStatus:2,gameStatusText:"Q3"};
    const unavailable={...provider(),state:"unavailable" as const,games:[]};
    fetcher.mockResolvedValueOnce(reply([oldLive])).mockResolvedValueOnce(reply([],unavailable));
    start(); await settle();
    const before=render();
    expect(before.html).toContain('href="/game/'+otherId+'"');
    refresh(before.tree); await settle();
    expect(render().html).not.toContain('href="/game/'+otherId+'"');
  });

  it("retains the verified final but not a normal NBA live row in a partially covered slate",async()=>{
    const oldLive={...game(otherId),gameStatus:2,gameStatusText:"Q3"};
    const old=provider();
    const unavailable={...old,state:"unavailable" as const,games:[]};
    fetcher.mockResolvedValueOnce(reply([game(savedId),oldLive],old,true,[savedId])).mockResolvedValueOnce(reply([],unavailable));
    start(); await settle();
    const before=render();
    expect(before.html).toContain('href="/game/'+otherId+'"');
    refresh(before.tree); await settle();
    const failed=render().html;
    expect(failed).toContain('href="/game/'+savedId+'"');
    expect(failed).not.toContain('href="/game/'+otherId+'"');
    expect(failed).toContain(old.retrievedAtUTC);
  });

  it("does not duplicate a saved game when fresh terminal data arrives during a backup failure", async()=>{
    const old=provider();
    const latest={...game(savedId),awayTeam:{...game(savedId).awayTeam,score:125}};
    const unavailable={...old,state:"unavailable" as const,games:[]};
    fetcher.mockResolvedValueOnce(reply([game(savedId),game(otherId)],old,true))
      .mockResolvedValueOnce(reply([latest],unavailable,true,[savedId]));
    start(); await settle();
    refresh(render().tree); await settle();
    const html=render().html;
    expect(html.match(new RegExp('href="/game/'+savedId+'"','g'))).toHaveLength(1);
    expect(html).toContain('data-away="125"');
    expect(html).toContain('href="/game/'+otherId+'"');
  });

  it("keeps fresh NBA live data from a new response when only ESPN failed", async () => {
    const live={...game(otherId),gameStatus:2,gameStatusText:"Q1"};
    const old=provider();
    fetcher.mockResolvedValueOnce(reply([game(savedId)],old,true,[savedId]))
      .mockResolvedValueOnce(reply([game(savedId),live],{...old,state:"unavailable",games:[]},true,[savedId]));
    start(); await settle();
    refresh(render().tree); await settle();
    const html=render().html;
    expect(html).toContain('href="/game/'+otherId+'"');
    expect(html).toContain("NBA records");
    expect(html).not.toContain("archived NBA finals");
  });

  it("does not keep an old NBA live card after the entire refresh request fails", async () => {
    const live={...game(otherId),gameStatus:2,gameStatusText:"Q1"};
    fetcher.mockResolvedValueOnce(reply([game(savedId),live],provider(),true,[savedId]))
      .mockResolvedValueOnce({ok:false} as Response);
    start(); await settle();
    refresh(render().tree); await settle();
    const html=render().html;
    expect(html).toContain('href="/game/'+savedId+'"');
    expect(html).not.toContain('href="/game/'+otherId+'"');
    expect(html).toContain("Refresh failed");
  });

  it("does not erase a previously confirmed final when a failed refresh returns only one of the finals", async()=>{
    const old=provider();
    fetcher.mockResolvedValueOnce(reply([game(savedId),game(otherId)],old,true))
      .mockResolvedValueOnce(reply([game(savedId)],{...old,state:"unavailable",games:[]},true));
    start(); await settle();
    refresh(render().tree); await settle();
    const html=render().html;
    expect(html).toContain('href="/game/'+savedId+'"');
    expect(html).toContain('href="/game/'+otherId+'"');
    expect(html).toContain(old.retrievedAtUTC);
    expect(html).toContain("Refresh failed");
  });

  it("does not describe a fully matched supplement as an ESPN empty day", async()=>{
    fetcher.mockResolvedValue(reply([game(savedId)],{...provider(),games:[]},true));
    start(); await settle();
    const html=render().html;
    expect(html).toContain('href="/game/'+savedId+'"');
    expect(html).toContain("archived NBA finals");
    expect(html).not.toContain("ESPN lists no games");
  });

  it.each(["en","zh"] as const)("names the first unavailable supplemental source without claiming an old result (%s)", async locale=>{
    hooks.locale=locale;
    const unavailable={...provider(),state:"unavailable" as const,games:[]};
    fetcher.mockResolvedValueOnce(reply([game(savedId)],unavailable,true))
      .mockResolvedValueOnce(reply([game(savedId)],provider(date,sg,"90006"),true));
    start(); await settle();
    const before=render();
    expect(before.html).toContain('href="/game/'+savedId+'"');
    expect(before.html).toContain(locale==="zh"?"ESPN 备用比分暂时无法获取":"ESPN supplemental scores are unavailable");
    expect(before.html).not.toContain(locale==="zh"?"显示上次加载的数据":"showing last loaded data");
    expect(before.html).not.toContain(locale==="zh"?"上次成功获取":"last successfully retrieved");
    expect(before.html).not.toContain(locale==="zh"?"未列出比赛":"ESPN lists no games");
    const retry=children(before.tree).find(node=>node.type==="button"&&node.props.children===getTranslations(locale).common.retry);
    expect(retry?.props.onClick).toBeTypeOf("function");
    retry!.props.onClick!();
    await settle();
    const recovered=render().html;
    expect(recovered).toContain(mismatch("90006"));
    expect(recovered).not.toContain(locale==="zh"?"比分刷新失败":"Refresh failed");
  });

  it.each(["en","zh"] as const)("retains ordinary same-scope scores without presenting them as live, and keeps cross-midnight retries (%s)", async locale=>{
    hooks.locale=locale;
    vi.useFakeTimers({toFake:["Date"]});
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const playable={...newFinal,gameStatus:2,gameStatusText:"Q2 9:03"};
    const pending=Promise.withResolvers<Response>();
    const clockEnvironment = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal("document", { visibilityState: "visible", ...clockEnvironment });
    vi.stubGlobal("window", clockEnvironment);
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({
      data: [playable], liveObservations: { [otherId]: {source:"scoreboard", observedAt:Date.now()-1} },
    }))).mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(pending.promise);
    start(); await settle();
    render();
    const cleanupClock=hooks.effects[1]();
    if (cleanupClock) clockCleanups.push(cleanupClock);
    const before=render();
    expect(children(before.tree).some(node=>node.type===ScoreTicker)).toBe(true);
    refresh(before.tree); await settle();
    const stale=render();
    expect(stale.html).toContain('href="/game/'+otherId+'"');
    expect(stale.html).toContain('data-stale="true"');
    expect(stale.html).not.toContain("Q2 9:03");
    expect(stale.html).toContain(locale==="zh"?"上次比分":"Last known scores");
    expect(stale.html).toContain(locale==="zh"?"自动重试":"auto retry");
    expect(children(stale.tree).some(node=>node.props.children===getTranslations(locale).home.refreshFailed)).toBe(true);
    expect(children(stale.tree).some(node=>node.type===ScoreTicker)).toBe(false);
    expect(children(stale.tree).find(node=>node.type===LiveScoreRefresher)?.props.hasLiveGames).toBe(true);
    expect(children(stale.tree).find(node=>node.type==="div"&&children(node.props.children).some(kid=>kid.type===LiveScoreRefresher))?.props.hidden).toBe(true);
    const retry=children(stale.tree).find(node=>node.type==="button"&&node.props.children===getTranslations(locale).common.retry);
    expect(retry?.props.onClick).toBeTypeOf("function");
    retry!.props.onClick!();
    const retrying=render();
    expect(retrying.html).toContain('data-stale="true"');
    expect(children(retrying.tree).some(node=>node.props.children===getTranslations(locale).home.refreshFailed)).toBe(false);
    expect(retrying.html).not.toContain("skeleton-shimmer");
    pending.resolve(reply([newFinal]));
    await settle();
    const resolved=render();
    expect(resolved.html).toContain('href="/game/'+otherId+'"');
    expect(resolved.html).not.toContain('data-stale="true"');
    expect(children(resolved.tree).find(node=>node.type===LiveScoreRefresher)?.props.hasLiveGames).toBe(false);
  });

  it.each(["en","zh"] as const)("the actual ordinary NBA card labels an old score, not a live period or clock (%s)", async locale=>{
    hooks.locale=locale;
    const actual=await vi.importActual<typeof import("@/components/GameCard")>("@/components/GameCard");
    const playable={...newFinal,gameStatus:2,gameStatusText:"Q2 9:03",
      homeTeam:{...newFinal.homeTeam,teamName:"Celtics",teamCity:"Boston",teamSlug:"celtics"},
      awayTeam:{...newFinal.awayTeam,teamName:"Lakers",teamCity:"Los Angeles",teamSlug:"lakers"},
    };
    const scorecard=renderToStaticMarkup(createElement(actual.default,{game:playable,stale:true}));
    expect(scorecard).toContain('href="/game/'+otherId+'"');
    expect(scorecard).toContain(locale==="zh"?"上次状态：进行中":"Last known: in progress");
    expect(scorecard).toContain(">115<");
    expect(scorecard).toContain(">109<");
    expect(scorecard).not.toContain("Q2 9:03");
    expect(scorecard).not.toMatch(/game-card-live|score-flash|live-pulse/);
  });

  it.each([
    ["2026-12-16",sg,"success"],
    [date,ny,"success"],
    ["2026-12-16",sg,"failure"],
    [date,ny,"failure"],
  ])("keeps a new %s %s scope when an old request ends in %s",async(day,zone,outcome)=>{
    const old=Promise.withResolvers<Response>();
    fetcher.mockReturnValueOnce(old.promise).mockResolvedValueOnce(reply([game(otherId)],provider(day,zone,"90002"),true));
    const close=start();
    expect(typeof close).toBe("function");
    if(typeof close==="function")close();
    start(day,zone); await settle();
    if(outcome==="success")old.resolve(reply([game(savedId)],provider(),true));
    else old.reject(new Error("superseded request"));
    await settle();
    const html=render(day,zone).html;
    expect(html).toContain('href="/game/'+otherId+'"');
    expect(html).toContain(mismatch("90002"));
    expect(html).not.toContain(savedId);
    expect(html).not.toContain(mismatch("90001"));
    expect(html).not.toContain("Refresh failed");
    expect(String(fetcher.mock.calls[1][0])).toContain("date="+day+"&tz="+encodeURIComponent(zone));
  });
});

describe("archive receipts follow the actual displayed score", () => {
  it.each(["rejected archive", "retained archive", "missing receipt", "duplicate receipt"] as const)(
    "handles %s without changing the cached ESPN retrieval time or neighboring game", async kind => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-15T05:00:00.000Z"));
      const old = { ...provider(), games: [sameGame("90001"), sameGame("90002", { tipoffUTC: "2026-12-15T04:00:00.000Z" })] };
      const failed = { ...old, state: "unavailable" as const, games: [] };
      const changed = { ...newFinal, awayTeam: { ...newFinal.awayTeam, score: 116 } };
      const archived = kind === "rejected archive" ? { ...newFinal, awayTeam: { ...newFinal.awayTeam, score: 114 } } : newFinal;
      const receipts = kind === "missing receipt" ? [] : kind === "duplicate receipt" ? [proof, proof] : [proof];
      fetcher.mockResolvedValueOnce(reply([newFinal], old, true, []))
        .mockResolvedValueOnce(reply([changed], old, true, []))
        .mockResolvedValueOnce(reply([archived], failed, true, [otherId], receipts))
        .mockResolvedValueOnce(reply([changed], failed, true, []))
        .mockResolvedValueOnce(reply([newFinal], failed, true, [otherId], [proof]));
      start(); await settle();
      refresh(render().tree); await settle();
      for (let index = 0; index < 2; index++) {
        refresh(render().tree); await settle();
        const { html, tree } = render();
        expect(html).toContain('href="/game/' + otherId + '"');
        expect(html).toContain('data-away="115"');
        expect(html).toContain(mismatch("90002"));
        expect(html).toContain(old.retrievedAtUTC);
        const card = children(tree).find(node => node.type === GameCard);
        expect(card?.props).toMatchObject({ pendingFinal: { away: 116, home: 109 } });
        if (kind === "retained archive") expect(html).not.toContain(mismatch("90001"));
        else expect(html).toContain(mismatch("90001"));
      }
      refresh(render().tree); await settle();
      const recovered = render().html;
      expect(recovered).not.toContain(mismatch("90001"));
      expect(recovered).toContain(mismatch("90002"));
      expect(recovered).toContain(old.retrievedAtUTC);
      expect(fetcher.mock.calls.filter(([url]) => String(url).startsWith("/api/games"))).toHaveLength(5);
    },
  );
});
