"use client";

import Link from "next/link";
import { useSyncExternalStore, type ReactNode } from "react";
import { gameDayInZone, homeDateUrl } from "@/lib/date-navigation";
import { localTz } from "@/lib/timezone";

const subscribe = () => () => {};
const serverTimeZone = () => undefined;

export default function LocalGameDayLink({ tipoff, fallbackHref, className, children }: {
  tipoff: string;
  fallbackHref: string;
  className: string;
  children: ReactNode;
}) {
  // Keep an ordinary link in both SSR and the first hydration render. Only
  // resolve the browser zone afterward, and do not put that zone in the URL.
  const timeZone = useSyncExternalStore(subscribe, localTz, serverTimeZone);
  const date = timeZone && gameDayInZone(tipoff, timeZone);
  return <Link href={date ? homeDateUrl(date) : fallbackHref} prefetch={false} className={className}>{children}</Link>;
}
