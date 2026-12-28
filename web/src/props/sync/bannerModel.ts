// pattern: Functional Core
// The banner model, from contracts/sync-recovery.md § What the UI shows,
// § The recovery barrier and § A batch the server rejects, never from
// syncState.ts: which problem one page load's session shows, given the
// events it has folded and whether the queue holds a claim only the replica
// can release.
//   poison    a rejected batch's latest phase (mark failed, repair running,
//             failed or repaired) or a discovery that could not answer; a
//             discard ends a failed mark, a cleared discovery ends itself
//   outline   an outline repair's latest phase
//   notice    either's repaired phase: a dismiss ends it, and so does a
//             problem of the other kind; a batch's never replaces an outline
//             problem without its repair
//   stall     the stalled banner, idle or with its reset's phase. A delivery
//             problem that begins puts it back to idle; a ready report ends
//             it unless a reset runs; a dismiss ends a reset's outcome,
//             until a stall report or the end of a later delivery problem
//   ranking   poison, outline, online-only, stall. What is behind is kept,
//             so it shows when what outranks it ends
//   gone      once a no-replica report has come, a poison problem is dropped
//             unless its action needs no worker (a failed mark, a repaired
//             batch), and the online-only banner stands behind the rest
//   paused    the online-only banner carries paused exactly while the queue
//             holds a poison or startup claim
import type { SyncEvent, SyncProblem } from "../../sync/syncState";

/** A problem as the banner rule sees it: its kind, a repair's phase, a
 * reset's phase unless idle, and the online-only banner's paused flag. */
export type BannerView = string;

/** The view, and the rules that decided it, for the tally. */
export interface BannerExpectation { view: BannerView; rules: string[] }

type Poison = "mark-failed" | "running" | "failed" | "repaired" | "discovery";
type Outline = "running" | "failed" | "repaired";
/** `dismissed`: a reset's outcome was. */
type Stall = "none" | "idle" | "running" | "blocked" | "failed" | "dismissed";

const POISON_VIEW: Record<Poison, BannerView> = {
  "mark-failed": "rejected-batch mark-failed",
  running: "rejected-batch running",
  failed: "rejected-batch failed",
  repaired: "rejected-batch repaired",
  discovery: "poison-discovery",
};

export function viewOf(problem: SyncProblem | undefined): BannerView {
  if (problem === undefined) return "none";
  switch (problem.kind) {
    case "rejected-batch": return `rejected-batch ${problem.repair}`;
    case "outline-rejected": return `outline-rejected ${problem.repair}`;
    case "replica-unusable":
      return problem.paused === true ? "replica-unusable paused" : "replica-unusable";
    case "replica-stalled":
      return problem.reset === "idle" ? "replica-stalled"
        : `replica-stalled ${problem.reset}`;
    case "poison-discovery":
      return problem.kind;
  }
}

/** Whether a poison problem's way out works without the replica. */
const needsNoWorker = (p: Poison | null): boolean =>
  p === "mark-failed" || p === "repaired";

/** Whether a poison repair has started among `events` and not yet ended. */
export function repairRunning(events: readonly SyncEvent[]): boolean {
  let running = false;
  for (const e of events) {
    if (e.type === "repair-started") running = true;
    else if (e.type === "repair-succeeded" || e.type === "repair-failed") running = false;
  }
  return running;
}

/** One page load so far; `rules`: the paths it took, for the tally. */
interface Life {
  poison: Poison | null;
  outline: Outline | null;
  gone: boolean;
  stalled: boolean;
  stall: Stall;
  /** A delivery problem began over a dismissed stall, and nothing else has
   * brought the stall back since: for the tally. */
  overDismissed: boolean;
  rules: string[];
}

function deliveryProblemBegins(s: Life): void {
  if (s.stall === "dismissed") s.overDismissed = true;
  s.stall = s.stalled ? "idle" : "none";
}

function poisonBegins(s: Life, phase: Poison): void {
  if (s.poison === null && s.outline === "repaired") {
    s.outline = null;
    s.rules.push(`an outline notice gave way to ${phase}`);
  }
  deliveryProblemBegins(s);
  s.poison = phase;
  if (phase !== "repaired") return;
  if (s.outline === "repaired") {
    s.outline = null;
    s.rules.push("a batch's notice replaced a waiting outline one");
  } else if (s.outline !== null) {
    s.poison = null;
    s.rules.push(`outline ${s.outline} kept over a batch's notice`);
  }
}

function outlineBegins(s: Life, phase: Outline): void {
  if (s.poison === "repaired") {
    s.poison = null;
    s.rules.push(`a batch's notice gave way to outline ${phase}`);
  }
  deliveryProblemBegins(s);
  s.outline = phase;
  if (s.poison !== null) s.rules.push(`outline ${phase} behind ${s.poison}`);
}

function resetReports(s: Life, phase: "running" | "blocked" | "failed"): void {
  if (s.poison !== null || s.outline !== null) {
    s.rules.push(`reset ${phase} behind a delivery problem`);
  } else if (!s.gone) {
    if (phase !== "running" && s.stall !== "running") {
      s.rules.push(`reset ${phase} shown after its banner went`);
    }
    s.stall = phase;
  }
}

/** What the banner must show after `events`, one page load's in fold
 * order; `held` is whether the queue holds poison or startup right now. */
export function expectedBanner(events: readonly SyncEvent[],
                               held: boolean): BannerExpectation {
  const s: Life = { poison: null, outline: null, gone: false, stalled: false,
                    stall: "none", overDismissed: false, rules: [] };
  for (const e of events) {
    const before: Poison | null = s.poison;
    const kept = s.gone && needsNoWorker(s.poison);
    switch (e.type) {
      case "replica-state": {
        const mode = e.state.mode;
        if (mode !== "starting") s.overDismissed = false;
        if (mode === "no-replica") {
          if (!s.gone) {
            s.rules.push(s.poison !== null ? `gone over ${s.poison}`
              : s.stalled ? "gone over stalled" : "gone over none");
          }
          s.gone = true;
          s.stalled = false;
          s.stall = "none";
        } else if (s.gone) {
          break;
        } else if (mode === "ready") {
          if (s.stalled && s.poison !== null) {
            s.rules.push("stall ended behind a poison problem");
          }
          s.stalled = false;
          if (s.stall === "running") s.rules.push("ready while a reset runs");
          else s.stall = "none";
        } else if (mode === "stalled" ||
                   (mode === "recovery-failed" && e.status === "connected")) {
          if (s.stall === "dismissed") s.rules.push("a dismissed stall reported again");
          s.stalled = true;
          if (s.stall === "none" || s.stall === "dismissed") {
            s.stall = "idle";
          }
        }
        break;
      }
      case "poison-mark-failed": poisonBegins(s, "mark-failed"); break;
      case "repair-started": poisonBegins(s, "running"); break;
      case "repair-failed": poisonBegins(s, "failed"); break;
      case "repair-succeeded": poisonBegins(s, "repaired"); break;
      case "poison-discovery-failed": poisonBegins(s, "discovery"); break;
      case "poison-intents-discarded":
        if (s.poison === "mark-failed") s.poison = null;
        break;
      case "poison-discovery-cleared":
        if (s.poison === "discovery") s.poison = null;
        break;
      case "outline-repair-started": outlineBegins(s, "running"); break;
      case "outline-repair-failed": outlineBegins(s, "failed"); break;
      case "outline-repair-succeeded": outlineBegins(s, "repaired"); break;
      case "reset-started": resetReports(s, "running"); break;
      case "reset-blocked": resetReports(s, "blocked"); break;
      case "reset-failed": resetReports(s, "failed"); break;
      case "reset-succeeded":
        s.overDismissed = false;
        s.stalled = false;
        s.stall = "none";
        break;
      case "dismiss":
        if (s.poison !== null) {
          if (s.poison === "repaired") s.poison = null;
        } else if (s.outline !== null) {
          if (s.outline === "repaired") s.outline = null;
        } else if (s.stall === "blocked" || s.stall === "failed") {
          s.stall = s.stalled ? "dismissed" : "none";
        }
        break;
      case "delivery-held":
      case "ops-skipped":
        break;
    }
    if (kept && !needsNoWorker(s.poison)) {
      s.rules.push(`gone, a kept problem ended by ${e.type}`);
    } else if (s.gone && s.poison !== null && s.poison !== before) {
      s.rules.push(`gone, then ${s.poison}`);
    } else if (!s.gone && s.stalled && before !== null && s.poison === null &&
               s.outline === null) {
      s.rules.push(`stalled again when ${before} ended`);
    }
    if (s.gone && s.poison !== null && !needsNoWorker(s.poison)) {
      s.poison = null;
      if (s.outline !== null) s.rules.push(`gone, outline ${s.outline} shown`);
    }
    if (s.overDismissed && s.poison === null && s.outline === null) {
      s.overDismissed = false;
      s.rules.push("a dismissed stall back when a later problem ended");
    }
  }
  if (s.poison !== null) {
    if (s.stalled) s.rules.push(`${s.poison} over stalled`);
    return { view: POISON_VIEW[s.poison], rules: s.rules };
  }
  if (s.outline !== null) {
    if (s.stalled) s.rules.push(`outline ${s.outline} over stalled`);
    return { view: `outline-rejected ${s.outline}`, rules: s.rules };
  }
  if (s.gone) return { view: held ? "replica-unusable paused" : "replica-unusable", rules: s.rules };
  switch (s.stall) {
    case "none":
    case "dismissed": return { view: "none", rules: s.rules };
    case "idle": return { view: "replica-stalled", rules: s.rules };
    default: return { view: `replica-stalled ${s.stall}`, rules: s.rules };
  }
}
