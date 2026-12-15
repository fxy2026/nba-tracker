// Only these exact composite URLs used the historical IDs. The corresponding
// bare IDs belong to other players, and all other season IDs are unchanged.
const LEGACY_ICONIC_SEASON_IDS = new Map([
  ["901-1992", "787-1992"],
  ["77506-1961", "600015-1961"],
  ["78318-1977", "78450-1977"],
]);

export function canonicalIconicSeasonId(id: string): string {
  return LEGACY_ICONIC_SEASON_IDS.get(id) ?? id;
}
