// pattern: Functional Core
// The copy a page keeps of text the replica has not stored yet: one entry for
// each batch and each pending draft, their keys and stored form, and what a
// later page load does with the entries of one that died.
import type { BatchId, BlockUid, CanonicalTitle, ClientId } from "../api/brands";
import type { BlockOp } from "../api/ops";
import { parseBlockUid, parseSyncSeq } from "../ids";
import { draftOp } from "../outline/draft";
import type { PutBackBatch, SeenAt } from "../replica/client";
import { parseSha256Hex } from "../replica/sha256";
import { linkedTitleRefusal } from "../replica/titles";
import { wellFormedOp } from "../replica/wellFormed";

export interface EntryBase {
  /** The batch's id, or the one the draft would be sent under. */
  id: BatchId;
  /** Its place among every entry made on this device. */
  order: number;
  /** Whether the page load that made it had a usable replica. Such an entry
   * can depend on rows only that replica holds. */
  replica: boolean;
  /** Where the replica was when the entry was made, if known. */
  seen: SeenAt | null;
}

export interface BatchEntry extends EntryBase {
  kind: "batch";
  ops: BlockOp[];
  /** The draft this batch was flushed from. Its entry can outlive the page
   * by one write, and must then not be sent as well. */
  takesIn: BatchId | null;
}

/** The text of one block's draft, as `PendingDraft` has it. */
export interface DraftText {
  uid: BlockUid;
  text: string;
  base: string;
  pageTitle: CanonicalTitle;
}

export interface DraftEntry extends EntryBase, DraftText {
  kind: "draft";
}

export type Entry = BatchEntry | DraftEntry;

export interface PutBackPlan {
  batches: PutBackBatch[];
  /** Drafts linking to a title the server refuses: for the user to copy. */
  refused: DraftEntry[];
  /** Entries with nothing to send. */
  drop: BatchId[];
}

const VERSION = 1;
const KEY_PREFIX = `pkm.unstored.v${VERSION}.`;

export function entryKey(owner: ClientId, id: BatchId): string {
  return `${KEY_PREFIX}${owner}.${id}`;
}

/** The page load whose entry `key` is, or null for any other key. */
export function ownerOf(key: string): ClientId | null {
  if (!key.startsWith(KEY_PREFIX)) return null;
  const [owner, id, ...rest] = key.slice(KEY_PREFIX.length).split(".");
  return owner && id && rest.length === 0 ? owner as ClientId : null;
}

type Fields = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Fits = (value: unknown) => boolean;

const isText: Fits = (value) => typeof value === "string";
const isNumber: Fits = (value) => typeof value === "number";
const isFlag: Fits = (value) => typeof value === "boolean";
const isUid: Fits = (value) =>
  typeof value === "string" && parseBlockUid(value) !== null;
const isSha: Fits = (value) =>
  typeof value === "string" && parseSha256Hex(value) !== null;
const isHeading: Fits = (value) => value === 1 || value === 2 || value === 3;
const isViewType: Fits = (value) => value === "numbered" || value === "document";
const isCopyUnless: Fits = (value) =>
  value === "made_here" || value === "placed_here";
const orNull = (fits: Fits): Fits => (value) => value === null || fits(value);
const optional = (fits: Fits): Fits => (value) =>
  value === undefined || value === null || fits(value);

/** What each member of each op must be. The type asks for every member, so
 * one added to the contract does not compile until it is checked here. */
const OP_MEMBERS: {
  readonly [K in BlockOp["op"]]: {
    readonly [M in Exclude<keyof Extract<BlockOp, { op: K }>, "op">]-?: Fits;
  };
} = {
  create: { uid: isUid, page_title: isText, parent_uid: optional(isUid),
            order_idx: isNumber, text: isText, heading: optional(isHeading),
            view_type: optional(isViewType) },
  update_text: { uid: isUid, text: isText, base_text_hash: optional(isSha),
                 page_title: optional(isText) },
  move: { uid: isUid, parent_uid: orNull(isUid), order_idx: isNumber,
          page_title: optional(isText) },
  delete: { uid: isUid, base_subtree_hash: optional(isSha),
            copy_unless: optional(isCopyUnless) },
  set_collapsed: { uid: isUid, collapsed: isFlag },
  set_heading: { uid: isUid, heading: optional(isHeading) },
  set_view_type: { uid: isUid, view_type: isViewType },
  create_page: { page_title: isText },
};

const isOpName = (name: unknown): name is BlockOp["op"] =>
  typeof name === "string" && Object.hasOwn(OP_MEMBERS, name);

const isOp = (value: unknown): value is BlockOp =>
  isObject(value) && isOpName(value.op)
  && Object.entries(OP_MEMBERS[value.op]).every(([key, fits]) => fits(value[key]));

const parseId = (value: unknown): BatchId | null =>
  typeof value === "string" && value !== "" ? value as BatchId : null;

/** `value` as a position, null for none known, undefined for damage. */
function readSeen(value: unknown): SeenAt | null | undefined {
  if (value === null) return null;
  if (!isObject(value)) return undefined;
  const cursor = parseSyncSeq(value.cursor);
  const { generation } = value;
  return cursor === null || typeof generation !== "string"
    ? undefined : { cursor, generation };
}

function parseObject(raw: string | null): Fields | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return isObject(value) ? value : null;
  } catch {
    // The stored value can come from a damaged write.
    return null;
  }
}

export function serialiseEntry(entry: Entry): string {
  return JSON.stringify({ v: VERSION, ...entry });
}

/** The entry `raw` holds, or null for damage and for another version, which
 * the caller must leave in place: a build that knows it may run next. */
export function parseEntry(raw: string | null): Entry | null {
  const value = parseObject(raw);
  if (value === null || value.v !== VERSION) return null;
  const id = parseId(value.id);
  const seen = readSeen(value.seen);
  const { order, replica } = value;
  if (id === null || seen === undefined || typeof replica !== "boolean"
      || typeof order !== "number" || !Number.isSafeInteger(order)) return null;
  const base: EntryBase = { id, order, replica, seen };
  if (value.kind === "batch") {
    const { ops } = value;
    const takesIn = value.takesIn === null ? null : parseId(value.takesIn);
    if (takesIn === null && value.takesIn !== null) return null;
    if (!Array.isArray(ops) || ops.length === 0 || !ops.every(isOp)) return null;
    return { kind: "batch", ...base, ops, takesIn };
  }
  if (value.kind !== "draft") return null;
  const { text, base: typedOver, pageTitle } = value;
  const uid = typeof value.uid === "string" ? parseBlockUid(value.uid) : null;
  if (uid === null || typeof text !== "string" || typeof typedOver !== "string"
      || typeof pageTitle !== "string") return null;
  return { kind: "draft", ...base, uid, text, base: typedOver,
           pageTitle: pageTitle as CanonicalTitle };
}

export function serialisePosition(seen: SeenAt): string {
  return JSON.stringify(seen);
}

export function parsePosition(raw: string | null): SeenAt | null {
  return readSeen(parseObject(raw)) ?? null;
}

/** Whether only a page load with a replica may put these back, `entries`
 * being one page load's: one made with a replica can edit a block whose
 * creation waits in that replica's queue, which a page load without can
 * neither see nor send. */
export function needsReplica(entries: readonly Entry[]): boolean {
  return entries.some((entry) => entry.replica);
}

/** What to do with the entries of dead page loads, `claims` holding each
 * one's. They are planned as one list, so the order the edits were made in
 * holds across page loads: batches first, then drafts, each by `order`.
 *
 * Without a replica, a claim that `needsReplica` is left whole and its index
 * is in `left`. */
export function planPutBack(
  claims: readonly (readonly Entry[])[], hasReplica: boolean,
): { plan: PutBackPlan; left: number[] } {
  const batches: BatchEntry[] = [];
  const drafts: DraftEntry[] = [];
  const left: number[] = [];
  for (const [index, entries] of claims.entries()) {
    if (!hasReplica && needsReplica(entries)) {
      left.push(index);
      continue;
    }
    for (const entry of entries) {
      if (entry.kind === "batch") batches.push(entry);
      else drafts.push(entry);
    }
  }
  const byOrder = (a: Entry, b: Entry): number => a.order - b.order;
  const takenIn = new Set(batches.map((b) => b.takesIn));
  const plan: PutBackPlan = {
    batches: batches.sort(byOrder)
      .map(({ id, ops, seen }) => ({ batchId: id, ops, seen })),
    refused: [], drop: [],
  };
  for (const draft of drafts.sort(byOrder)) {
    if (takenIn.has(draft.id) || draft.text === draft.base) {
      plan.drop.push(draft.id);
    } else if (linkedTitleRefusal(draft.text) !== null) {
      plan.refused.push(draft);
    } else {
      plan.batches.push({
        batchId: draft.id, seen: draft.seen, draft: true,
        ops: [wellFormedOp(draftOp(draft, draft.pageTitle))],
      });
    }
  }
  return { plan, left };
}
