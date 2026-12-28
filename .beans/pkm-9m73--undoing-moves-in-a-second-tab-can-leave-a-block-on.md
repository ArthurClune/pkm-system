---
# pkm-9m73
title: Undoing moves in a second tab can leave a block one place off
status: todo
type: bug
priority: low
created_at: 2026-12-27T22:55:07Z
updated_at: 2026-12-28T00:12:48Z
---

In a second tab, undoing moves can leave a block one place off. No text is lost. A second tab has no replica, so an undo there puts the tab's own waiting writes on the server's answer (`readOwnWrites`), and the answer does not say which of them it has.

Two cases, both found in review, with five blocks a to e:

| Case | Steps | Got | Right | Before pkm-kf3d |
|---|---|---|---|---|
| The server takes over 2 s to answer a write (held 3 s) | "b up, b down", then Cmd-Z twice quickly | acbde | abcde | right |
| The same | "d up, b down", then Cmd-Z twice quickly | abced | abcde | right |
| Offline | three moves and a text, all undone, then online again | bacde | abcde | the same wrong order |

With the answers held 0 or 400 ms, all four pairs of moves that were tried come out right.

**Cause of the first two.** An undo waits for a waiting move for at most `REFRESH_WAIT_MS`. Past that it is put on the answer. On a link that is only slow the server nearly always has it by then, so it is on twice, and the next undo reads an order that never was. Before pkm-kf3d such a write was left off, which is the better guess in that case and the wrong one offline.

**Suggested.** Put a waiting move on only if the answer does not already have the block at that parent and key, and leave out a delete of a block that is already gone. A create is left out already. Check first whether that also puts the offline case right: there the server has none of the moves, so its cause may be another one. If it is, split that off.

The undo property already reaches the first case ("a move put on an answer that had it") and does not judge the order there (`twice` in `web/src/props/outline/undoRun.ts`). A fix takes that exemption out.

## Checklist

- [ ] A waiting move that the answer has is not put on it again
- [ ] The offline case is explained, and fixed or split off
- [ ] The property judges the order there too
- [ ] The rows "Such a write is still waiting when the server answers" in contracts/frontend-editor.md say the new rule


A text of this tab that waits is put on such an answer twice as well. It then hides what came after it, so a delete made next can leave a copy that nobody needs. The property found that, and does not judge it while `twice` holds.
