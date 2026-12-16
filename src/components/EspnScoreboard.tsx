'use client';

import Link from 'next/link';
import { espnAbbrToTricode } from '@/lib/draft';
import { ESPN_TEAM_TRICODES, type EspnScoreboardView, type EspnScoreGame, type EspnScoreTeam } from '@/lib/espn-scoreboard';
import { useLocale } from './LocaleProvider';
import TeamLogo from './TeamLogo';
import OfficialFinalsPanel from './OfficialFinalsPanel';
import { TEAM_META } from '@/lib/teams';

function statusLabel(game: EspnScoreGame, zh: boolean, stale: boolean): string {
  if (stale && game.status === 'live') return zh ? '上次状态：进行中' : 'Last known: in progress';
  return ({ scheduled: zh ? '未开始' : 'Scheduled', live: zh ? '进行中' : 'Live', final: zh ? '已结束' : 'Final', postponed: zh ? '延期' : 'Postponed', canceled: zh ? '取消' : 'Canceled' })[game.status];
}
function ScoreTeam({ team, away, zh }: { team: EspnScoreTeam; away: boolean; zh: boolean }) {
  const side = away ? (zh ? '客' : 'away') : (zh ? '主' : 'home');
  // Only the ESPN team ID can supply the destination. The two codes are cross-checks.
  const code = typeof team.id === 'string' && Object.hasOwn(ESPN_TEAM_TRICODES, team.id)
    ? ESPN_TEAM_TRICODES[team.id] : null;
  const known = code && code === team.tricode && code === espnAbbrToTricode(team.abbreviation) && Object.hasOwn(TEAM_META, code);

  return <div className="flex min-w-0 items-center gap-2">
    {known ? (
      <Link
        href={`/team/${code}`}
        prefetch={false}
        aria-label={`${code} · ${team.name} · ${zh ? `查看${side}队资料` : `View ${side} team`}`}
        className="inline-flex min-h-[44px] min-w-[44px] items-center gap-2 rounded-lg text-accent hover:text-accent-hover focus-visible:bg-accent/10"
      >
        <TeamLogo teamId={TEAM_META[code].teamId} tricode={code} size={28} />
        <span className="min-w-0 truncate text-sm font-semibold underline underline-offset-2" title={team.name}>{code}</span>
      </Link>
    ) : (
      <span className="min-w-0 truncate text-sm font-semibold" title={team.name}>{team.abbreviation}</span>
    )}
    <span className="shrink-0 text-[10px] text-text-secondary">{side}</span>
  </div>;
}

/** Separate cards avoid treating ESPN event/player IDs as NBA identities. */
export default function EspnScoreboard({ view, supplemental = false, stale = false }: {
  view: EspnScoreboardView; supplemental?: boolean; stale?: boolean;
}) {
  const { locale } = useLocale(), zh = locale === 'zh';
  if (view.state === 'unavailable') return <p role="status" className="mt-4 text-sm text-text-secondary">
    {supplemental
      ? (zh ? 'ESPN 备用比分暂时无法获取，已确认的 NBA 记录仍可查看。' : 'ESPN supplemental scores are unavailable. Confirmed NBA records remain visible.')
      : zh ? '当日比分源暂时不可用，无法确认是否有比赛。已公布的常规赛赛程不代表当日比分。' : 'Daily score sources are unavailable; game availability could not be confirmed. Published regular-season fixtures do not establish today’s scores.'}
  </p>;
  // An empty supplement can mean all rows matched an archived final,
  // not that ESPN had no games on this date.
  if (supplemental && view.games.length === 0) return null;
  return <section className="mt-6 min-w-0" aria-label={supplemental ? (zh ? 'ESPN 备用比分' : 'ESPN supplemental scores') : (zh ? 'ESPN 当日比分' : 'ESPN daily scores')}>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
      <h2 className="font-semibold text-text-primary">{supplemental ? (zh ? '备用比分' : 'Supplemental scores') : (zh ? '当日比赛' : 'Daily games')} · ESPN</h2>
      <span className="break-words">{view.timeZone}</span>
    </div>
    <p className="mb-2 text-xs text-text-secondary">{zh ? '查询时间' : 'Retrieved'}: <time dateTime={view.retrievedAtUTC}>{new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', { timeZone: view.timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(view.retrievedAtUTC))}</time></p>
    <p className="mb-3 text-xs text-text-secondary">{supplemental
      ? (zh ? 'NBA 记录未覆盖当天全部比赛。下方为 ESPN 备用比分，可能与上方记录重叠；这些卡片的详情在 ESPN 打开。'
        : 'NBA records may not cover the full day. ESPN scores below may overlap with the NBA list; details for these cards open on ESPN.')
      : zh ? '下方卡片为 ESPN 备用比分。ESPN 详情链接在新窗口打开。' : 'Scores on the cards below are from ESPN. ESPN links open in a new tab.'}</p>
    <OfficialFinalsPanel view={view} zh={zh} key={`${view.date}:${view.timeZone}`}>{lookup =>
    view.games.length === 0 ? <p className="glass-tile p-4 text-sm text-text-secondary">{zh ? 'ESPN 在所选日期未列出比赛。' : 'ESPN lists no games on the selected date.'}</p> : <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {view.games.map(game => <article key={game.key} className="glass-tile min-w-0 overflow-hidden p-4 [&_a]:scroll-mt-[calc(5rem+env(safe-area-inset-top,0px))] sm:[&_a]:scroll-mb-[8px]">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
          <span>{game.seasonType === 1 ? (zh ? '季前赛' : 'Preseason') : game.seasonType === 3 ? (zh ? '季后赛' : 'Postseason') : (zh ? '常规赛' : 'Regular season')}</span>
          <span className={game.status === 'live' && !stale ? 'text-success' : ''}>{statusLabel(game, zh, stale)}{game.status === 'live' && !stale ? ` · ${game.statusText}` : ''}</span>
        </div>
        <time dateTime={game.tipoffUTC} className="mb-3 block text-xs text-text-secondary">{new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en-US', { timeZone: view.timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(game.tipoffUTC))}</time>
        {[game.away, game.home].map((team, index) => <div key={team.id} className="flex min-h-11 min-w-0 items-center justify-between gap-3">
          <ScoreTeam team={team} away={index === 0} zh={zh} />
          <span className="font-mono text-xl font-semibold tabular-nums">{team.score ?? '—'}</span>
        </div>)}
        {lookup(game)}
        {game.sourceUrl && <a href={game.sourceUrl} aria-label={`${game.away.name} · ${game.home.name} · ${zh ? "在 ESPN 查看比赛" : "View game on ESPN"}`} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex min-h-11 items-center text-xs text-accent underline underline-offset-4">{zh ? '在 ESPN 查看比赛' : 'View game on ESPN'} ↗</a>}
      </article>)}
    </div>}
    </OfficialFinalsPanel>
  </section>;
}
