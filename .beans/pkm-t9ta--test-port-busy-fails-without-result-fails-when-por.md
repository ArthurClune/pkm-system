---
# pkm-t9ta
title: test_port_busy_fails_without_result fails when port 8977 was just used
status: completed
type: bug
priority: normal
created_at: 2026-12-24T14:44:23Z
updated_at: 2026-12-26T20:14:30Z
---

server/tests/test_perfcheck_run.py::test_port_busy_fails_without_result fails with 'DID NOT RAISE PerfRunError' for about half a minute after anything used port 8977, such as a run of perf/check.sh.

Cause: the test binds the port to make it busy and takes a failed bind to mean that something else holds it. A socket left in TIME_WAIT also makes the bind fail, but nothing is listening, so the check finds the port free.

To repeat: open and close a connection on 127.0.0.1:8977, server side first, then run the test.

- [x] Bind with SO_REUSEADDR, as a server does, so that the test holds the port itself

## Summary of Changes

Symptom: `test_port_busy_fails_without_result` failed with 'DID NOT RAISE
PerfRunError' for about half a minute after anything used port 8977.

Cause: the test took a failed bind to mean the port was held. A connection the
server side closed first leaves the port in TIME_WAIT, which fails a plain
bind while nothing listens, so the check rightly found the port free.

Fix: the test binds with SO_REUSEADDR, so it takes the port itself in that
state. On macOS a bind with the option still fails while something listens on
127.0.0.1:8977; if the listener is on 0.0.0.0 the bind succeeds and the test
listens beside it. `ensure_port_free` sees the port as busy in both cases.
