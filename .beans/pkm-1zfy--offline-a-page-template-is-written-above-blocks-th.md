---
# pkm-1zfy
title: Offline, a page template is written above blocks this device has not heard of
status: todo
type: bug
priority: low
created_at: 2026-12-24T05:28:23Z
updated_at: 2026-12-24T05:28:23Z
---

## Symptom

A page with a template (`Book/`, `Paper/`) has blocks written on another device, and this device's replica has not pulled them. Opened offline, or when a server read fails and falls back to the replica, the page looks empty and the template is written. After the reconnect the page has the template above the real blocks. Reproduced against a fake server.

## Cause

While connected, an empty answer from a replica that is behind is not shown. Offline, nothing marks an answer as behind, so an empty page counts as empty.

## Checklist

- [ ] Decide the rule offline: seed only a page created on this device, or drop an untouched template when the page turns out to have blocks
- [ ] docs/architecture/contracts/frontend-editor.md
