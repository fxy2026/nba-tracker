import { offsetCalendarDate } from './calendar-date';
import { createZonedCalendarDate } from './zoned-calendar-date';
export function explicitTimeZone(value: string | null | undefined): string | undefined {
  if (!value || value.length > 100) return undefined;
  try { return new Intl.DateTimeFormat('en-US',{timeZone:value}).resolvedOptions().timeZone; }
  catch { return undefined; }
}
export function homeDateUrl(date: string, timeZone?: string): string {
  try { offsetCalendarDate(date,0); } catch { return '/'; }
  const query = new URLSearchParams({date});
  const tz = explicitTimeZone(timeZone); if(tz) query.set('tz',tz);
  return `/?${query}`;
}
// Reject time strings without an offset and invalid dates that Date.parse can roll forward.
export function gameDayInZone(tipoff: string, timeZone: string): string | undefined {
  const date = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(tipoff)?.[1];
  if (!date) return undefined;
  try {
    offsetCalendarDate(date, 0);
    return createZonedCalendarDate(timeZone)(tipoff);
  } catch {
    return undefined;
  }
}

// Callers pass only an explicit, validated selection, not the device timezone.
export function gameDetailUrl(gameId: string, timeZone?: string): string {
  const path = `/game/${encodeURIComponent(gameId)}`;
  return timeZone ? `${path}?${new URLSearchParams({ tz: timeZone })}` : path;
}
export function calendarSeason(year: number, month: number): string {
  const start = month >= 9 ? year : year-1;
  return `${start}-${String((start+1)%100).padStart(2,'0')}`;
}
export function monthDateKeys(year: number, month: number): string[] {
  const count = new Date(Date.UTC(year,month+1,0)).getUTCDate();
  return Array.from({length:count},(_,i)=>`${year}-${String(month+1).padStart(2,'0')}-${String(i+1).padStart(2,'0')}`);
}
