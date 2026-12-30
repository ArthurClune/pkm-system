// pattern: Functional Core
// Whether ops are the ones a page typed. The harnesses keep what each edit
// was told to be, and never read it back from the product: a put-back that
// lost an op would otherwise agree with itself all the way to the server.
import type { BlockOp } from "../../api/ops";
import type { SeenAt } from "../../replica/client";

/** What the replica fills in as it stores an edit that lacks it
 * (contracts/sync-recovery.md § Putting it back): never as it puts one back.
 * The value it fills in is not judged here: replica/queue.test.ts covers it. */
const FILLED: Readonly<Record<string, readonly string[]>> = {
  update_text: ["base_text_hash", "page_title"],
  delete: ["base_subtree_hash"],
};

type Members = Readonly<Record<string, unknown>>;

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What of `got` is not as `typed`, or null. `filled` counts the members left
 * out of that because the replica may have filled them in: none unless
 * `mayFill`. */
export function asTyped(
  typed: readonly BlockOp[], got: readonly unknown[], mayFill: boolean,
): { problem: string | null; filled: number } {
  let filled = 0;
  const differs = typed.length !== got.length || typed.some((op, i) => {
    const [want, have] = [op as Members, got[i] as Members];
    return [...new Set([...Object.keys(want), ...Object.keys(have)])].some((key) => {
      if (same(want[key], have[key])) return false;
      if (!mayFill || want[key] !== undefined || !FILLED[op.op]?.includes(key)) return true;
      filled += 1;
      return false;
    });
  });
  return { filled, problem: differs
    ? `typed as ${JSON.stringify(typed)}, and is ${JSON.stringify(got)}` : null };
}

export const samePosition = (a: SeenAt | null, b: SeenAt | null): boolean =>
  a?.cursor === b?.cursor && a?.generation === b?.generation;

export const showPosition = (at: SeenAt | null): string =>
  at === null ? "no position" : `${at.generation}:${at.cursor}`;
