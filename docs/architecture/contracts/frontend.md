# Contract: the app shell

What the app shell's paged lists, its todo lists and its chat machine do, case
by case. The property models in `web/src/props/journal`,
`web/src/props/files`, `web/src/props/todos`, `web/src/props/backlinks` and
`web/src/props/assistant` are written from this file and never from the code,
so a change in behaviour edits the row here and the model together. Each
section's principle, and why it holds, is in [frontend.md](../frontend.md)
under the same section name; a reason that belongs to one row sits in that
row.

## Paged lists

| List | The rule |
|---|---|
| Linked references | Show more and load-all overlap, so the section is loading until every walk settles; no walk starts while a sync refresh is in flight |
| Unlinked references | A delivered Link leaves the loaded list and `total`, because the server's list has shifted left. Show more asks from the count of loaded blocks still listed (`nextOffset` says why) |

## The Journal

The days on screen are a contiguous, newest-first run of the non-empty days
`/api/journal` serves, starting at today. `views/journalPaging.ts` keeps one
load in flight at a time.

| Event | Load it starts | When it lands |
|---|---|---|
| mount, or "Load older days" with nothing on screen | head: `BATCH` days | replaces the days |
| the sentinel or "Load older days" | older: `BATCH` days `before` the oldest shown; ignored while a load is in flight or the past is exhausted | appends |
| resync | head: as many days as are on screen, at least `BATCH`, at most `SERVER_MAX_DAYS`; supersedes the load in flight | replaces the days |

| Situation | Outcome |
|---|---|
| a load fails | the days and their cursor stay as they were, so "Load older days" after a failed resync continues from the oldest day shown |
| the error | shows only while the latest completed load failed |
| a result for a superseded load | changes nothing |
| a batch shorter than asked for | the past is exhausted |
| a resync over more than `SERVER_MAX_DAYS` days | the server clamps `days` to `SERVER_MAX_DAYS`, so the oldest drop; scrolling loads them back |

## The `/files` browser

| Event | Outcome (`views/filesPaging.ts`) |
|---|---|
| a filter change | clears the selection and bumps the generation at the keystroke, not when the debounced reload fires |
| until the reload lands | `items` and `total` belong to the old filter |
| Select all, Load more | each excludes the other, in the buttons and in `filesPaging` |

## The todo feed

One list of todos sits above the routes. `todos/feed.ts` holds the last
`/api/todos` answer (`base`) and replays over it the batches that answer may
not hold (`pending`). `wanted` says a reload is needed; `todos/feedStore.ts`
decides when it runs (the last table below). These hold throughout:

- A block whose latest edit is this tab's shows that edit: it is listed with
  the text when that is a todo, and not listed when it is not. A todo whose
  `section` it is shows the new text there, todo or not. Until the edit
  is delivered, nothing replaces it. After that, an answer that covers it does,
  or news of another device's edit. Two edits are not held to this: one to a todo whose page is not
  known, and a `create` of a plain block, which is not kept.
- With `wanted` false, no load in flight and nothing pending, the list is the
  server's. One thing can be old: an answer read without the finished todos
  does not name every finished todo above a listed one. Plain text typed over
  such a one is quiet, so the listed todo's `section` and `parent` stay as they
  were until the next load. A view that needs finished todos asks for one as it
  mounts.
- `feedEntries` gives the same array until the list changes, because React
  reads it as a snapshot.

A batch is **settled** once the server has it: a remote batch when it is told
of, a local one when it is delivered. A settled batch is **quiet** when it
only typed plain text, into blocks that neither `base` nor a pending edit
makes a todo, and that are the `section` of no todo in `base`.

| A batch | Outcome | Reason |
|---|---|---|
| holds nothing but other ops (a collapse, a heading), or is local and besides those only creates plain blocks | the same state object | a new block is in no answer. One an undo makes again as plain text may be, but its delete wants a reload, which puts the list right |
| local, with any `update_text` | kept, even when it changes nothing; then the array and `wanted` stay as they were | another device can make the block a todo before the server has this text, which then wins |
| local, with any `delete` or `move` | kept, whatever it names | the block may hold todos or take them to another page, so the reload has to come after the server has it |
| remote and quiet, with no load in flight | the same state object | the last answer and any later one agree with it |
| settled and quiet, while a load is in flight | kept with `wanted` untouched, and judged again when that load lands: it goes if it is still quiet, else `wanted` | typing through a slow load must not start one load after another |
| delivered, with earlier batches still undelivered | those lose their edits of the blocks this one edits, before it is judged quiet. They keep their other edits, and a delete or move still wants a load once delivered | the server takes this tab's batches in order, but the queue can report one late (`opQueue.ts`, `finishAllDeliveries`). The older text would otherwise cover the newer until that report |
| delivered and quiet, with no load in flight | leaves `pending`, no reload | |
| settled and not quiet | kept, and `wanted`; a load started from now on covers it | |
| `stored`, with a `delete` or `move` | `wanted`; the batch stays in `pending` | offline, the replica's answer already has it |
| `dropped` | leaves `pending`, and `wanted` | |
| one the feed never kept, on `delivered`, `dropped` or `stored` | the same state object | |

Kept batches replay as one sequence: settled ones first, then this tab's
undelivered ones. The server will take an undelivered edit after every settled
one, so a remote edit told later must not cover it. Settled batches keep the
order they settled in, so of two delivered edits the later shows.

| A replayed op | Outcome |
|---|---|
| `update_text` on a listed block | the new text, `updated_at` the batch's time; text that is no todo leaves the list |
| `update_text` to a todo on an unlisted block | listed last on its page: the op's `page_title`, else the batch's title, else the page the block was listed on when this tab made the edit. `updated_at` is the batch's time and `created_at` is null, since the op does not say. With no page known it is not listed, and the batch sets `wanted` as it arrives |
| `create` of a todo | listed last on its page, `created_at` and `updated_at` the batch's time |
| either of those two, for a block new to the list or one that an earlier edit took off it (a listed todo typed to plain text and back) | it has no `section` or `parent` until the reload, whatever it had before |
| `update_text` or `create` of a listed todo's `section` | every todo under it has the new text in its `section`, and keeps its place and its `updated_at`. When the new text is a todo, the todos under it keep that `section` until the reload |
| `create` of a listed block | sets its text, as an `update_text` does: the answer already had the block, or an undone delete made it again under the same uid |
| `delete` of a listed block | leaves the list; its children stay until the reload |
| `delete` of a listed todo's `section` | nothing until the reload |
| `move` | nothing until the reload |

| A load | Outcome |
|---|---|
| none yet | the list is null, and `wanted` is true from the start |
| starts | `wanted` clears, any load in flight is superseded, and this one covers the batches settled by now |
| lands | `base` is the answer, covered batches go, the rest replay over it, the error clears |
| fails | the error is set and `wanted` is true again; `base` and `pending` stay. When it is tried again is in the table below |
| answers after being superseded | the same state object |

The store loads when something is told, and never for any other reason, so
each load answers for at least one thing told since the last one began. A
load is **live** from its start until it lands, fails or is superseded.
**News** is a batch, or a report on one, that the feed kept and that leaves
`wanted` true.

| What happens | The store loads |
|---|---|
| anything, before the provider starts the store or after it stops it | not at all, and a waiting reload is dropped. The feed still takes in what it is told |
| the store starts, a view mounts, or Retry, with no load live | at once |
| the same, with a load live | not at all: that load serves. When a view needs finished todos and the live load leaves them out, at once |
| a resync | at once, whether or not a load is live |
| news, with no load live | `RELOAD_DELAY_MS` after the last news |
| a write that is no batch (`subscribeOtherWrites`), or a reconnect | as for news |
| the first connection, when the last load failed | as for news. After a load that landed, not at all, or each start would read everything twice |
| any of the last three rows, with a load live | `RELOAD_DELAY_MS` after that load lands or fails, unless one that began since covers it |
| a load lands or fails with none of that told since it began | not at all. A failing server would otherwise get a steady stream of requests |
| a superseded load answers or fails | not at all |
| the queue is disposed with a batch undelivered | not at all, and the batch stays: the replica still holds it |
| local storage takes a batch | `stored` is told only while the socket is down. Connected, the load would read a server that has yet to get the batch |

| A load's request | Reads |
|---|---|
| no mounted view needs finished todos | the open todos |
| a mounted view needs them | the open and the finished todos, in two requests; either one failing fails the load. A todo changed between the two can be in both answers, and is listed as the later `updated_at` has it |
| made before the last such view went | the finished todos stay listed until the next load |

`holdsDone` is whether the last load to land read the finished todos. A view
says there are none only then: opened from another page, it starts with a list
that leaves them out.

## The add line

The Todos page's add line (`todos/addDraft.ts`) holds what is typed, the day
picked, and the date words put back as text with the ×. These hold throughout:

- No word typed is lost: each is in the todo's text or in the date words.
- No word but a date goes unseen: when `by` or `on` goes with the date, the
  chip shows the words as typed.
- The date on the chip, or the words it shows for one, is what the todo gets if
  it is added now.
- `due` is left out, never null, when nothing was typed or picked. Null is No
  date.
- A line that is already a todo takes a typed or picked date in its marker,
  and otherwise keeps the one it has.

| Case | Rule | Reason |
|---|---|---|
| The line ends in a date with text before it | It is the date, and leaves the text | |
| `by` before the date | It goes with the date | "call the bank by" is no todo |
| `on` before the date | The same | |
| `on` before `today` or `tomorrow`, in any case | It stays in the text | nobody says "on tomorrow" of a day, so it belongs to the verb: "log on today" |
| `by` or `on` went with the date | The chip shows the words as typed, then the day they stand for | the `on` of "check on monday" may have been meant as text, and the × puts it back |
| The same, and the words name the day as the chip would ("by today") | The chip shows the words alone | |
| The same, at a phone's width | The chip shows the words alone | the line needs the room |
| × on date words | They stay text while they stand whole in the line, whatever is typed before or after them | "enjoy the sun" ends in a weekday |
| The same words typed again: at another place, after a change to the kept ones, or in a new line once this one is emptied or pasted over | They are a date again | what was kept is that place in the line, not the word |
| × twice in one line | Both are kept | the end of the line can come back to the first |
| Different date words around kept ones ("the sun" to "the sunday", "jan" to "3 jan") | They are a date | |
| Enter, and the todo is queued | The line, the picked day and the kept words go, in the same task | the next key typed starts the next line |
| Enter, and the add is refused on the spot | All three stay as they are | |
| The server refuses the todo later | The notice quotes its whole text and its date; the line is left alone | another todo may be in it by then |
| A day picked, or No date | It wins until the todo is added or another is picked, and date words stay in the text | |

## The due strip's rows

A daily note's strip stands above the outline, so whatever comes or goes in it
moves the line being typed, or the button about to be clicked. It is therefore
**held** (`todos/stripHold.ts`) while a block or table cell is being edited in
any outline, and while a press or a drag lasts. These hold throughout:

- Held, it lists the same todos in the same order. The strip itself, the line
  that says it could not load, and its notice neither come nor go.
- Not held, it lists exactly `stripEntries` (`todos/sections.ts`).
- What a listed row says, and the counts, are always as the feed has them now.
  A row the feed no longer has, such as one with a half-typed marker, keeps
  the last text it had there.
- With no editor open, no button down and nothing dragged it is not held.

| Case | Rule | Reason |
|---|---|---|
| It has shown nothing yet when the hold begins | It goes on showing nothing, whatever loads | the whole box would drop in above the line |
| `/todo`, then Enter and more typing | The todo is listed once the editor is left, not on Enter | the next block is being typed in |
| Midnight | The rows stay and the counts change; today's own page keeps its strip | |
| A tick, a date or Undo in the strip | Shows at once, after the press. The click also leaves any open editor | the user's own change must not seem to do nothing |
| Dismiss, while a newer notice waits | Takes down the one shown; the newer one shows once the hold ends | it may tell of a refusal nobody has seen |
| A listed block was deleted | The row stays until the hold ends, and a click on it writes nothing | the tab may still have the block's old text |
| The editor or the press ends | Judged in the next task | the click follows the release in its task, a drop is still to be handled, and between two blocks no editor has the focus |
| An editor is taken off the page | It says so itself (`editorGone`) | a browser need not tell of focus lost with its element |
| A drag begins | It is a press of its own, and lasts until the drop or the drag's end. A cancelled pointer ends nothing | a drop zone measures the rows once per drag, so a block would land elsewhere than aimed. A browser cancels the pointer as a drag begins, and one by touch may start with no button down |
| Files are dragged in from outside | Held as long as the app takes it for a drag (`DndContext`) | nothing on the page is pressed |
| The dragged handle leaves the page | Its own `dragend` ends the press | the window does not hear it |
| The release is never heard: over an embedded frame, or taken by a menu | The press also ends at a context menu, a key other than a modifier, the window losing the focus, or a move with no button down | else it would be held for good. A modifier may be held for the click itself, and repeats on some systems |

## The chat machine

The turn's phases and moves are the diagram in
[frontend.md § The chat machine](../frontend.md#the-chat-machine).

| Case | Rule | Reason |
|---|---|---|
| Stop while creating | Stop in `creating` keeps the conversation the create returns but starts no stream from it | A create cannot be called back |
| Stop while streaming | Stop in `streaming` posts a stop (`postStop`), and the panel stays busy until the server's turn is over ([assistant.md § The turn phase](../assistant.md#the-turn-phase)) | |
| Output after Stop | From Stop on, nothing of that turn reaches the panel: no stream event (text, tool line or card), and no confirm POST's result, bar an Allow's count in `allowedInTurn` | |
| A failure after Stop | A failed create or stream after Stop, the abort included, shows no error line | |
| Stop and the cards | Stop in `streaming` clears the cards | Stop declines every parked confirm on the server (`ClaudeConversation.stop_turn`, `_decline_pending`), so no card is left to answer |
| A send after an aborted stream | `streamWithBusyRetry` retries the 409 the send meets | The server may still be draining |
| A request's result | Every request's result names its turn, and changes nothing on screen unless that turn is busy and not stopping. That includes a failed confirm POST | New chat clears the transcript at once, so a superseded turn's events must not fold into the new one. After Stop no card is left to answer again |
| A stream's 404 | A stream's 404 re-creates the conversation once, with the same model, in the same turn. A second 404 fails the turn | The server answers 404 for a conversation it has reaped, evicted or retired as dead, including one whose harness was lost (`HARNESS_LOST`) |
| The model picker | While a conversation is creating or open, the picker shows its model as the create returned it, and is locked. Otherwise the models list's default applies until the user picks | A conversation keeps the model it was created with |
| Posting the stop | The driver posts the stop only once the stream's response has opened, and retries no 409 after Stop. A stream that settles first posts nothing | `POST …/stop` names no turn. An opened response means the server has reserved this turn, so the stop cannot reach another |
| A stopped turn's end | A stopped turn ends only once its stop POST has settled (`stopSettled`) | The server acts on a stop before it answers, so a settled POST cannot stop a later turn |
| The stop fallback | If the POST fails, or the turn has not ended within `STOP_ACK_TIMEOUT_MS` (`chatDriver.ts`), the driver aborts the stream and the POST | The server's stop is unbounded while the prompt is still being written ([contracts/assistant.md § The turn phase](assistant.md#the-turn-phase)), and the panel must still be freed. An aborted POST can still reach the server later and stop the next turn |
| An unasked `turn_stopped` | A `turn_stopped` for a turn that did not stop ends it with `UNASKED_STOP_MESSAGE` | The stop was meant for an earlier turn; the user is told the reply was cut short |
| New chat | New chat aborts the stream, a stopping turn's included, and sends the DELETE only after that stream settles. A conversation created for a superseded turn is deleted | The server sees the dropped connection and ends the turn before it closes the conversation |
