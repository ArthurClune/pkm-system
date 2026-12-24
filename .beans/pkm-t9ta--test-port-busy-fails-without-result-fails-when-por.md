---
# pkm-t9ta
title: test_port_busy_fails_without_result fails when port 8977 was just used
status: todo
type: bug
created_at: 2026-12-24T14:44:23Z
updated_at: 2026-12-24T14:44:23Z
---

server/tests/test_perfcheck_run.py::test_port_busy_fails_without_result fails with 'DID NOT RAISE PerfRunError' for about half a minute after anything used port 8977, such as a run of perf/check.sh.

Cause: the test binds the port to make it busy and takes a failed bind to mean that something else holds it. A socket left in TIME_WAIT also makes the bind fail, but nothing is listening, so the check finds the port free.

To repeat: open and close a connection on 127.0.0.1:8977, server side first, then run the test.

- [ ] Bind with SO_REUSEADDR, as a server does, so that the test holds the port itself
