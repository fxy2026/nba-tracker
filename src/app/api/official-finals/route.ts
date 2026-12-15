import { parseOfficialFinalsQuery, readOfficialFinals } from "@/lib/official-finals-reader";
import type { OfficialFinalsResponse } from "@/lib/official-finals-view";

const headers = { "Cache-Control": "no-store" };
const codes = { ready: 200, "invalid-request": 400, unconfirmed: 404, busy: 429, unavailable: 503 } as const;
function reply(body: OfficialFinalsResponse): Response {
  return Response.json(body, { status: codes[body.status], headers });
}

function rejectMethod(): Response {
  return new Response(null, { status: 405, headers: { ...headers, Allow: "GET" } });
}

// Next otherwise dispatches HEAD through GET, which could perform an
// upstream read that the visitor never requested.
export { rejectMethod as HEAD, rejectMethod as OPTIONS, rejectMethod as POST, rejectMethod as PUT,
  rejectMethod as PATCH, rejectMethod as DELETE };

export async function GET(request: Request): Promise<Response> {
  if (request.method !== "GET") return rejectMethod();
  const query = parseOfficialFinalsQuery(new URL(request.url).searchParams);
  if (!query) return reply({ status: "invalid-request", complete: false });
  try {
    const body = await readOfficialFinals(query);
    if (query.gameId !== null && body.status === "ready" && body.kind === "game" &&
        body.box.status === "ready" && body.game.nbaGameId === query.gameId && body.box.game.nbaGameId === query.gameId) {
      try {
        const { getOfficialFinalsPlayerProfileHints } = await import("@/lib/official-finals-player-profile-server");
        const playerProfileHints = getOfficialFinalsPlayerProfileHints(body.box.game);
        if (playerProfileHints.length) return reply({ ...body, box: { ...body.box, playerProfileHints } });
      } catch {
        // Local identity data is optional; retain the full already-verified box.
      }
    }
    return reply(body);
  } catch {
    return reply({ status: "unavailable", complete: false, date: query.date });
  }
}
