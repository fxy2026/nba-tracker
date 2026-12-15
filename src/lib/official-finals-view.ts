import type { NbaPublicBox } from "./nba-public-box";
import type { NbaPublicFinal } from "./nba-public-finals";

/** Wire types only. No server transport or raw source data reaches a client. */
export type OfficialFinalsSource = {
  publisher: "NBA";
  url: string;
  observedAt: string;
};

/** Optional verification of one exact official box row, not a roster or a URL. */
export type OfficialFinalsPlayerProfileHint = Readonly<{
  nbaGameId: string;
  personId: number;
  firstName: string;
  familyName: string;
}>;

type OfficialFinalsBase = { date: string; complete: false };
export type OfficialFinalsDayView = OfficialFinalsBase & {
  status: "ready";
  kind: "day";
  finals: NbaPublicFinal[];
  source: OfficialFinalsSource;
};
export type OfficialFinalsGameView = OfficialFinalsBase & {
  status: "ready";
  kind: "game";
  game: NbaPublicFinal;
  source: OfficialFinalsSource;
  box: {
    status: "ready";
    game: NbaPublicBox["game"];
    source: OfficialFinalsSource;
    playerProfileHints?: readonly OfficialFinalsPlayerProfileHint[];
  } | { status: "unavailable" };
};
export type OfficialFinalsResponse =
  | OfficialFinalsDayView
  | OfficialFinalsGameView
  | (OfficialFinalsBase & { status: "unconfirmed" | "unavailable" | "busy" })
  | { status: "invalid-request"; complete: false };
