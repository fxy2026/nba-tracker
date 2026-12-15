import scheduleProjection from "@/data/schedule-projection-revision.json";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/api", async (original) => ({ ...await original<typeof import("@/lib/api")>(), getCachedScheduleFeed: vi.fn() }));

import { GET } from "./route";
import { getCachedScheduleFeed } from "@/lib/api";

const now = Date.parse("2026-12-15T10:00:00Z");
const coverage = { source: "nba-schedule", season: "2025-26" } as const;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  vi.mocked(getCachedScheduleFeed).mockReset();
});
afterEach(() => vi.useRealTimers());

describe("GET /api/schedule-slim", () => {
  it("serves a non-empty feed with the long shared-cache header", async () => {
    vi.mocked(getCachedScheduleFeed).mockResolvedValue({
      seasonYear: "2025", coverage, observedAt: now,
      dates: [{ gameDate: "10/21/2025 00:00:00", games: [] }],
    });

    const res = await GET(new Request("http://localhost/api/schedule-slim"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, s-maxage=7200, stale-while-revalidate=86400");
    expect(res.headers.get("X-NBA-Schedule-Observed-At")).toBe(String(now));
    const body = await res.json();
    expect(body.seasonYear).toBe("2025");
    expect(body).toMatchObject(scheduleProjection);
    expect(body).not.toHaveProperty("observedAt"); // JSON schema is unchanged.
    expect(body.dates).toHaveLength(1);
  });

  it("returns 503 no-store when the feed is empty so CDNs never cache it", async () => {
    vi.mocked(getCachedScheduleFeed).mockResolvedValue({ seasonYear: "", coverage: null, observedAt: null, dates: [] });

    const res = await GET(new Request("http://localhost/api/schedule-slim"));
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("bounds the shared cache to the remaining observation lifetime", async () => {
    vi.mocked(getCachedScheduleFeed).mockResolvedValue({
      seasonYear: "2025", coverage, observedAt: now - 3_600_000,
      dates: [{ gameDate: "10/21/2025 00:00:00", games: [] }],
    });
    const response = await GET(new Request("http://localhost/api/schedule-slim"));
    expect(response.status).toBe(200);
    expect(response.headers.get("X-NBA-Schedule-Observed-At")).toBe(String(now - 3_600_000));
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=3600, stale-while-revalidate=86400");
  });

  it.each([null, now - 7_201_000])("does not cache archive or expired nonempty projections (%s)", async observedAt => {
    vi.mocked(getCachedScheduleFeed).mockResolvedValue({
      seasonYear: "2025", coverage: observedAt === null ? null : coverage, observedAt,
      dates: [{ gameDate: "10/21/2025 00:00:00", games: [] }],
    });
    const response = await GET(new Request("http://localhost/api/schedule-slim"));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-NBA-Schedule-Observed-At")).toBe(observedAt === null ? null : String(observedAt));
    expect((await response.json()).dates).toHaveLength(1);
  });
});

it('serves the exact requested build revision with the existing shared-cache lifetime', async () => {
  vi.mocked(getCachedScheduleFeed).mockResolvedValue({ seasonYear: '2025', coverage, observedAt: now, dates: [{ gameDate: '04/24/2026 00:00:00', games: [] }] });
  const res = await GET(new Request(`http://localhost/api/schedule-slim?schema=${scheduleProjection.schema}&revision=${scheduleProjection.revision}`));
  expect(res.status).toBe(200); expect(await res.json()).toMatchObject(scheduleProjection);
  expect(res.headers.get('Cache-Control')).toBe('public, s-maxage=7200, stale-while-revalidate=86400');
});

it.each(['schema=2', `schema=${scheduleProjection.schema}&revision=wrong`, `revision=${'0'.repeat(64)}`])('rejects incompatible request %s without fetching or caching', async query => {
  const res = await GET(new Request(`http://localhost/api/schedule-slim?${query}`));
  expect(res.status).toBe(409); expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(await res.json()).toMatchObject(scheduleProjection);
  expect(getCachedScheduleFeed).not.toHaveBeenCalled();
});
