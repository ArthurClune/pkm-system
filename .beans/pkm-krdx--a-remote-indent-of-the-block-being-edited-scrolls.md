---
# pkm-krdx
title: A remote indent of the block being edited scrolls a reader back to it
status: todo
type: bug
priority: deferred
created_at: 2027-01-01T12:22:45Z
updated_at: 2027-01-02T09:50:51Z
---

Another device moves the focused block, or an ancestor of it, under a different parent. A reader who has scrolled away from the block is brought back to it at once.

Seen in Chromium (scroll position 100 before, 1415 after) and in the iPad simulator's Safari (100 before, 1306 after), each time it was tried. These leave the page where it was: an edit of the block's text from elsewhere, a move under the same parent, a block added or deleted above, a reconnect.

Cause: a new parent mounts the textarea anew (docs/architecture/contracts/frontend-editor.md, the row on a remote batch that reparents the block). The new textarea is treated as an editor that opens: `useBlockDraft` calls `focus()`, which scrolls to it in any browser, and on a phone `useEditorPlacement` shows the line above the bar.

Found while fixing pkm-hu4x, which was another cause of the same symptom.

- [ ] Write the rule: does a textarea that takes over from another one scroll?
- [ ] An e2e test beside "stays there on an edit from elsewhere" in web/e2e/phone-keyboard.spec.ts that fails without the fix
- [ ] Fix it; check that a local Tab still brings the line into sight

Deferred by Arthur on 2027-01-02.
