import "server-only";
import { OFFICIAL_PLAYER_IDENTITIES } from "./official-player-registry";
import { isPublicBoxPlayerName } from "./nba-public-box-minutes";
import type { NbaPublicBox } from "./nba-public-box";
import type { OfficialFinalsPlayerProfileHint } from "./official-finals-view";
import { normalizePlayerSearchText } from "./player-search-text";

// This module is loaded only for an already-verified single-game box. The
// fixed NBA registry needs no live player index, shot archive or per-row I/O.
const namesById = new Map<number, string | null>();
for (const { id, name } of OFFICIAL_PLAYER_IDENTITIES) {
  if (!Number.isSafeInteger(id) || id <= 0) continue;
  // No search aliases, and no preference between duplicate IDs.
  namesById.set(id, namesById.has(id) || !isPublicBoxPlayerName(name) ? null : normalizePlayerSearchText(name));
}

export function getOfficialFinalsPlayerProfileHints(game: NbaPublicBox["game"]): OfficialFinalsPlayerProfileHint[] {
  const players = [...game.home.players, ...game.away.players];
  const seen = new Set<number>();
  const duplicateIds = new Set<number>();
  for (const { personId } of players) {
    if (seen.has(personId)) duplicateIds.add(personId);
    seen.add(personId);
  }
  const hints: OfficialFinalsPlayerProfileHint[] = [];
  for (const { personId, firstName, familyName } of players) {
    if (duplicateIds.has(personId) || !isPublicBoxPlayerName(firstName) || !isPublicBoxPlayerName(familyName)) continue;
    const first = normalizePlayerSearchText(firstName);
    const last = normalizePlayerSearchText(familyName);
    if (first && last && namesById.get(personId) === `${first} ${last}`) {
      hints.push({ nbaGameId: game.nbaGameId, personId, firstName, familyName });
    }
  }
  return hints;
}
