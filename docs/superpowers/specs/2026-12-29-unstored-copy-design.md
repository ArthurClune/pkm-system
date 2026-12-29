# A copy on the device of text not yet stored

Fixes pkm-rbnt and pkm-jt6q, and settles pkm-iaop. The idea was agreed with
Arthur on 2026-12-29; this document awaits his approval.

## Intent

An edit is safe once the replica's worker has stored it in `pending_ops`.
Until then it is only in the page's memory, and a page that goes takes it.
Arthur has lost text this way: by switching away from the app on iOS, which
then freezes and kills it, and by closing a tab straight after typing. The iOS
case matters most, because nobody chose to close anything, and no warning can
be shown there.

The page itself will keep a copy of what is not yet stored, in `localStorage`,
which needs no worker and no last-moment event. The next page load puts it back.

## When text is only in memory

| Case | For how long |
|---|---|
| A draft, while typing | the debounce; for as long as the caret stays in it, inside a half-typed `[[ref` or `#tag` |
| The database is still opening | a moment, or longer when it has to retry |
| A recovery holds the worker | the whole snapshot download |
| The worker stalls or the page dies before it runs the enqueue (WebKit) | up to about a second seen |
| No usable replica: a second tab, or a failed open | until the server acks |

**A slow connection is worse than none.** Storing an edit does not use the
network, so offline it is quick. But a recovery holds the worker while a
snapshot downloads, and the lease is renewed for as long as bytes arrive.
Offline that download fails at once. With no replica, a slow POST is the whole
time at risk.

An edit that is stored but not yet sent is not lost. It goes out when that
device next opens the app. Until then other devices lack it.

## Goals

- Text typed in a block survives the page going at any moment, on every
  browser, whatever the replica and the network are doing.
- It comes back once, in the right block, under the usual conflict rules. It
  never overwrites newer text without a conflict copy.
- The browser asks before a reload only when something really would be lost.
- A page that was about to go, and stayed, has saved nothing half-typed.

## Non-goals

- Sending edits while the app is closed or frozen.
- Text outside the outline's blocks: a table cell still open, a new todo or
  topic not yet entered, an assistant message, a file still uploading.
- Tab hide. It still flushes a half-typed link, as now, so switching apps
  mid-link can still make a stray page.
- Undo of an edit that was put back, as for any edit an earlier page load left.

It would be a failure for this to duplicate text, bring back text that was
deleted since, slow typing, or let one tab take another live tab's text.

## Approaches

| Way | Verdict |
|---|---|
| Before a reload the app makes, wait for the queue to settle | Does not cover a kill, a closed tab or the browser's own reload |
| A small second database for waiting batches | Same questions of order and ownership, more code, and still asynchronous, so it can lose the last edit the same way |
| **`localStorage`, written as the text changes** | Chosen. Synchronous, and there before the replica opens. Limited in size, which the fallback below covers |

Writing only as the page goes was considered too. It would write less, but it
rests on `pagehide` or `beforeunload` running and on WebKit keeping a write
made that late.

## What is kept

One entry for each batch and one for each pending draft, under a versioned key
that names the page load that made it (its `clientId`) and the entry.

| Entry | Holds | Written | Removed |
|---|---|---|---|
| batch | `batch_id`, the ops as enqueued, the draft it takes in if any, the [sync position](#the-sync-position), whether its page load had a usable replica, its place in order | inside `opQueue.enqueue`, before it returns, so the id is minted there | once the replica has stored it and no lane entry it follows is left, the server has acked it, or it is refused or discarded |
| draft | block, `text`, `base`, page title, a `batch_id` of its own, its place in order | at each change of the pending draft | when the draft ends, right after the batch it became is written |

- A batch the queue refuses at once, over a text limit, gets no entry.
- When a persist fails or times out and the batch joins the in-memory lane, the
  entry stays until the lane entry is acked or discarded.
- A stored batch that follows a lane entry keeps its own entry, because only
  the page's memory (`follows`) says which of the two goes first.
- A batch names the draft it takes in, so a death between writing the one and
  removing the other cannot bring the draft back over its own batch. `enqueue`
  is told of the draft for this.
- Entries are separate, not one value, so a keystroke does not rewrite a long
  lane.
- Disposing the queue removes nothing.
- An entry of a version this build does not know is left alone, so rolling the
  app back loses nothing.

## Whose copy it is

Each page load holds a Web Lock named after its `clientId` for as long as it
lives. The browser frees it when the page goes, however it goes. A page load
that finds entries of another asks for that lock, and puts the entries back
only once it is granted.

- After a kill or a reload the lock is free at once, or as soon as the old
  page has gone.
- A live second tab keeps its own entries. When it closes, a tab still open
  is granted the lock and may take them over.
- **Only a page load with a usable replica takes entries that one with a
  replica made.** Such a batch can depend on rows still in `pending_ops`, which
  a page load without a replica can neither see nor send: text would reach the
  server before the line it is in. Without a replica, a page load takes only
  the entries of others that had none, and puts them in its lane. The rest
  wait for a page load that has one.
- Two tabs waiting for one lock take turns, and the second finds nothing left.
- A page looks at startup, and when a `storage` event shows it a new page load.

## Putting it back

Per page load found, in the order the entries were made, batches before drafts:

1. Leave out a draft that a batch names.
2. Write each as this page load's own entry, then remove the old one. A death
   in between leaves both, with one `batch_id`.
3. Put them in the queue under their own `batch_id`s, before the first drain
   and the first pull when the lock was free. Typing never waits for this, and
   an edit typed meanwhile goes behind them.
4. Show them (below).

A draft becomes the `update_text` it would have flushed, half-typed link
included: a stray page is better than lost words. A draft with nothing to send
is dropped. One holding a title the server refuses goes to
`DroppedDraftNotice`, with its text to copy, and its entry stays until that is
dismissed.

**The queue ends in the order the edits were made, stored rows included.** A
stored batch can follow one that was only in the lane, so putting back cannot
just append. The worker does it in one transaction, as a window does: take the
pending effects off, place the batches, replay the queue. A row already posted
is not moved.

This is a new way into the worker, beside `enqueueBatch`, which would store a
batch twice, fill in missing hashes and record its own cursor:

| The batch | Then |
|---|---|
| has a row in `pending_ops`: stored, but the page died before it heard | keeps that row's ops, and is not added again |
| was applied by the server, the ack lost | the stored ack answers it. `applied_batches` is never pruned. The replica must end at the server's text, not at the batch's |
| edits a line that changed since | a conflict copy, by the `base_text_hash` it carries |
| edits or deletes a line that is gone or changed | as for any late batch |
| is refused by the server | the ordinary rejected-batch repair |

**A put-back batch goes out with the guards it was made with.** The producers
stamp base hashes on the page (`outline/baseTextHash.ts`). The worker must not
fill in a missing one from the replica's present text, which can be newer than
what the user saw.

### The sync position

`seen_seq` lets the server drop an edit to a page deleted since. A put-back
can be days old, so it needs one, or it could bring a deleted page back. While
the database is opening, the page does not know its cursor. So the page that
has the replica also keeps its cursor and generation in `localStorage` as they
move, and an entry takes them from there. An entry whose generation is not the
replica's goes out without `seen_seq`, as does one made before any was saved.

### Showing it

| Put back | Shown |
|---|---|
| at startup, into the replica | as a leftover of an earlier page load. `adoptLeftovers` reads after it, so the pages and the todo list need no new state |
| later, from a tab that closed, or into the lane | once delivered, by the refetch that follows a flush on first connect (`viewsAreStale`) |

The second case shows late, and offline not until the page is next read. It
is not tracked as a leftover, because the pages and the todo list take a
leftover to be stored and older than every edit of this page load.

## The question before a reload

`beforeunload` no longer flushes a draft, held or not. That settles pkm-iaop:
if the page stays, the draft is still a draft.

| At a reload or close | The browser asks |
|---|---|
| everything at risk has an entry | no |
| a write to `localStorage` failed: full, or not available | yes, for what has no entry |
| the browser has no Web Locks | the copy is not used at all, and today's rules stand |
| a pending or dropped draft holds a refused title | yes, as now |

This replaces `keepsUp` and `storesAtOnce` as the test, except where the copy
is not used. The banners that say edits exist "only in memory here" say so only
of edits with no entry. Otherwise they say that the edits are kept on this
device and are sent when the server can be reached.

## How we know it works

- **In WebKit on a Mac, done:** a throwaway page wrote a rising number to
  `localStorage` every 40 ms and was then killed, eight times for each row.
  The dead page's Web Lock was free at the next load every time.

  | What went | Kept |
  |---|---|
  | the page reloaded | every write |
  | the page's process killed, WebKit's storage process alive | every write |
  | every process killed, 0.7 s after the last write | every write |
  | every process killed while still writing | up to about the first half second; the last few tenths were lost |

  So WebKit puts writes on disk about twice a second, and only the death of
  its storage process within that time loses any. That is the limit of this
  design, and a crash of the whole device is the likely way to meet it.
- **On a real iPhone, done:** the same page as a home-screen app, swiped away
  while it was writing, twice. Every write was kept, 105 of 105 and 89 of 89,
  and the lock was free at the next open. iOS ran `visibilitychange` and
  `pagehide` both times. An app that iOS froze and killed later, by itself, was
  not seen; the kills on the Mac, which ran no event, stand in for it.
- **Sync property:** a page load can end at any step, including between two
  writes of one enqueue, and its entries survive it. Persists fail at random, so
  lane entries and stored rows mix. Every edit ends up on the
  server, in a conflict copy, or refused, and no edit lands twice. Every
  replica ends equal to the server. Two tabs share one storage. Each rule gets
  a reach floor and a mutant.
- **Draft property:** at every step, the entry is what a flush would send.
  `beforeunload` changes no draft.
- **Browser tests:** `early-typing.spec.ts` changes from "asks" to "keeps and
  asks nothing", and gains a closed tab, a second tab and a full storage.
- **By Arthur, on the iPhone:** type and swipe away; the same with a slow
  connection.
- **Perf:** no added render or query for a keystroke.

## Documents to change

`sync-recovery.md` and its contract (the lane, what a reload loses, what is
asked), `frontend-editor.md` and its contract (drafts at `beforeunload`),
`sync-and-offline.md` (the replica's storage), and the header of
`unloadGuard.ts`.

## Left to the builder

How the worker's transaction is built from the parts `applyWindow` has, names,
key format, module boundaries (the entries and their order are a
functional core; storage and locks a shell), and whether a large batch is worth
an entry when the replica will store it in a moment.
