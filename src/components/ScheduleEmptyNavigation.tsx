import Link from "next/link";
import { homeDateUrl } from "@/lib/date-navigation";
import type { ScheduleNavigation } from "@/lib/schedule-navigation";

export default function ScheduleEmptyNavigation({ date, navigation, isZh, timeZone, onDateNavigate }: {
  timeZone?: string; date: string; navigation: ScheduleNavigation | null; isZh: boolean;
  onDateNavigate?: (date: string, zone?: string) => void;
}) {
  const latest = navigation?.latestFinalDate, next = navigation?.nextScheduledDate;
  const outside = !navigation?.availableFrom || !navigation.availableThrough || date < navigation.availableFrom || date > navigation.availableThrough;
  return (
    <>
      <p className="text-lg font-medium text-text-primary text-center">
        {date} — {outside
          ? (isZh ? "该日期的赛程数据暂不可用" : "Schedule data unavailable for this date")
          : (isZh ? "现有数据中未找到比赛" : "No games found in available data")}
      </p>
      {navigation?.availableFrom && navigation.availableThrough && (
        <p className="text-xs mt-2 text-center">{isZh ? "现有赛程覆盖日期" : "Available schedule dates"}: {navigation.availableFrom} – {navigation.availableThrough}</p>
      )}
      <div className="flex flex-wrap justify-center gap-3 my-4 text-sm">
        {latest && latest !== date && (
          <Link href={homeDateUrl(latest, timeZone)}
            onNavigate={onDateNavigate ? () => onDateNavigate(latest, timeZone) : undefined} className="px-4 py-2 glass-tile hover:border-accent/50 transition-colors">
            {isZh ? "最近可用赛果" : "Latest available results"} · {latest}
          </Link>
        )}
        {next && next !== date && (
          <Link href={homeDateUrl(next, timeZone)}
            onNavigate={onDateNavigate ? () => onDateNavigate(next, timeZone) : undefined} className="px-4 py-2 glass-tile hover:border-accent/50 transition-colors">
            {isZh ? "下一场已知赛程" : "Next known scheduled games"} · {next}
          </Link>
        )}
      </div>
    </>
  );
}
