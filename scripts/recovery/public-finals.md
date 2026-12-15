# One-day NBA public final capture

This is an opt-in local command. It is not a job, an endpoint, or a way to publish
a record. It does not update the site's data, the player archive, or any manifests.
A missing upstream page is not evidence of a game-free day.

## Run once

Use Node 24 on a POSIX system, with this checkout's locked dependencies already
installed. Run from the project root. Create a new **private**, trusted directory
outside all checkouts. Keep that same directory for later observations. Use the
real absolute path, not a symlink.

```sh
umask 077
build=$(mktemp -d)
out=$(mktemp -d "$HOME/nba-finals.XXXXXXXX")
node node_modules/typescript/lib/tsc.js scripts/recovery/capture-public-finals.ts \
  --outDir "$build" --module commonjs --moduleResolution node --target es2022 --strict --skipLibCheck
node "$build/scripts/recovery/capture-public-finals.js" "$DATE_ET" "$out"
```

Set `DATE_ET` to a valid Eastern date (`YYYY-MM-DD`, today or one of the preceding
14 days). To also request one box score, add the ten-digit regular-season NBA ID
as the final argument. The command always rechecks the date page first. It only
builds the box URL from the verified matchup for that day, never an input URL.
Check the output directory privately; do not put its contents into source control.

## What the result means

- At most two anonymous HTTPS GETs to `www.nba.com`, one for the date and
  optionally one for the box. No redirects or retries. Deadline: 8 seconds per
  page. Limits: 2 MiB decoded HTML, 1 MiB inert JSON. No script execution.
- A `*.final.json` contains one validated final: season, NBA ID, phase, US
  Eastern date, UTC tip time, team identities, scores and period totals.
  A separate `*.box.json` is saved only when it agrees with those facts and
  the players' minutes and scoring arithmetic pass validation. Only appearances
  with positive recorded minutes are retained. Missing players and statistics
  are not filled in. Each record has its own source URL, retrieval timestamp
  and SHA-256 of the page bytes. This is a receipt, not a saved copy of the page.
- The private directory must belong to the operator and be mode 0700. Records
  are written as complete files with mode 0600 and published by exclusive
  hard link. An existing record is never replaced. Identical normalized facts
  leave its original receipt unchanged, even when incidental page bytes change
  or the same appearances are listed in a different order. Match players
  by team and NBA player ID, never by row number.
  Different facts, damaged records or untrusted files are conflicts, not edits.
  Use one writer per directory and review conflicts separately.
- The JSON summary counts records, not games. Retained scores and their box
  count separately. `complete` is always false. A successful exit means one
  or more verified finals were saved or matched and any requested box was
  confirmed. It does **not** establish coverage of every game. Unavailable
  pages, no eligible finals, missing boxes, conflicts, invalid arguments and
  local failures exit nonzero. A verified final survives a missing box. Writes
  are atomic per record, not per day; inspect existing records before retrying.
- Run `npm test -- src/lib/nba-public-capture.test.ts --maxWorkers=1` for the
  offline writer checks. They use synthetic games and temporary directories.
