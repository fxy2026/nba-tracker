import "server-only";
import { getBundledPlayerIndexSnapshot, type PlayerIndexSnapshot } from "./api";
import { ALL_TIME_LEADERS } from "./allTimeLeaders";
import { getHistoricalShotPlayers } from "./historical-shot-archive";
import { buildPlayerIdentityDirectory, parsePlayerId, preparePlayerIdentitySearch, type PlayerIdentity } from "./player-identity";
import { OFFICIAL_PLAYER_IDENTITIES } from "./official-player-registry";

const directories = new WeakMap<PlayerIndexSnapshot, Promise<readonly PlayerIdentity[]>>();
const searches = new WeakMap<readonly PlayerIdentity[], ReturnType<typeof preparePlayerIdentitySearch>>();

// Only the directory we own is immutable. Freeze the fields the matcher
// depends on, not caller snapshots or any nested archive/source metadata.
function freezeSearchDirectory(rows: readonly PlayerIdentity[]): readonly PlayerIdentity[] {
  for (const row of rows) {
    Object.freeze(row.aliases);
    Object.freeze(row);
  }
  return Object.freeze(rows);
}
/** Same ID union everywhere. Search defaults to immediate local snapshots;
 * rich profiles explicitly pass their live/cached index and preserve its provenance. */
export async function getPlayerIdentityDirectory(snapshot?: PlayerIndexSnapshot): Promise<readonly PlayerIdentity[]> {
  const index = snapshot ?? getBundledPlayerIndexSnapshot();
  const cached = directories.get(index);
  if (cached) return cached;
  const base = { snapshot: index, registry: OFFICIAL_PLAYER_IDENTITIES, legends: ALL_TIME_LEADERS.map(player => ({ id: player.personId, name: player.name })) };
  const pending = getHistoricalShotPlayers().then(historical => freezeSearchDirectory(buildPlayerIdentityDirectory({ ...base, historical })))
    .catch(() => {
      // An optional shot catalog outage must not erase known NBA identities.
      // Do not cache this degraded result: the next request can recover coverage.
      directories.delete(index);
      return freezeSearchDirectory(buildPlayerIdentityDirectory({ ...base, historical: [] }).map(player => ({ ...player, shotArchiveStatus: "error" as const })));
    });
  directories.set(index, pending);
  return pending;
}
/** Lazily index only the directory being searched. The weak key follows the
 * directory lifecycle, including replacement and shot catalog recovery. */
export async function searchPlayerIdentityDirectory(query: string): Promise<PlayerIdentity[]> {
  const directory = await getPlayerIdentityDirectory();
  let search = searches.get(directory);
  if (!search) {
    search = preparePlayerIdentitySearch(directory);
    searches.set(directory, search);
  }
  return search(query);
}
export async function resolvePlayerIdentity(id: string, snapshot?: PlayerIndexSnapshot) {
  const playerId = parsePlayerId(id);
  if (playerId === null) return null;
  return (await getPlayerIdentityDirectory(snapshot)).find(player => player.id === playerId) ?? null;
}
