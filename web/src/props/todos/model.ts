// pattern: Functional Core
// What the todo feed must agree with, written from
// docs/architecture/contracts/frontend.md § The todo feed and never from
// feed.ts: a server that applies batches in the order they reach it, this
// tab's queue, and what each block with an undelivered edit has to show.
import type { BlockUid, CanonicalTitle, RawTitle } from "../../api/brands";
import type { BlockOp } from "../../api/ops";

export interface Block {
  readonly uid: BlockUid;
  readonly text: string;
  readonly page: CanonicalTitle;
  readonly parent: BlockUid | null;
}

/** Every block; siblings are in the order they appear here. */
export type Server = readonly Block[];

/** The property's texts carry a marker or no braces at all. */
export const isTodoText = (text: string): boolean => text.startsWith("{{");

function subtree(server: Server, uid: BlockUid): ReadonlySet<BlockUid> {
  const uids = new Set([uid]);
  for (let size = 0; size !== uids.size;) {
    size = uids.size;
    for (const b of server) {
      if (b.parent !== null && uids.has(b.parent)) uids.add(b.uid);
    }
  }
  return uids;
}

/** An op on a block that is gone, or under a parent that is, does nothing. A
 * move goes to the end of its page's top level and takes the subtree. */
export function applied(
  server: Server, ops: readonly BlockOp[],
  stored: (title: RawTitle) => CanonicalTitle,
): Server {
  return ops.reduce<Server>((blocks, op) => {
    if (op.op === "create_page") return blocks;
    const target = blocks.find((b) => b.uid === op.uid);
    if (op.op === "create") {
      const parent = op.parent_uid ?? null;
      const under = blocks.find((b) => b.uid === parent);
      if (target || (parent !== null && !under)) return blocks;
      return [...blocks, { uid: op.uid, text: op.text, parent,
                           page: under?.page ?? stored(op.page_title) }];
    }
    if (!target) return blocks;
    if (op.op === "update_text") {
      return blocks.map((b) => b === target ? { ...b, text: op.text } : b);
    }
    if (op.op !== "delete" && op.op !== "move") return blocks;
    const taken = subtree(blocks, op.uid);
    const rest = blocks.filter((b) => !taken.has(b.uid));
    if (op.op === "delete") return rest;
    const page = op.page_title == null ? target.page : stored(op.page_title);
    return [...rest, ...blocks.filter((b) => taken.has(b.uid)).map((b) =>
      ({ ...b, page, parent: b === target ? null : b.parent }))];
  }, server);
}

/** The todos as `/api/todos` answers them: pages in title order, each page's
 * in page order, a parent before its children. */
export function todosOf(server: Server): Block[] {
  const under = (parent: BlockUid | null, page: CanonicalTitle): Block[] =>
    server.filter((b) => b.parent === parent && b.page === page)
      .flatMap((b) => [b, ...under(b.uid, page)]);
  return [...new Set(server.map((b) => b.page))].sort()
    .flatMap((page) => under(null, page))
    .filter((b) => isTodoText(b.text));
}

/** A batch this tab sent, until its ack. */
export interface Queued {
  readonly id: string;
  readonly ops: readonly BlockOp[];
  readonly title: CanonicalTitle | null;
  /** The step it reached the server at. */
  readonly arrived: number | null;
}

export interface Showing {
  /** Null: not listed. */
  readonly text: string | null;
  /** False when no page is known, so an unlisted block may stay unlisted. */
  readonly placed: boolean;
}

/** What each block named by an undelivered batch shows. A create the server
 * has is left out: another device may have edited its block since, and the
 * create adds nothing over an answer that holds it. */
export function showing(
  queue: readonly Queued[],
): ReadonlyMap<BlockUid, Showing> {
  const out = new Map<BlockUid, Showing>();
  for (const batch of queue) {
    for (const op of batch.ops) {
      if (op.op === "delete") out.set(op.uid, { text: null, placed: true });
      else if (op.op === "update_text"
               || (op.op === "create" && batch.arrived === null)) {
        out.set(op.uid, {
          text: isTodoText(op.text) ? op.text : null,
          placed: (op.page_title ?? batch.title) !== null,
        });
      }
    }
  }
  return out;
}
