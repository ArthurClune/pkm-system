---
# pkm-bren
title: Another device's line that arrives while a page is being drawn can stay missing, or get a template above it
status: todo
type: bug
priority: low
created_at: 2026-12-24T05:48:08Z
updated_at: 2026-12-24T05:48:08Z
---

## Symptom

Both need a batch from another device to land between a page's read being taken and its outline being drawn. Both reproduced against a fake server.

- The batch is not applied and the page is read again. If that read fails, the other device's edit stays missing until a resync or, from the code, the read after the next write here.
- A page with a template is read as empty and another device's first line arrives in that gap: the template is written above the line.

## Cause

The first: nothing retries a read asked for because the page may lack something (`outlineState.ts`, `remote-ops` with no outline mounted). The second: `EditablePage.tsx` seeds the template although the page is marked as maybe lacking a batch (`mayLack`).

## Checklist

- [ ] Do not seed a template while `mayLack` is set
- [ ] Try the read again when it fails, with a limit
- [ ] A test of the same gap for a sidebar panel
