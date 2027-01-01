---
# pkm-hu4x
title: The phone keyboard scroll spec fails now and then
status: todo
type: bug
priority: normal
created_at: 2026-12-29T19:45:54Z
updated_at: 2027-01-01T10:29:12Z
---

The spec `web/e2e/phone-keyboard.spec.ts` fails in some runs.

- "stays there on an edit from elsewhere, and is back on typing": the scroll position is 1393 where 100 is expected. 11 of 180 runs on a build of ce15e029, 13 of 180 on a later build, so it is older than the work that found it.
- "stays there on a resize": failed 7 of 30 in one run, and in neither run of 180. Not seen on the older build.

The cause has not been looked for. It may be a race in the product (the page scrolls back to the caret after the reader has moved away) and not only in the test, so look at the product first.

- [ ] Reproduce with `--repeat-each` on one worker and find what moves the page
- [ ] Fix it with a test that fails without the fix
