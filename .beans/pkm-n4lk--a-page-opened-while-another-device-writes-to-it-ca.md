---
# pkm-n4lk
title: A page opened while another device writes to it can miss that write
status: todo
type: bug
created_at: 2026-12-24T00:48:07Z
updated_at: 2026-12-24T00:48:07Z
---

## Symptom

Open a page while another device, or the API, writes to it. If the write commits after the server has answered the page's read and before the page shows that answer, the new blocks do not appear. They stay missing until something else reads the page again. A slow link or a busy machine makes the window wider.

## Cause

Only a mounted outline listens for other devices' batches. The page has no outline while its first read is out, so the batch is pulled into the replica but no session hears it. The answer that lacks it is then adopted, and nothing asks for another read.

## Reproduce

In a Playwright spec with the socket up: hold the response to the page's GET after the server has answered it, post a create to `/api/ops` for that page, then let the response through. The block never shows. With the response let through first, it does.

## Notes

- `transitionOutline` already refuses a read when a batch is heard while it is out (`docs/architecture/contracts/frontend-editor.md` § Per-title outline sessions). The missing part is that a session with no outline hears nothing, so the likely fix is to give batches to sessions rather than to outlines.
- That would also cover a tick in a list while the page stays closed, which starts from the tree as it was left.
- `props/outline/pageRead.prop.ts` delivers such a batch only after the outline mounts. A fix lets it arrive at any point.

- [ ] Failing test through the real view
- [ ] A batch heard while the first read is out makes the session read again
- [ ] The page-read property delivers batches before the outline mounts
