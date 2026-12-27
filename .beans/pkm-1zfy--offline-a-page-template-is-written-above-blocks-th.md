---
# pkm-1zfy
title: Offline, a page template is written above blocks this device has not heard of
status: completed
type: bug
priority: low
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-27T05:38:36Z
---

## Symptom

A page with a template (`Book/`, `Paper/`) has blocks written on another device, and this device's replica has not pulled them. Opened offline, or when a server read fails and falls back to the replica, the page looks empty and the template is written. After the reconnect the page has the template above the real blocks. Reproduced against a fake server.

## Cause

While connected, an empty answer from a replica that is behind is not shown. Offline, nothing marks an answer as behind, so an empty page counts as empty.

## Checklist

- [x] Decide the rule offline: seed only a page created on this device, or drop an untouched template when the page turns out to have blocks
- [x] docs/architecture/contracts/frontend-editor.md

## Decided

Offline, a template is written only on a page created on this device. A template that is on a page is never taken away later.

## Summary of Changes

Symptom: opened offline, or when a server read failed, a `Book/` or `Paper/` page with blocks from another device looked empty and was given its template. After the reconnect the template sat above the real blocks.

Cause: an offline answer from the replica was taken for the whole page, and nothing marked one given because a server read had failed.

Fix: `outlineState.ts::mayTakeTemplate` refuses a template to a page that may lack blocks. The exception is a page this device made and has not heard of from the server, unless this tab knows that another device wrote on it. No new storage was needed: such a page has a negative id in the replica until the server's row for it arrives, and the id survives a reload (`missingPage.ts::madeHere`). A page made here that has been synced since counts as any other. When a template is refused, the start-writing click gives one empty block and the page is not seeded later.

Rule: docs/architecture/frontend-editor.md, "Page templates", and its contract, "Per-title outline sessions".
