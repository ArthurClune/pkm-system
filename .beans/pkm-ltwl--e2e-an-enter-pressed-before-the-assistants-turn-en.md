---
# pkm-ltwl
title: 'e2e: an Enter pressed before the assistant''s turn ends is lost'
status: completed
type: bug
created_at: 2026-12-27T00:54:40Z
updated_at: 2026-12-27T00:54:40Z
---

`assistant.spec.ts`, "assistant panel: toggle, echo turn, confirm allow/deny", failed now and then on a busy machine: `.assistant-confirm-action` "element(s) not found" after 5 seconds. The card was never asked for: "please write" was still in the input, and no request had been sent.

- [x] One helper that waits for the last turn to end, then asks
- [x] Every test that asks twice uses it

## Summary of Changes

Cause: the panel ignores Enter until the turn has ended, and the server sends a turn's last text before the event that ends it. The test pressed Enter as soon as it saw the reply, so an Enter that landed in between was lost.

Fix: `askAssistant` (`web/e2e/askAssistant.ts`) waits for the Send button to be enabled, then fills and presses Enter. The tests in `assistant.spec.ts` and `external-media.spec.ts` that ask more than once use it. No product code changed: the panel keeps the typed text.

With the fake engine ending each turn 300 ms after its text, 9 of 15 runs of those tests failed before and none after.
