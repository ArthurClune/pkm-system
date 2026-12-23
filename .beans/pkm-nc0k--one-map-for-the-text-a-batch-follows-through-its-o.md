---
# pkm-nc0k
title: One map for the text a batch follows through its ops
status: todo
type: task
priority: low
created_at: 2026-12-23T18:34:18Z
updated_at: 2026-12-23T18:34:18Z
---

`_TreeModel.texts` and `_TextModel.held` in `server/src/pkm/batch.py` both follow each block's text through a batch's planned ops: the first for the hash of a `delete`, the second for the text a `mark` changes. One map from uid to text would do, with the page title a `mark` needs kept beside it.

They differ in what an op does to a deleted block: `_TreeModel` ignores an update of one, as the server will, while `_TextModel` applies it so that a later `mark` still has the text to send. The one map has to keep both answers.

Left out of pkm-n7ur because that part of the file changed three times during the work, each time to close a silent loss of another device's text, and it is well covered as it stands. Joining the maps changes no behaviour, so it can be done on its own with the property tests in `server/tests/props` as the check.
