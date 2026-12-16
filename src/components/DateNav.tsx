"use client";

import { useEffect, useRef, useState, useMemo, useCallback } from "react";
import { flushSync } from "react-dom";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";
import { offsetCalendarDate, calendarDateLabels } from "@/lib/calendar-date";
import { homeDateUrl } from "@/lib/date-navigation";
import { dateInTz, localTz } from "@/lib/timezone";

interface DateNavProps {
  selectedDate: string;
  timeZone?: string;
  // Home owns the midnight/resume clock so all Today controls update together.
  todayDate?: string;
  onDateChange?: (date: string) => void;
}

// Sentinel that no real "YYYY-MM-DD" can equal — used pre-mount so the
// tz-dependent "today" highlight stays absent until hydration (avoids a mismatch).
const NO_TODAY = "";

function centerDay(row: HTMLDivElement, day: HTMLElement) {
  row.scrollLeft = day.offsetLeft - (row.clientWidth - day.offsetWidth) / 2;
}

export default function DateNav({ selectedDate, onDateChange, timeZone, todayDate }: DateNavProps) {
  const { t, locale } = useLocale();
  const isZh = locale === "zh";
  const router = useRouter();
  const navRef = useRef<HTMLDivElement>(null);

  // Timezone caption: localTz() reads Intl at runtime, so it can differ between
  // SSR and client. Defer to a post-mount flag to avoid a hydration mismatch on
  // this display-only label; the chip row itself renders unchanged on the server.
  const [mounted, setMounted] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot post-hydration flag: localTz() is unknowable during SSR
  useEffect(() => setMounted(true), []);
  const tzLabel = (() => {
    const tz = timeZone ?? localTz();
    if (tz === "Asia/Shanghai" || tz === "Asia/Hong_Kong" || tz === "Asia/Macau") {
      return t.common.beijingTime;
    }
    const short = new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
      timeZoneName: "short",
      timeZone: tz,
    })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value;
    return timeZone ? `${isZh ? "日期时区" : "Date timezone"}: ${timeZone} (${short ?? timeZone})` : short ? `${t.dateNav.localTimeZone} ${short}` : t.dateNav.localTimeZone;
  })();

  const pendingArrowFocus = useRef<{ date: string; timeZone?: string; source: HTMLButtonElement } | null>(null);
  const navigate = useCallback((date: string, source?: HTMLButtonElement) => {
    pendingArrowFocus.current = source ? { date, timeZone, source } : null;
    if (onDateChange) {
      // Commit this date-grid keyboard selection and its focus before
      // starting the route transition. The next native button activation
      // must not land on the old day while the route is still committing.
      if (source) flushSync(() => onDateChange(date));
      else onDateChange(date);
    }
    // Update URL without full page reload — shallow push
    router.push(homeDateUrl(date, timeZone), { scroll: false });
  }, [onDateChange, router, timeZone]);

  // Keyboard navigation: left/right arrows
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      // Modifier combos (Alt+Left = browser Back) must reach the browser
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return;
      if (e.target instanceof HTMLElement) {
        if (e.target.isContentEditable || e.target.closest('[role="dialog"], [role="combobox"], [role="slider"]')) return;
        if (e.target.closest('button, a') && !navRef.current?.contains(e.target)) return;
      }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const source = e.isTrusted && e.target instanceof HTMLButtonElement &&
        e.target.hasAttribute("data-date-nav-day") && navRef.current?.contains(e.target) &&
        e.target.ownerDocument.activeElement === e.target ? e.target : undefined;
      navigate(offsetCalendarDate(selectedDate, e.key === "ArrowLeft" ? -1 : 1), source);
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [selectedDate, navigate]);

  const daysRef = useRef<HTMLDivElement>(null);
  const attachDaysRow = useCallback((row: HTMLDivElement | null) => {
    daysRef.current = row;
    if (!row) return;
    // Callback refs run after React has committed the new date buttons.
    const pending = pendingArrowFocus.current;
    pendingArrowFocus.current = null;
    if (!pending || pending.date !== selectedDate || pending.timeZone !== timeZone) return;
    const doc = row.ownerDocument;
    // A chip at the old edge can disappear when the new window commits.
    const ownsFocus = doc.activeElement === pending.source || (!pending.source.isConnected && doc.activeElement === doc.body);
    if (!ownsFocus || doc.hidden) return;
    const selected = row.querySelector<HTMLButtonElement>('[aria-current="date"]');
    if (!selected) return;
    selected.focus({ preventScroll: true });
    centerDay(row, selected);
  }, [selectedDate, timeZone]);

  // Center within this scroller only. A Tab-focused day can be different
  // from the selected day; keep it readable even if the row changes width.
  useEffect(() => {
    const row = daysRef.current;
    const selected = row?.querySelector<HTMLElement>('[aria-current="date"]');
    if (!row || !selected) return;
    const center = () => {
      const focused = row.ownerDocument?.activeElement;
      centerDay(row, focused && focused instanceof HTMLElement && row.contains(focused) &&
        focused.matches("button[data-date-nav-day]:focus-visible") ? focused : selected);
    };
    center();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(center);
    observer?.observe(row);
    return () => observer?.disconnect();
  }, [selectedDate, mounted, locale]);

  // Memoize the 7-day array
  const days = useMemo(() => {
    const result: { date: string; label: string; weekday: string }[] = [];
    for (let i = -3; i <= 3; i++) {
      const date = offsetCalendarDate(selectedDate, i);
      result.push({ date, ...calendarDateLabels(date, isZh ? "zh-CN" : "en-US") });
    }
    return result;
  }, [selectedDate, isZh]);

  // Local timezone "today" — for a Beijing user, this is YYYY-MM-DD in Beijing
  // time, matching the timezone-aware grouping in /api/games and /api/calendar.
  // localToday() reads Intl at runtime (UTC on the server, browser tz on the
  // client), so it's only safe to compare against post-mount; pre-mount we use a
  // sentinel that matches no date, keeping the chip highlight + reset chip hidden
  // on first paint to match the server HTML. Reserve the reset chip's width so
  // learning the local date never squeezes or shifts the date scroller.
  const today = mounted ? todayDate ?? dateInTz(new Date(), timeZone ?? localTz()) : NO_TODAY;
  const showToday = Boolean(today && selectedDate !== today);

  const prevDate = offsetCalendarDate(selectedDate, -1);
  const nextDate = offsetCalendarDate(selectedDate, 1);

  return (
    // At 320px: 8px edge padding + three 44px controls leaves 180px,
    // enough for the selected 56px chip and both neighbors (176px with gaps).
    <div
      ref={navRef}
      className="sticky site-sticky-offset z-30 flex items-center justify-center gap-0 sm:gap-1 -mx-4 px-1 sm:px-4 py-2 bg-bg-primary border-b border-border/60"
      role="navigation"
      aria-label={isZh ? "日期导航" : "Date navigation"}
      onPointerDownCapture={() => { pendingArrowFocus.current = null; }}
    >
      <button
        onClick={() => navigate(prevDate)}
        className="p-2 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors cursor-pointer shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center"
        aria-label={isZh ? "前一天" : "Previous day"}
      >
        <ChevronLeft size={20} />
      </button>

      <div ref={attachDaysRow} className="relative flex flex-1 sm:flex-initial min-w-0 gap-1 overflow-x-auto overscroll-x-contain scrollbar-hide scroll-snap-x"
        onBlurCapture={() => { pendingArrowFocus.current = null; }}
        onWheelCapture={() => { pendingArrowFocus.current = null; }}
        onFocus={event => {
          if (event.target instanceof HTMLElement && event.target.matches("button[data-date-nav-day]:focus-visible")) {
            centerDay(event.currentTarget, event.target);
          }
        }}
      >
        {days.map((day) => {
          const isSelected = day.date === selectedDate;
          const isToday = day.date === today;
          return (
            <button
              key={day.date}
              data-date-nav-day
              onClick={() => navigate(day.date)}
              aria-current={isSelected ? "date" : undefined}
              className={`flex flex-col items-center shrink-0 w-14 sm:w-auto px-1 sm:px-3 py-2 rounded-lg text-xs font-medium transition-colors min-h-11 min-w-[56px] cursor-pointer relative focus-visible:outline-offset-[-3px]! ${
                isSelected
                  ? "bg-accent-gradient text-white shadow-md shadow-accent/30 focus-visible:outline-white!"
                  : isToday
                  ? "bg-accent/10 text-accent hover:bg-accent/20"
                  : "text-text-secondary hover:text-text-primary hover:bg-bg-hover"
              }`}
            >
              <span className="font-mono uppercase tracking-[0.1em] text-[10px]">{day.weekday}</span>
              <span className="text-sm mt-0.5 font-mono tabular-nums">{day.label}</span>
              {isToday && !isSelected && (
                <span className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-accent-amber" />
              )}
            </button>
          );
        })}
      </div>

      <button
        onClick={() => navigate(nextDate)}
        className="p-2 rounded-lg text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors cursor-pointer shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center"
        aria-label={isZh ? "后一天" : "Next day"}
      >
        <ChevronRight size={20} />
      </button>

      <button
        onClick={() => { if (showToday) navigate(today); }}
        disabled={!showToday}
        aria-hidden={!showToday || undefined}
        className={`shrink-0 w-11 sm:w-auto min-w-11 min-h-11 px-0.5 sm:ml-2 sm:px-3 py-1.5 text-xs sm:text-[10px] font-mono uppercase tracking-normal sm:tracking-[0.15em] glass-tile text-text-secondary hover:text-accent transition-colors cursor-pointer ${showToday ? "" : "invisible"}`}
      >
        {t.dateNav.today}
      </button>

      {/* Which timezone the date chips are grouped by — removes "is this last
          night or tonight?" ambiguity for non-ET (e.g. Beijing) users. */}
      {mounted && (
        <span
          aria-hidden
          className="shrink-0 ml-2 text-[9px] font-mono uppercase tracking-[0.15em] text-text-secondary/60 hidden sm:inline"
        >
          {tzLabel}
        </span>
      )}
    </div>
  );
}
