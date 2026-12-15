import { NextResponse } from "next/server";
import { getCachedScheduleFeed, scheduleFreshSeconds, SCHEDULE_OBSERVED_AT_HEADER } from "@/lib/api";
import scheduleProjection from "@/data/schedule-projection-revision.json";

// Serves the projected (sub-2MB) schedule so pages can pull it through the
// Next data cache instead of every lambda downloading the 11MB CDN feed.
// MUST NOT call getFullSchedule — that function fetches this route.
export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  // Do not cache this deployment's data under another deployment's identity.
  // A preview or rollout may reach a different build through the public URL.
  if ((query.has("schema") && query.get("schema") !== String(scheduleProjection.schema)) ||
      (query.has("revision") && query.get("revision") !== scheduleProjection.revision)) {
    return NextResponse.json({ error: "Schedule projection revision mismatch", ...scheduleProjection }, {
      status: 409, headers: { "Cache-Control": "no-store" },
    });
  }
  const { observedAt, ...feed } = await getCachedScheduleFeed();
  const seconds = feed.coverage && feed.dates.length ? scheduleFreshSeconds(observedAt) : 0;
  const headers = new Headers({
    "Cache-Control": seconds ? `public, s-maxage=${seconds}, stale-while-revalidate=86400` : "no-store",
  });
  if (observedAt !== null) headers.set(SCHEDULE_OBSERVED_AT_HEADER, String(observedAt));
  // An unavailable source must not allow Next or the shared HTTP cache to
  // store the archive or an expired observation as a fresh 200 response.
  return NextResponse.json({ ...feed, ...scheduleProjection }, { status: seconds ? 200 : 503, headers });
}
