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
    return reply(await readOfficialFinals(query));
  } catch {
    return reply({ status: "unavailable", complete: false, date: query.date });
  }
}
