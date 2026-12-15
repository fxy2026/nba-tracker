import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { offsetCalendarDate } from "@/lib/calendar-date";
import { createZonedCalendarDate } from "@/lib/zoned-calendar-date";
import type { EspnScoreboardView } from "@/lib/espn-scoreboard";

type DisclosureProps = {
  label: string; context: string; failure: string; zh: boolean;
  load: (signal: AbortSignal, reload: () => void) => Promise<ReactNode>;
};
type Content = { state: "closed" | "busy" | "error" } | { state: "ready"; rows: ReactNode };

/** The only request entry point is an explicit user action. The parent keys
 * each disclosure by its calendar scope, not by its place in the list. */
export function OfficialDisclosure({ label, context, failure, zh, load }: DisclosureProps) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [content, setContent] = useState<Content>({ state: "closed" });
  const open = content.state !== "closed";
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  function close() {
    pending.current?.abort();
    pending.current = null;
    setContent({ state: "closed" });
    button.current?.focus();
  }
  function reload() {
    button.current?.focus();
    void request();
  }
  async function request() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setContent({ state: "busy" });
    const deadline = setTimeout(() => {
      if (pending.current !== controller) return;
      pending.current = null;
      controller.abort();
      setContent({ state: "error" });
    }, 22000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const rows = await load(controller.signal, reload);
      if (pending.current === controller) setContent(rows ? { state: "ready", rows } : { state: "error" });
    } catch {
      if (pending.current === controller) setContent({ state: "error" });
    } finally {
      clearTimeout(deadline);
      if (pending.current === controller) pending.current = null;
    }
  }

  return <div className="min-w-0" onKeyDown={event => {
    if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <button ref={button} type="button" aria-expanded={open} aria-controls={id}
      className="scroll-mt-20 scroll-mb-2 flex min-h-11 w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg px-2 py-2 text-left text-sm font-semibold text-accent hover:bg-bg-hover"
      onClick={() => open ? close() : void request()}>
      <span>{label}</span>
      <span className="flex items-center gap-2 text-xs font-medium text-text-secondary">{context}<span aria-hidden="true">{open ? "−" : "+"}</span></span>
    </button>
    <div id={id} hidden={!open}>
      <span role="status" className={content.state === "ready" ? "sr-only" : "block px-2 text-xs text-text-secondary"}>
        {content.state === "busy" ? (zh ? "正在核实 NBA 官方记录…" : "Checking NBA records…")
          : content.state === "error" ? failure : content.state === "ready" ? (zh ? "已载入" : "Loaded") + " · " + context : ""}
      </span>
      {content.state === "error" && <button type="button" className="scroll-mt-20 scroll-mb-2 min-h-11 px-2 text-sm text-accent underline underline-offset-4"
        onClick={reload}>
        {zh ? "重试" : "Try again"}<span className="sr-only"> · {context}</span>
      </button>}
      {content.state === "ready" && content.rows}
    </div>
  </div>;
}

const et = createZonedCalendarDate("America/New_York");
const easternToday = () => et(new Date().toISOString());
const serverDate = () => null;
function watchDate(refresh: () => void) {
  const timer = window.setInterval(refresh, 60000);
  window.addEventListener("focus", refresh);
  window.addEventListener("pageshow", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("pageshow", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}
function inWindow(date: string, today: string) {
  return date >= offsetCalendarDate(today, -14) && date <= today;
}

export async function fetchOfficial(query: URLSearchParams, signal: AbortSignal): Promise<unknown> {
  // Keyboard activation can race the first date tick after ET midnight.
  if (!inWindow(query.get("date") ?? "", easternToday())) return null;
  const response = await fetch("/api/official-finals?" + query, { signal, cache: "no-store", redirect: "error", credentials: "omit" });
  if (!response.ok || response.redirected) return null;
  return response.json();
}

/** A local day can straddle two NBA dates. ESPN identifies the date window
 * only; neither an event ID nor a pairing is sent to the official reader. */
function easternFinalDates(view: EspnScoreboardView, current: string | null) {
  const local = createZonedCalendarDate(view.timeZone);
  const seen = Date.parse(view.retrievedAtUTC);
  const dates = new Set<string>();
  if (view.state !== "ready" || !Number.isFinite(seen)) return [];
  const today = et(view.retrievedAtUTC);
  for (const game of view.games) {
    if (game.status !== "final" || game.seasonType !== 2) continue;
    const time = Date.parse(game.tipoffUTC);
    if (!Number.isFinite(time) || time > seen || local(game.tipoffUTC) !== view.date) continue;
    const day = et(game.tipoffUTC);
    if (inWindow(day, today) && (!current || inWindow(day, current))) dates.add(day);
  }
  return [...dates].sort();
}

export default function OfficialFinalsPanel({ view, zh }: { view: EspnScoreboardView; zh: boolean }) {
  const current = useSyncExternalStore(watchDate, easternToday, serverDate);
  const dates = easternFinalDates(view, current);
  if (!dates.length) return null;
  const label = zh ? "在站内查看 NBA 官方终场比分" : "View final scores from NBA.com";
  return <div className="mb-4 space-y-1 rounded-xl border border-border bg-bg-card p-1">
    {dates.map(date => <OfficialDisclosure key={[view.date, view.timeZone, date, zh].join(":")}
      label={label} zh={zh} context={zh ? "美东 " + date : date + " ET"}
      failure={zh ? "暂时无法确认 NBA 官方终场。" : "NBA final scores could not be confirmed."}
      load={async (signal, reload) => {
        // Keep player-table code and data off the initial scoreboard request.
        const [rows, value] = await Promise.all([
          import("./OfficialFinalsRows"), fetchOfficial(new URLSearchParams({ date }), signal),
        ]);
        return rows.officialDay(value, date, view.timeZone, zh, reload);
      }} />)}
  </div>;
}
