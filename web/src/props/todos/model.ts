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

/** What a todo is under: `parent` is the nearest todo above it, `section` the
 * block directly above the outermost todo of its chain. */
export function under(
  server: Server, todo: Block,
): { parent: Block | undefined; section: Block | undefined } {
  const above = (block: Block): Block | undefined =>
    server.find((b) => b.uid === block.parent);
  const chain: Block[] = [];
  for (let b = above(todo); b !== undefined; b = above(b)) chain.push(b);
  const todos = chain.filter((b) => isTodoText(b.text));
  return { parent: todos[0], section: above(todos.at(-1) ?? todo) };
}

/** A batch this tab sent, until its delivery is reported. */
export interface Queued {
  readonly id: string;
  readonly ops: readonly BlockOp[];
  /** The step it reached the server at. */
  readonly arrived: number | null;
}

/** One edit of this tab's that a block may have to show. */
export interface Edit {
  readonly uid: BlockUid;
  readonly batch: string;
  /** Null: not listed. */
  readonly text: string | null;
  /** The text as typed, todo or not, which a line above todos shows. Null for
   * a delete. */
  readonly typed: string | null;
  /** False when no page is known, so the block may stay unlisted. */
  readonly placed: boolean;
  /** A create of a plain block: the feed need not keep it, so until something
   * newer the block may show anything. */
  readonly free: boolean;
  readonly delivered: boolean;
  /** The latest load started since its delivery. */
  readonly coveredBy: number | null;
}

/** The edits, oldest first, once this tab has made another batch. */
export function made(
  edits: readonly Edit[], batch: string, ops: readonly BlockOp[],
  placed: (op: Extract<BlockOp, { op: "create" | "update_text" }>) => boolean,
): readonly Edit[] {
  const added = ops.flatMap((op): Edit[] => {
    const edit = { batch, delivered: false, coveredBy: null };
    if (op.op === "delete") {
      return [{ ...edit, uid: op.uid, text: null, typed: null, placed: true,
                free: false }];
    }
    if (op.op !== "create" && op.op !== "update_text") return [];
    const listed = isTodoText(op.text);
    return [{ ...edit, uid: op.uid, text: listed ? op.text : null, typed: op.text,
              placed: placed(op), free: op.op === "create" && !listed }];
  });
  return [...edits, ...added];
}

/** A local batch the feed does not keep, so that no report on it changes
 * anything: besides other ops it only creates plain blocks. */
export const neverKept = (ops: readonly BlockOp[]): boolean =>
  ops.every((op) => op.op === "create" ? !isTodoText(op.text)
    : op.op !== "update_text" && op.op !== "delete" && op.op !== "move");

/** The server takes this tab's batches in order, so a delivered edit is newer
 * than any earlier one of its block, reported or not. The earlier ones stand
 * when the batch was never kept. */
export function reported(
  edits: readonly Edit[], { id, ops }: Queued,
): readonly Edit[] {
  const first = edits.findIndex((e) => e.batch === id);
  const newer = new Set(neverKept(ops) ? []
    : edits.filter((e) => e.batch === id).map((e) => e.uid));
  return edits
    .filter((e, i) => i >= first || !newer.has(e.uid))
    .map((e) => e.batch === id ? { ...e, delivered: true } : e);
}

export const refused = (
  edits: readonly Edit[], batch: string,
): readonly Edit[] => edits.filter((e) => e.batch !== batch);

/** News of another device's edit is newer than a delivered one, and older
 * than one the server has yet to take. */
export function told(
  edits: readonly Edit[], ops: readonly BlockOp[],
): readonly Edit[] {
  const uids = new Set(ops.flatMap((op) =>
    op.op === "create" || op.op === "update_text" || op.op === "delete"
      ? [op.uid] : []));
  return edits.filter((e) => !e.delivered || !uids.has(e.uid));
}

export const loadStarted = (
  edits: readonly Edit[], load: number,
): readonly Edit[] =>
  edits.map((e) => e.delivered ? { ...e, coveredBy: load } : e);

export const loadLanded = (
  edits: readonly Edit[], load: number,
): readonly Edit[] => edits.filter((e) => e.coveredBy !== load);

/** What each block this tab edited shows: its latest edit. */
export const showing = (edits: readonly Edit[]): ReadonlyMap<BlockUid, Edit> =>
  new Map(edits.map((e) => [e.uid, e]));
