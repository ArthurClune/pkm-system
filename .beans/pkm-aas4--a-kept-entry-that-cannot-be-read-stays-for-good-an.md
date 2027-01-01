---
# pkm-aas4
title: A kept entry that cannot be read stays for good and nobody is told
status: scrapped
type: bug
priority: low
created_at: 2026-12-30T01:19:40Z
updated_at: 2027-01-01T10:24:51Z
---

The copy of unstored text in localStorage is read by `parseEntry`. An entry it cannot read is skipped and left where it is. That is right for one written by another version, which that version may still read. A damaged one also stays: it is never removed, counts against the storage quota, and its text is never offered to the user.

- [ ] Log a count, without any note text, once at startup
- [ ] Decide whether to offer the raw text of a damaged entry of this version, and then to remove it

## Reasons for Scrapping

Accepted. It takes an entry damaged in the browser's storage, which has not been seen. Its text is never offered and it stays in the storage.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
