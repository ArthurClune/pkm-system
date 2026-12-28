# Contract: sync and offline

How the web client applies the changes feed and stamps its conflict hashes,
case by case. The sync property (`web/src/props/sync/`) is written from this
file and never from the code: `conflictNoise.ts` from [Conflicts at push
time](#conflicts-at-push-time), and `sync.prop.ts` draws feed windows small
enough to reach [Block tombstones](#block-tombstones). A change in behaviour
edits the row here and the model together. Each section's principle, and why
it holds, is in [sync-and-offline.md](../sync-and-offline.md) under the same
section name; a reason that belongs to one row sits in that row.

## Block tombstones

| Window | Block tombstones |
|---|---|
| Short of the head | Recorded in `deferred_block_tombstones` with the cursor written in the same transaction. A block a later window ships live leaves the record |
| At the head | The recorded ones and its own apply, after its upserts; the record clears. A record whose cursor is not the current one is void |
| Snapshot | `applySnapshot` clears the record |

Between windows a deleted block stays editable, and an edit to it lands as a
conflict entry.

## Conflicts at push time

The client stamps `base_text_hash`, `base_subtree_hash` and `page_title`;
the server resolves the conflict ([write-path.md § Conflicts](../write-path.md#conflicts)).

| Batch | Its hashes |
|---|---|
| an editor batch | stamped while the editor builds it (`outline/baseTextHash.ts`, whose header says what the worker fills), against the tree it was planned from, so op N leaves the text op N+1's hash matches |
| an undo history entry | recorded unstamped (`withoutStamps`); `planReplay` (`outline/command.ts`) stamps at replay, against the page as it is then. An entry-time hash is stale and lands a spurious conflict |
| the same, when the page could not be read or the block is not on it | `base_text_hash` is of the text the replay sets out to change (`resolveAnchors`), so the server keeps a copy of any other |
| the same, a delete | no `base_subtree_hash`; it carries `copy_unless` ([contracts/frontend-editor.md § The undo history](frontend-editor.md#the-undo-history)) |
| an editor flush | taken over the text the user typed over ([contracts/frontend-editor.md § Drafts and commit points](frontend-editor.md#drafts-and-commit-points)), so of two concurrent edits from one base the later wins and the earlier becomes the conflict copy |
