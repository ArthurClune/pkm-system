---
# pkm-lg2l
title: A page is read without end on a slow link while a write to it waits
status: scrapped
type: bug
priority: low
created_at: 2026-12-27T07:35:49Z
updated_at: 2027-01-01T10:24:51Z
---

## Symptom

On a link where each pull takes longer than `REFRESH_WAIT_MS`, a page that is open while a write to it waits is read again and again, one request at a time, until the write is delivered.

## Cause

A replica answer whose pull is still out is marked late. When that pull ends, the session is told that the replica has caught up (`caught-up` in `outlineState.ts`) and reads the page again. That read starts a pull of its own, which is late too, so its end asks for the next one. The limit on retries (`RETRY_DELAYS_MS`, `scheduleRetry` in `outlineSessions.ts`) does not count these reads, since each is asked for by a pull that ended.

## Evidence

In a unit test with a mocked replica, whose every pull takes longer than the wait: 601 reads of one page in 10 minutes of fake time. The code from before the retry was added gives the same count for a waiting write.

## Not yet proven

- That it also happens while delivery is held after the server refused a batch and its repair failed. The replica now answers in that state, where it gave no answer before, so the loop could last until the next reconnect or Retry. This comes from reading the code only.
- Any of it in a browser with a real session and a slow link.
- What it costs. There is never more than one request out.

## Checklist

- [ ] Reproduce it in a browser with slowed pulls
- [ ] Reproduce it, or rule it out, with a refused batch held
- [ ] Bound the reads that a late pull's end asks for

## Reasons for Scrapping

Accepted. It ends when the waiting write is delivered, and there is never more than one request out. Never seen in a browser.

Decided with Arthur on 2027-01-01, in a pass over the open sync beans. Take it up again if it is seen in use.
