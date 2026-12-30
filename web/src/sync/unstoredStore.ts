// pattern: Imperative Shell
// localStorage and Web Locks for the copy of text not yet stored
// (unstoredCore.ts). Every page load holds a lock named after itself for as
// long as it lives, and the browser frees it however the page goes. Holding
// that lock is the only licence to touch another page load's entries, so an
// entry is never written before the writer's own lock is granted.
import type { BatchId, ClientId } from "../api/brands";
import type { BlockOp } from "../api/ops";
import type { SeenAt } from "../replica/client";
import { listeners } from "./listeners";
import {
  entryKey, needsReplica, ownerOf, parseEntry, parsePosition, serialiseEntry,
  serialisePosition, type DraftText, type Entry, type EntryBase,
} from "./unstoredCore";

const POSITION_KEY = "pkm.sync-position.v1";

const lockName = (owner: ClientId): string => `pkm.unstored.${owner}`;

export type EntryStorage =
  Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export interface EntryLocks {
  request<T>(name: string, options: LockOptions,
             callback: LockGrantedCallback<T>): Promise<T>;
}

/** One dead page load's entries, its lock held by this one. The lock goes
 * back once each entry has been removed. */
export interface Claim {
  entries: readonly Entry[];
  /** Give the lock back and leave what entries remain where they are. */
  release(): void;
  /** Leave one entry where it is: the lock goes back once the others are
   * removed or left. */
  leave(id: BatchId): void;
}

export interface UnstoredStore {
  /** Keep a batch, naming the draft it was flushed from. Like `putDraft`,
   * false when it is not kept: no lock yet, or no room. What the id held
   * before then stays. */
  putBatch(id: BatchId, ops: BlockOp[], takesIn: BatchId | null): boolean;
  /** Keep a draft's present text in place of its last. When that fails the
   * last stays: half a line put back is better than none, and the false
   * says that the rest is at risk. */
  putDraft(id: BatchId, draft: DraftText): boolean;
  /** What `putDraft` last wrote for `id`, or null when nothing is there. */
  draft(id: BatchId): DraftText | null;
  /** Forget an entry this page load wrote or has claimed. */
  remove(id: BatchId): void;
  /** This page load has no usable replica, and had none for what it kept.
   * From now it asks for no lock whose entries it could only leave
   * (`needsReplica`), since a page load that can take them may be waiting. A
   * claim it has given out stays with whoever has it. */
  noReplica(): void;
  /** The replica's position, for every tab's entries to name. */
  notePosition(seen: SeenAt): void;
  /** Whether another page load, dead or alive, has entries here. */
  hasEarlier(): boolean;
  /** Claims of the page loads whose lock is free now. `each` hears of every
   * one as it is granted, since the last answer may be long in coming. */
  claimEarlier(each?: (claim: Claim) => void): Promise<Claim[]>;
  /** Hear of the claims that come free later: page loads alive now, and
   * those that start while anyone listens. `fn` must remove every entry or
   * call `release()` on every path, a failing one included: an error it
   * throws goes no further, and the lock would stay held for as long as this
   * page lives. */
  onLaterClaim(fn: (claim: Claim) => void): () => void;
}

export interface UnstoredDeps {
  owner: ClientId;
  storage: EntryStorage | null;
  locks: EntryLocks | null;
  /** Calls `fn` with the key each time another tab changes the storage. */
  onStorage(fn: (key: string | null) => void): () => void;
  /** Calls `fn` each time the page is shown again, for as long as it lives. */
  onShown(fn: () => void): void;
  /** The device's clock, in milliseconds. */
  now?: () => number;
}

export function createUnstoredStore(deps: UnstoredDeps): UnstoredStore {
  const { owner, storage, locks, onStorage, onShown, now = Date.now } = deps;

  // Any access can throw: storage switched off, or full.
  const read = (key: string): string | null => {
    try { return storage?.getItem(key) ?? null; } catch { return null; }
  };
  const erase = (key: string): void => {
    try { storage?.removeItem(key); } catch { /* it stays; ids dedupe it */ }
  };
  const write = (key: string, value: string): boolean => {
    if (storage === null) return false;
    try {
      storage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  };
  /** Every readable entry with its page load, or those of `only`. The rest
   * stay as they are. */
  const readAll = (only?: ClientId): { from: ClientId; entry: Entry }[] => {
    const found: { from: ClientId; entry: Entry }[] = [];
    try {
      for (let i = 0; i < (storage?.length ?? 0); i++) {
        const key = storage?.key(i) ?? "";
        const from = ownerOf(key);
        if (only !== undefined && from !== only) continue;
        const entry = from === null ? null : parseEntry(read(key));
        // An entry under another's key could never be removed by its id.
        if (from !== null && entry !== null && entryKey(from, entry.id) === key) {
          found.push({ from, entry });
        }
      }
    } catch { /* storage that cannot be listed holds nothing for us */ }
    return found;
  };

  /** This page load's own lock. "none": it asked, and has it no longer or
   * never got it. */
  let ownLock: "none" | "asked" | "held" = "none";
  let replica = true;
  let lastOrder =
    readAll().reduce((most, { entry }) => Math.max(most, entry.order), 0);
  /** By the clock, which every open tab shares: a count of its own would put
   * this tab's edit ahead of an earlier one in a tab that had made more. A
   * clock set back while two tabs are open can still swap their edits. */
  const nextOrder = (): number => {
    lastOrder = Math.max(lastOrder + 1, now());
    return lastOrder;
  };
  /** This page load's entries, with the place each keeps when rewritten. */
  const own = new Map<BatchId, number>();
  /** Those of `own` that have an entry, whatever became of a later write. */
  const written = new Set<BatchId>();
  /** Those that had one when the lock was lost. Another page load may have
   * sent it since, and the server answers an id once: a draft's later text,
   * kept under the same id, would be dropped. */
  const closed = new Set<BatchId>();
  /** What removing each claimed entry does. The id alone is the key: an
   * entry is never copied to a new owner, so no two owners hold one id. */
  const claimed = new Map<BatchId, () => void>();
  /** Page loads not to ask for: asked already, claimed, or left with an
   * entry by a claim, which the next page load is to try again. One claimed
   * in full may be alive, its lock lost, and keep more once it has it back. */
  const asked = new Set<ClientId>([owner]);
  /** By page load, what takes this one out of the line for its lock. */
  const inLine = new Map<ClientId, AbortController>();
  const later = listeners<Claim>();
  let listening = 0;
  let stopHearing = (): void => undefined;

  /** Runs `use` with the lock of `from`, which is held until what it returns
   * settles; with `ifAvailable`, `use(false)` when another holds it. */
  const withLock = async (
    from: ClientId, ifAvailable: boolean,
    use: (held: boolean) => Promise<void> | undefined,
    signal?: AbortSignal,
  ): Promise<void> => {
    await locks?.request(lockName(from), { ifAvailable, signal },
                         (lock) => use(lock !== null));
  };

  /** Ask for this page load's own lock, unless it has it or has asked. The
   * browser can refuse it, or take it back. */
  const askForOwn = (): void => {
    if (ownLock !== "none") return;
    ownLock = "asked";
    withLock(owner, false, () => {
      ownLock = "held";
      return new Promise<void>(() => undefined);
    }).catch(() => {
      ownLock = "none";
      for (const id of written) closed.add(id);
    });
  };
  askForOwn();
  // Not as it is lost: a browser that goes on refusing would be asked for ever.
  onShown(askForOwn);

  const put = (id: BatchId, entryOf: (base: EntryBase) => Entry): boolean => {
    if (ownLock !== "held" || closed.has(id)) return false;
    const order = own.get(id) ?? nextOrder();
    own.set(id, order);
    const seen = parsePosition(read(POSITION_KEY));
    const kept = write(entryKey(owner, id),
                       serialiseEntry(entryOf({ id, order, replica, seen })));
    if (kept) written.add(id);
    return kept;
  };

  const entriesOf = (from: ClientId): Entry[] =>
    readAll(from).map((e) => e.entry);

  /** Whether to ask for the lock of `from` now. Without a replica, only for
   * entries that this page load may take: any made later, or marked anew, is
   * heard of as it is written. */
  const worthAsking = (from: ClientId): boolean => {
    if (replica) return true;
    const entries = entriesOf(from);
    return entries.length > 0 && !needsReplica(entries);
  };

  /** The claim on a page load whose lock this one now holds, and when to give
   * the lock back; undefined when there is nothing it may take. */
  const claimOf = (
    from: ClientId,
  ): { claim: Claim; done: Promise<void> } | undefined => {
    if (!worthAsking(from)) return undefined;
    const entries = entriesOf(from);
    if (entries.length === 0) return undefined;
    let giveBack!: () => void;
    const done = new Promise<void>((resolve) => { giveBack = resolve; });
    const left = new Set(entries.map((e) => e.id));
    const letGo = (id: BatchId): void => {
      claimed.delete(id);
      left.delete(id);
      if (left.size === 0) giveBack();
    };
    for (const { id } of entries) {
      claimed.set(id, () => {
        erase(entryKey(from, id));
        letGo(id);
      });
    }
    const release = (): void => { [...left].forEach(letGo); };
    return { claim: { entries, release, leave: letGo }, done };
  };

  /** Gives out the claim on a page load whose lock this one now holds. The
   * result settles when the lock is to go back, with whether the claim left
   * an entry of its own. The page may have written another meanwhile, before
   * it heard that its lock had gone. */
  const giveOut = async (
    from: ClientId, give: (claim: Claim | null) => void,
  ): Promise<boolean> => {
    const taken = claimOf(from);
    give(taken?.claim ?? null);
    if (taken === undefined) return false;
    await taken.done;
    const claimedIds = new Set(taken.claim.entries.map((e) => e.id));
    return entriesOf(from).some((e) => claimedIds.has(e.id));
  };

  /** `from` may be asked for again, its lock given back. What it kept since
   * was heard of while it could not be. */
  const mayAskAgain = (from: ClientId): void => {
    asked.delete(from);
    if (listening > 0 && entriesOf(from).length > 0) waitFor(from);
  };

  /** Claim `from` once its page is gone. */
  const waitFor = (from: ClientId): void => {
    if (locks === null || asked.has(from) || !worthAsking(from)) return;
    asked.add(from);
    const leaving = new AbortController();
    inLine.set(from, leaving);
    let left = false;
    withLock(from, false, async () => {
      inLine.delete(from);
      if (listening === 0) return;
      left = await giveOut(from, (claim) => {
        if (claim !== null) later.emit(claim);
      });
    }, leaving.signal).then(() => {
      if (!left) mayAskAgain(from);
    }).catch(() => undefined);
  };

  const claimNow = (from: ClientId): Promise<Claim | null> =>
    new Promise((resolve) => {
      asked.add(from);
      let left = false;
      withLock(from, true, async (held) => {
        if (held) left = await giveOut(from, resolve);
        else resolve(null);
      }).then(() => {
        if (!left) mayAskAgain(from);
      }).catch(() => { resolve(null); });
    });

  const earlierOwners = (): ClientId[] => locks === null ? []
    : [...new Set(readAll().map((e) => e.from))]
      .filter((from) => !asked.has(from) && worthAsking(from));

  return {
    putBatch: (id, ops, takesIn) =>
      put(id, (base) => ({ kind: "batch", ...base, ops, takesIn })),
    putDraft: (id, { uid, text, base: typedOver, pageTitle }) =>
      put(id, (base) => ({
        kind: "draft", ...base, uid, text, base: typedOver, pageTitle })),
    draft(id) {
      const entry = parseEntry(read(entryKey(owner, id)));
      return entry?.kind === "draft" ? entry : null;
    },
    remove(id) {
      written.delete(id);
      if (own.delete(id)) erase(entryKey(owner, id));
      claimed.get(id)?.();
    },
    noReplica() {
      replica = false;
      for (const id of own.keys()) {
        const key = entryKey(owner, id);
        const entry = parseEntry(read(key));
        // Unmarked after a failed write, it waits for a page load that has
        // a replica.
        if (entry !== null) write(key, serialiseEntry({ ...entry, replica }));
      }
      for (const [from, leaving] of inLine) {
        if (worthAsking(from)) continue;
        inLine.delete(from);
        asked.delete(from);
        leaving.abort();
      }
    },
    notePosition(seen) {
      // With an old position the server could take an edit for one made
      // before a page was deleted and made again, and drop it.
      if (!write(POSITION_KEY, serialisePosition(seen))) erase(POSITION_KEY);
    },
    hasEarlier: () => earlierOwners().length > 0,
    async claimEarlier(each) {
      const claims = await Promise.all(earlierOwners().map(async (from) => {
        const claim = await claimNow(from);
        if (claim !== null) each?.(claim);
        return claim;
      }));
      return claims.filter((claim) => claim !== null);
    },
    onLaterClaim(fn) {
      const forget = later.add(fn);
      listening += 1;
      if (listening === 1) {
        stopHearing = onStorage((key) => {
          const from = key === null ? null : ownerOf(key);
          if (from !== null) waitFor(from);
        });
        earlierOwners().forEach(waitFor);
      }
      let heard = true;
      return () => {
        if (!heard) return;
        heard = false;
        forget();
        listening -= 1;
        if (listening === 0) stopHearing();
      };
    },
  };
}
