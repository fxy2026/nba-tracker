import { Fragment, useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import type { NbaPublicBox, NbaPublicBoxSide } from "@/lib/nba-public-box";
import { validateNbaPublicBoxMinutesDiscrepancy } from "@/lib/nba-public-box-minutes";
import type { EspnScoreboardView } from "@/lib/espn-scoreboard";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";
import type { OfficialFinalsDayView, OfficialFinalsGameView, OfficialFinalsPlayerProfileHint, OfficialFinalsSource } from "@/lib/official-finals-view";
import { currentSeason } from "@/lib/constants";
import { TEAM_META } from "@/lib/teams";
import { createZonedCalendarDate } from "@/lib/zoned-calendar-date";
import { matchOfficialFinalForCard } from "@/lib/official-finals-card-match";
import { trackOfficialCardReturn } from "./official-card-return";
import { type RecheckIdentity, canRecheckOfficialCard, OfficialDisclosure, canReadOfficialDate, fetchOfficial, useOfficialCardLookup } from "./OfficialFinalsPanel";

import columnsStyles from "./official-finals-rows.module.css";

const et = createZonedCalendarDate("America/New_York");
const dayUrl = (date: string) => "https://www.nba.com/games?date=" + date;
const count = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 1000;
const validTime = (value: string) => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().replace(".000Z", "Z") === value.replace(".000Z", "Z");
const validSource = (source: OfficialFinalsSource, url: string) =>
  source?.publisher === "NBA" && source.url === url && validTime(source.observedAt);

type Side = NbaPublicFinal["home"];
function validSide(team: Side) {
  return typeof team?.tricode === "string" && Object.hasOwn(TEAM_META, team.tricode) &&
    team.teamId === TEAM_META[team.tricode].teamId && count(team.score) &&
    Array.isArray(team.periodPoints) && team.periodPoints.length >= 4 && team.periodPoints.length <= 20 &&
    team.periodPoints.every(count) && team.periodPoints.reduce((sum, points) => sum + points, 0) === team.score;
}

function validFinal(game: NbaPublicFinal, date: string, observedAt: string) {
  if (game?.gameDate !== date || game.phase !== "regular" || !validTime(game.gameDateTimeUTC) ||
      et(game.gameDateTimeUTC) !== date || game.season !== currentSeason(new Date(date + "T12:00:00Z")) ||
      typeof game.nbaGameId !== "string" || !/^002\d{7}$/.test(game.nbaGameId) ||
      game.nbaGameId.slice(3, 5) !== game.season.slice(2, 4) || !Number(game.nbaGameId.slice(5))) return false;
  const { home, away } = game;
  if (!validSide(home) || !validSide(away) || home.teamId === away.teamId || home.score === away.score ||
      home.periodPoints.length !== away.periodPoints.length) return false;
  const periods = home.periodPoints.length;
  for (let n = 4; n < periods; n++) {
    const subtotal = (team: Side) => team.periodPoints.slice(0, n).reduce((sum, points) => sum + points, 0);
    if (subtotal(home) !== subtotal(away)) return false;
  }
  return Date.parse(observedAt) - Date.parse(game.gameDateTimeUTC) >= (48 + (periods - 4) * 5) * 60000;
}

/** Keep a revised or mismatched response separate from the selected snapshot.
 * UTC text with and without ".000" may denote the same instant. */
function matches(game: NbaPublicFinal | NbaPublicBox["game"], selected: NbaPublicFinal) {
  const same = (a: Side | NbaPublicBoxSide, b: Side) => a?.teamId === b.teamId && a.tricode === b.tricode &&
    a.score === b.score && Array.isArray(a.periodPoints) && a.periodPoints.length === b.periodPoints.length &&
    a.periodPoints.every((n, i) => n === b.periodPoints[i]);
  return game?.nbaGameId === selected.nbaGameId && game.gameDate === selected.gameDate &&
    game.phase === selected.phase && game.season === selected.season && validTime(game.gameDateTimeUTC) &&
    Date.parse(game.gameDateTimeUTC) === Date.parse(selected.gameDateTimeUTC) &&
    same(game.away, selected.away) && same(game.home, selected.home);
}

function validPlayers(team: NbaPublicBoxSide, seen: Set<number>, verifiedPlayerTotal?: number) {
  if (!Array.isArray(team.players) || team.players.length < 5 || team.players.length > 30) return false;
  const duration = 60 * (48 + 5 * (team.periodPoints.length - 4));
  let seconds = 0, points = 0;
  for (const row of team.players) {
    if (!Number.isSafeInteger(row?.personId) || row.personId <= 0 || seen.has(row.personId) ||
        ![row.firstName, row.familyName].every(name => typeof name === "string" && name.trim() && name.length <= 100) ||
        !Number.isSafeInteger(row.secondsPlayed) || row.secondsPlayed <= 0 || row.secondsPlayed > duration ||
        !row.statistics || ![row.statistics.points, row.statistics.assists, row.statistics.reboundsTotal].every(count)) return false;
    seen.add(row.personId);
    seconds += row.secondsPlayed;
    points += row.statistics.points;
  }
  return seconds === (verifiedPlayerTotal ?? duration * 5) && points === team.score;
}

function localTime(utc: string, zone: string, zh: boolean) {
  const text = new Intl.DateTimeFormat(zh ? "zh-CN" : "en-GB", {
    timeZone: zone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(utc));
  return <time dateTime={utc}>{text}</time>;
}

function Receipt({ source, zone, zh, box = false }: { source: OfficialFinalsSource; zone: string; zh: boolean; box?: boolean }) {
  const label = box ? (zh ? "NBA 官网技术统计" : "NBA.com box score") : (zh ? "NBA 官网比赛日" : "NBA.com games");
  return <p className="flex flex-wrap items-center gap-x-2 text-xs leading-5 text-text-secondary">
    <a className="scroll-mt-20 scroll-mb-2 inline-flex min-h-11 items-center text-accent underline underline-offset-4" href={source.url}
      target="_blank" rel="noopener noreferrer">{label} ↗</a>
    <span>{zh ? "获取于 " : "Retrieved "}{localTime(source.observedAt, zone, zh)} · {zone}</span>
  </p>;
}

function minutes(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function verifiedPlayerLinks(value: unknown, game: NbaPublicBox["game"]): ReadonlySet<number> {
  const verified = new Set<number>();
  if (!Array.isArray(value) || value.length > 60) return verified;
  const players = new Map([...game.away.players, ...game.home.players].map(player => [player.personId, player]));
  const seen = new Set<number>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item) || !Object.hasOwn(item, "personId")) continue;
    const hint = item as Partial<Record<keyof OfficialFinalsPlayerProfileHint, unknown>>;
    const personId = hint.personId;
    if (typeof personId !== "number" || !Number.isSafeInteger(personId) || personId <= 0) continue;
    // A conflicting second claim makes the row ambiguous even if one claim matched.
    if (seen.has(personId)) {
      verified.delete(personId);
      continue;
    }
    seen.add(personId);
    const player = players.get(personId);
    if (player && Reflect.ownKeys(hint).length === 4 &&
        Object.hasOwn(hint, "nbaGameId") && Object.hasOwn(hint, "firstName") && Object.hasOwn(hint, "familyName") &&
        hint.nbaGameId === game.nbaGameId && hint.firstName === player.firstName && hint.familyName === player.familyName) {
      verified.add(personId);
    }
  }
  return verified;
}

export function recheckedCardForPlayerLink(view: EspnScoreboardView, identity: RecheckIdentity, game: NbaPublicFinal) {
  const original = view.games.find(card => card.key === identity.key);
  return original && canRecheckOfficialCard({ ...identity, final: game }, view, original) ? original : null;
}

function PlayerTable({ side, away, zh, verified, returnTo }: {
  side: NbaPublicBoxSide; away: boolean; zh: boolean; verified: ReadonlySet<number>; returnTo: ReturnContext | undefined;
}) {
  const context = useOfficialCardLookup();
  const title = away ? (zh ? "客队" : "Away") : (zh ? "主队" : "Home");
  const labels = zh ? ["球员", "时间", "得分", "篮板", "助攻"] : ["Player", "MIN", "PTS", "REB", "AST"];
  const visualKey = () => <tr aria-hidden="true" className={columnsStyles.visualKey}>
    {labels.map((label, index) => <th key={label} data-column={index === 0 ? `${side.tricode} · ${label}` : label} />)}
  </tr>;
  return <table className={`mt-3 w-full table-fixed text-right text-xs leading-5 tabular-nums ${columnsStyles.playerTable}`}>
    <caption className="py-2 text-left text-sm font-semibold">{title} · {side.tricode} · {side.score}</caption>
    <thead className="text-text-secondary"><tr>
      {labels.map((label, index) => <th key={label} scope="col"
        className={index === 0 ? "text-left" : index === 1 ? columnsStyles.minutes : columnsStyles.metric}>{label}</th>)}
    </tr></thead>
    <tbody>{side.players.map((player, index) => {
      const name = `${player.firstName} ${player.familyName}`;
      const linked = verified.has(player.personId);
      const startsGroup = index % 6 === 0;
      const endsGroup = (index + 1) % 6 === 0 || index === side.players.length - 1;
      // A quiet, in-flow reference avoids covering rows or interactive targets.
      return <Fragment key={player.personId}>{index > 0 && startsGroup && visualKey()}
      <tr className={`border-t border-border/60 ${linked && startsGroup ? columnsStyles.beforeLink : ""} ${linked && endsGroup ? columnsStyles.afterLink : ""}`}>
        <th scope="row" className={`${linked ? "py-0" : "py-2"} pr-1 text-left font-medium [overflow-wrap:anywhere]`}>
          {linked
            ? <Link href={`/player/${player.personId}`} prefetch={false}
                onClick={event => {
                  if (!returnTo || !context || event.defaultPrevented || !event.nativeEvent.isTrusted ||
                      event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                  const { lookup, view } = context;
                  if ("recheck" in returnTo) {
                    const card = recheckedCardForPlayerLink(view, returnTo.recheck, returnTo.game);
                    if (card) trackOfficialCardReturn(view, card, returnTo.game, event.currentTarget.href);
                    return;
                  }
                  const { game, finals } = returnTo;
                  if (!lookup || lookup.date !== game.gameDate || !canReadOfficialDate(lookup.date) ||
                      matchOfficialFinalForCard(view, lookup.game, lookup.date, finals) !== game.nbaGameId) return;
                  trackOfficialCardReturn(view, lookup.game, game, event.currentTarget.href);
                }}
                className="flex min-h-[44px] min-w-0 items-center rounded-sm text-accent underline underline-offset-2 focus-visible:bg-accent/10 scroll-mt-[calc(5rem+env(safe-area-inset-top,0px))] sm:scroll-mb-[8px]">
                <span className="min-w-0">{name}</span>
              </Link>
            : name}
        </th>
        <td>{minutes(player.secondsPlayed)}</td><td className="font-semibold">{player.statistics.points}</td>
        <td>{player.statistics.reboundsTotal}</td><td>{player.statistics.assists}</td>
      </tr></Fragment>;
    })}{visualKey()}</tbody>
  </table>;
}

const leaderMetrics = [
  { key: "points", zh: "得分", en: "Points" },
  { key: "reboundsTotal", zh: "篮板", en: "Rebounds" },
  { key: "assists", zh: "助攻", en: "Assists" },
] as const;

function TeamLeaders({ away, home, zh }: { away: NbaPublicBoxSide; home: NbaPublicBoxSide; zh: boolean }) {
  const columns = "grid grid-cols-[min(7.5em,34%)_minmax(0,1fr)_minmax(0,1fr)] gap-x-2 supports-[grid-template-columns:subgrid]:col-span-3 supports-[grid-template-columns:subgrid]:grid-cols-subgrid";
  const sides = [away, home];
  const labels = [zh ? `客队 ${away.tricode}` : `Away ${away.tricode}`, zh ? `主队 ${home.tricode}` : `Home ${home.tricode}`];
  return <details className="group my-1 border border-border">
    <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 px-2 text-sm font-semibold text-accent hover:bg-bg-hover [&::-webkit-details-marker]:hidden">
      {zh ? "两队单项最高" : "Team leaders"}
      <span aria-hidden="true"><span className="group-open:hidden">+</span><span className="hidden group-open:inline">−</span></span>
    </summary>
    <div className="px-2 pb-1 text-xs leading-4 [overflow-wrap:anywhere] supports-[grid-template-columns:subgrid]:grid supports-[grid-template-columns:subgrid]:grid-cols-[fit-content(34%)_minmax(0,1fr)_minmax(0,1fr)] supports-[grid-template-columns:subgrid]:gap-x-2">
      <div className={`${columns} text-text-secondary`} aria-hidden="true"><span />{labels.map(label => <span key={label}>{label}</span>)}</div>
      <dl className="divide-y divide-border/60 supports-[grid-template-columns:subgrid]:col-span-3 supports-[grid-template-columns:subgrid]:grid supports-[grid-template-columns:subgrid]:grid-cols-subgrid">
        {leaderMetrics.map(metric => <div key={metric.key} className={`${columns} min-w-0 py-1`}>
          <dt className="min-w-0 font-semibold [overflow-wrap:anywhere]">{zh ? metric.zh : metric.en}</dt>
          {sides.map((side, index) => {
            const value = Math.max(0, ...side.players.map(player => player.statistics[metric.key]));
            const names = value ? side.players.filter(player => player.statistics[metric.key] === value)
              .map(player => `${player.firstName} ${player.familyName}`).join(zh ? "；" : "; ") : "";
            return <dd key={side.teamId} className="min-w-0 [overflow-wrap:anywhere]">
              <span className="sr-only">{labels[index]}: </span>
              {value ? <><strong className="tabular-nums">{value}</strong>{" "}{names}</>
                : <span className="text-text-secondary">{zh ? "没有高于 0 的记录" : "No value above 0"}</span>}
            </dd>;
          })}
        </div>)}
      </dl>
    </div>
  </details>;
}

/** Recheck a single game against the previously verified identity, never
 * against an identity first obtained from the recheck response itself. */
export function recheckedOfficialBox(value: unknown, selected: NbaPublicFinal, zone: string, zh: boolean, recheck?: RecheckIdentity) {
  const body = value as OfficialFinalsGameView | null;
  if (body?.kind !== "game" || body.status !== "ready" || !matches(body.game, selected) ||
      !validSource(body.source, dayUrl(selected.gameDate)) ||
      !validFinal(body.game, selected.gameDate, body.source.observedAt)) return null;
  return officialBox(body, selected, zone, zh, undefined, recheck ? { game: body.game, recheck } : undefined);
}

type ReturnContext = { game: NbaPublicFinal; finals: readonly NbaPublicFinal[] } | { game: NbaPublicFinal; recheck: RecheckIdentity };
export function officialBox(value: unknown, selected: NbaPublicFinal, zone: string, zh: boolean, reloadDay?: () => void,
  returnTo?: ReturnContext) {
  const body = value as OfficialFinalsGameView | null;
  if (body?.status !== "ready" || body.kind !== "game" || body.complete !== false || body.date !== selected.gameDate ||
      !validSource(body.source, dayUrl(selected.gameDate))) return null;
  if (!matches(body.game, selected)) {
    if (!reloadDay || body.game?.nbaGameId !== selected.nbaGameId ||
        !validFinal(body.game, selected.gameDate, body.source.observedAt)) return null;
    return <div className="px-2 text-sm">
      <p role="status">{zh ? "NBA 已更新本场记录。请重新载入后查看技术统计。"
        : "NBA.com has updated this game. Reload the scores to check its box score."}</p>
      <button type="button" onClick={reloadDay} className="scroll-mt-20 scroll-mb-2 min-h-11 text-accent underline underline-offset-4">
        {zh ? "重新载入当日终场" : "Reload final scores for this day"}
      </button>
    </div>;
  }
  if (body.box?.status !== "ready") return null;
  const { source, game } = body.box;
  const expected = "https://www.nba.com/game/" + selected.away.tricode.toLowerCase() + "-vs-" +
    selected.home.tricode.toLowerCase() + "-" + selected.nbaGameId + "/box-score";
  if (!validSource(source, expected) || !matches(game, selected) || !validFinal(selected, selected.gameDate, source.observedAt)) return null;
  const hasDiscrepancy = Object.hasOwn(game, "minutesDiscrepancy");
  const discrepancy = hasDiscrepancy ? validateNbaPublicBoxMinutesDiscrepancy(game, game.minutesDiscrepancy) : null;
  if (hasDiscrepancy && !discrepancy) return null;
  const seen = new Set<number>();
  if (!validPlayers(game.away, seen, discrepancy?.teamSide === "away" ? discrepancy.playerSecondsTotal : undefined) ||
      !validPlayers(game.home, seen, discrepancy?.teamSide === "home" ? discrepancy.playerSecondsTotal : undefined)) return null;
  const verified = verifiedPlayerLinks(body.box.playerProfileHints, game);
  const timingNote = discrepancy && (() => {
    const team = game[discrepancy.teamSide].tricode;
    const players = minutes(discrepancy.playerSecondsTotal), official = minutes(discrepancy.teamSecondsPublished);
    return zh ? `${team} 球员上场时间合计 ${players}，NBA 官网公布的队总时间为 ${official}。各球员时间按原值显示。`
      : `${team} player minutes total ${players}; the NBA.com published team total is ${official}. Individual minutes are shown as published.`;
  })();
  return <div className="pb-2">
    <p className="text-xs text-text-secondary">{zh ? "仅列有上场时间的球员。" : "Only players with recorded minutes are shown."}</p>
    {timingNote && <p className="text-xs text-text-secondary">{timingNote}</p>}
    <TeamLeaders key={game.nbaGameId} away={game.away} home={game.home} zh={zh} />
    <PlayerTable side={game.away} away zh={zh} verified={verified} returnTo={returnTo} />
    <PlayerTable side={game.home} away={false} zh={zh} verified={verified} returnTo={returnTo} />
    <Receipt source={source} zone={zone} zh={zh} box />
  </div>;
}

/** Scroll only the compact summary, even if the adjacent player table is already open. */
export function focusOfficialBox(row: HTMLLIElement) {
  const summary = row.querySelector<HTMLElement>("[data-official-box-summary]");
  const target = row.querySelector<HTMLButtonElement>("[data-official-box-trigger]");
  if (!summary || !target?.isConnected) return;
  target.focus({ preventScroll: true });
  summary.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
}

function LocatedOfficialDay({ body, zh, children }: { body: OfficialFinalsDayView; zh: boolean; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const context = useOfficialCardLookup();
  const lookup = context?.lookup?.date === body.date ? context.lookup : null;
  const match = lookup && context && canReadOfficialDate(body.date)
    ? matchOfficialFinalForCard(context.view, lookup.game, body.date, body.finals) : null;
  useEffect(() => {
    const region = root.current;
    if (lookup && region && !region.closest("[hidden]")) lookup.report(match ? "found" : "unverified");
    if (!match || !lookup || !region || !lookup.canFocus() || !lookup.trigger.isConnected ||
        document.activeElement !== lookup.trigger || region.closest("[hidden]") || !canReadOfficialDate(body.date)) return;
    const target = [...region.querySelectorAll<HTMLLIElement>("[data-official-game]")]
      .find(row => row.dataset.officialGame === match);
    if (!target) return;
    lookup.abandonFocus();
    focusOfficialBox(target);
  }, [body.date, lookup, match]);
  return <div ref={root} className="px-2 pb-2">
    {lookup && !match && <p role="status" className="my-2 text-sm text-text-secondary">
      {zh ? "暂无法核对此场，可查看下方已核实的终场。" : "This game could not be verified. The confirmed finals are below."}
    </p>}
    {children}
  </div>;
}

export function officialDay(value: unknown, date: string, zone: string, zh: boolean, reloadDay?: () => void) {
  const body = value as OfficialFinalsDayView | null;
  if (body?.status !== "ready" || body.kind !== "day" || body.complete !== false || body.date !== date ||
      !validSource(body.source, dayUrl(date)) || !Array.isArray(body.finals) || !body.finals.length || body.finals.length > 100 ||
      !body.finals.every(game => validFinal(game, date, body.source.observedAt)) ||
      new Set(body.finals.map(game => game.nbaGameId)).size !== body.finals.length) return null;
  return <LocatedOfficialDay body={body} zh={zh}>
    <p className="mt-1 text-sm font-semibold">{zh ? "已核实的常规赛终场 · 可能不全" : "Verified regular-season scores · May be incomplete"}</p>
    <Receipt source={body.source} zone={zone} zh={zh} />
    <ul className="mt-2 divide-y divide-border">{body.finals.map(game => <li className="py-3" key={game.nbaGameId} data-official-game={game.nbaGameId}>
      <OfficialDisclosure boxSummary={<>
      <p className="text-xs leading-5 text-text-secondary">{localTime(game.gameDateTimeUTC, zone, zh)} · {zone}</p>
      <div className="my-2 grid gap-1 text-sm tabular-nums">
        {[game.away, game.home].map((team, index) => <div key={team.teamId} className="flex items-center gap-2">
          <span className="w-7 shrink-0 text-xs text-text-secondary">{index ? (zh ? "主" : "H") : (zh ? "客" : "A")}</span>
          <span className="w-10 shrink-0 font-semibold">{team.tricode}</span>
          <span className="min-w-0 flex-1 break-words text-xs text-text-secondary"><span className="sr-only">{zh ? "各节得分：" : "Points by period: "}</span>{team.periodPoints.join(" · ")}</span>
          <strong className="text-lg">{team.score}</strong>
        </div>)}
      </div>
      </>} label={zh ? "本场技术统计" : "Box score"} context={game.away.tricode + " @ " + game.home.tricode} zh={zh}
        failure={zh ? "本场球员技术统计暂不可用，已保留核实的终场比分。" : "The box score is unavailable. The verified final remains visible."}
        load={async signal => officialBox(await fetchOfficial(new URLSearchParams({ date, gameId: game.nbaGameId }), signal), game, zone, zh, reloadDay,
          { game, finals: body.finals })} />
    </li>)}</ul>
  </LocatedOfficialDay>;
}
