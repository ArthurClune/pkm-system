---
# pkm-n4lk
title: A page opened while another device writes to it can miss that write
status: completed
type: bug
priority: normal
created_at: 2026-12-24T00:48:07Z
updated_at: 2026-12-24T05:10:03Z
---

## Symptom

Open a page while another device, or the API, writes to it. If the write commits after the server has answered the page's read and before the page shows that answer, the new blocks do not appear. They stay missing until something else reads the page again. A slow link or a busy machine makes the window wider.

## Cause

Only a mounted outline listened for other devices' batches. The page has no outline while its first read is out, so the batch was pulled into the replica but no session heard it. The answer that lacked it was then adopted, and nothing asked for another read.

## Rule

`docs/architecture/frontend-editor.md` § Reading a page while a write to it waits; the cases are in `contracts/frontend-editor.md` § Per-title outline sessions.

- [x] Failing test through the real view
- [x] A batch heard while the first read is out makes the session read again
- [x] The page-read property delivers batches before the outline mounts
- [x] A pull that hangs does not hold the page on "Loading…"
- [x] Mutants, browser spec, architecture docs

## Summary of Changes

- Views pass batches to their sessions from when they open them, and to the reads they have out. A read that may lack a batch is shown, and another is asked for at once.
- The pull before a replica read is waited for no longer than `REFRESH_WAIT_MS`. After that, or if it fails, the replica's answer is marked as behind (`GatewayResult.behindUntil`), and the page is read again when a pull succeeds or the writes settle. An empty page or a 404 from a replica that is behind keeps the page loading.
- `OutlineState.mayLack` holds both cases. A later answer never replaces an edit made since it was asked for.
- `props/outline/pageRead.prop.ts` has a slow link, a pull that ends late and batches at any point, with a mutant for each rule; `views/firstRead.test.tsx`; `e2e/first-read.spec.ts`.

- Only a batch that names the page or a block of it counts. Batches for other pages bring no read, and the outline repair, which delivery waits for, ends though batches for this page keep coming.
