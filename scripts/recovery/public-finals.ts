import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { NbaPublicBox, NbaPublicBoxSide } from "../../src/lib/nba-public-box";
import type { NbaPublicFinal } from "../../src/lib/nba-public-finals";
import { readNbaPublicBox, readNbaPublicDay } from "../../src/lib/nba-public-transport";
import { currentSeason } from "../../src/lib/constants";
import { offsetCalendarDate } from "../../src/lib/calendar-date";

type FinalRecord = {
  schemaVersion: 1; kind: "nba-public-final"; game: NbaPublicFinal; source: NbaPublicBox["source"];
};
type Capture = FinalRecord | NbaPublicBox;
type Outcome = "added" | "unchanged" | "conflicts";
type Status = "saved" | "unavailable" | "no-verified-finals" | "box-unavailable" | "conflict";
type Report = Record<Outcome, number> & {status: Status; complete:false; rejectedRows:number; duplicateRows:number};
const maxRecordBytes = 256 * 1024;

function checkDirectory(root: string): void {
  // This is a local operator tool for a trusted, pre-created POSIX directory.
  // Never stage captures in a checkout or fix permissions on the caller's behalf.
  if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root ||
      root === process.cwd() || root.startsWith(process.cwd()+sep)) throw new Error("Invalid capture root");
  const meta = lstatSync(root);
  if (!meta.isDirectory() || meta.uid !== process.getuid?.() || (meta.mode & 0o7777) !== 0o700)
    throw new Error("Capture root must be private");
  for (let p=root; ; p=dirname(p)) {
    if (lstatSync(join(p,".git"),{throwIfNoEntry:false})) throw new Error("Output inside a checkout");
    if (p === dirname(p)) break;
  }
}

const serialize = (capture: Capture) => JSON.stringify(capture,null,2) + "\n";

// Roster order is presentation, not a statistic. Use a saved order only
// when it is a one-to-one permutation of this team's validated appearances.
// Every byte (including names and per-player stats) is still checked below.
function inStoredOrder(side: NbaPublicBoxSide, rows: unknown): NbaPublicBoxSide | null {
  if (!Array.isArray(rows) || rows.length !== side.players.length) return null;
  const remaining = new Map(side.players.map(player => [player.personId,player]));
  const players = [];
  for (const row of rows) {
    const player = remaining.get(row?.personId);
    if (!player) return null;
    remaining.delete(player.personId);
    players.push(player);
  }
  return { ...side, players };
}

// Compare facts, not incidental page bytes. Require a well-formed original
// receipt; never update the original observation or overwrite corrupt data.
function inspectExisting(path: string, incoming: Capture): Outcome {
  try {
    const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const meta = fstatSync(fd);
      if (!meta.isFile() || meta.uid !== process.getuid?.() || meta.nlink !== 1 ||
          (meta.mode & 0o7777) !== 0o600 || meta.size > maxRecordBytes) return "conflicts";
      const bytes = readFileSync(fd);
      const raw = JSON.parse(bytes.toString("utf8"));
      const { observedAt, htmlSha256 } = raw.source;
      const duration = (48 + 5 * (incoming.game.home.periodPoints.length - 4)) * 60_000;
      if (typeof observedAt !== "string" || new Date(observedAt).toISOString() !== observedAt ||
          Date.parse(observedAt) - Date.parse(incoming.game.gameDateTimeUTC) < duration || Date.parse(observedAt) > Date.now() ||
          typeof htmlSha256 !== "string" || !/^[0-9a-f]{64}$/.test(htmlSha256)) return "conflicts";
      let ordered = incoming;
      if (incoming.kind === "nba-public-box") {
        const home = inStoredOrder(incoming.game.home,raw.game?.home?.players);
        const away = inStoredOrder(incoming.game.away,raw.game?.away?.players);
        if (!home || !away) return "conflicts";
        ordered = { ...incoming, game:{ ...incoming.game,home,away } };
      }
      const expected = serialize({ ...ordered, source:{ ...incoming.source, observedAt, htmlSha256 } });
      return bytes.equals(Buffer.from(expected)) ? "unchanged" : "conflicts";
    } finally { closeSync(fd); }
  } catch { return "conflicts"; }
}

function save(root: string, capture: Capture): Outcome {
  const ext = capture.kind === "nba-public-final" ? ".final.json" : ".box.json";
  const id = capture.game.nbaGameId;
  if (!/^002\d{7}$/.test(id)) throw new Error("Invalid game identity");
  const path = join(root,id+ext);
  if (lstatSync(path,{throwIfNoEntry:false})) return inspectExisting(path,capture);
  const bytes = Buffer.from(serialize(capture));
  if (bytes.length > maxRecordBytes) throw new Error("Oversized record");
  const temp = join(root,".capture-"+randomUUID());
  const fd = openSync(temp,"wx",0o600);
  try {
    try { writeFileSync(fd,bytes); fsyncSync(fd); }
    finally { closeSync(fd); }
    // An exclusive link publishes the complete file or leaves the winner
    // untouched. A rename would silently replace a concurrent capture.
    try { linkSync(temp,path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return inspectExisting(path,capture);
    }
    return "added";
  } finally { unlinkSync(temp); }
}

/** One US Eastern date and optionally one confirmed regular-season game.
 * No publication, automatic scheduling, or writes to application storage. */
export async function capturePublicFinals(args: readonly string[]): Promise<Report> {
  if (args.length !== 2 && args.length !== 3) throw new Error("Invalid arguments");
  const [date,root,boxId] = args;
  offsetCalendarDate(date,0);
  const season = currentSeason(new Date(date+"T12:00:00Z"));
  if (boxId !== undefined && (!/^002\d{7}$/.test(boxId) || boxId.slice(3,5) !== season.slice(2,4) ||
      Number(boxId.slice(5)) === 0)) throw new Error("Invalid box identity");
  checkDirectory(root);
  const report: Report = {status:"unavailable",complete:false,added:0,unchanged:0,conflicts:0,rejectedRows:0,duplicateRows:0};
  const day = await readNbaPublicDay(date);
  if (!day) return report;
  report.duplicateRows = day.duplicateRows;
  report.rejectedRows = day.rejectedRows;
  if (!day.finals.length) return {...report,status:"no-verified-finals"};
  checkDirectory(root);
  let target: NbaPublicFinal | undefined;
  for (const game of day.finals) {
    const outcome = save(root,{schemaVersion:1,kind:"nba-public-final",
      source:{publisher:"NBA",url:day.source.url,observedAt:day.source.observedAt,htmlSha256:day.source.sha256},game});
    report[outcome]++;
    if (game.nbaGameId === boxId && outcome !== "conflicts") target = game;
  }
  if (report.conflicts) return {...report,status:"conflict"};
  if (boxId !== undefined) {
    const box = target && await readNbaPublicBox(target);
    if (!box) return {...report,status:"box-unavailable"};
    checkDirectory(root);
    report[save(root,box)]++;
  }
  return {...report,status:report.conflicts ? "conflict" : "saved"};
}
