---
# pkm-dhrk
title: simpad.py down --shutdown-sim shuts down every booted iPad
status: todo
type: bug
priority: deferred
created_at: 2027-01-01T12:49:09Z
updated_at: 2027-01-02T09:50:52Z
---

`.claude/skills/ipad-simulator/scripts/simpad.py down --shutdown-sim` shuts down each iPad simulator that is booted (`cmd_down`), and so also one that another session is using: that session's run then fails, or gives a result that means nothing. It should shut down only the device that its own `up` booted.

`up` already keeps the server's pid for a port in a file (`_pid_file`); the udid of a device it booted could be kept beside it. A device that was up before `up` ran is not its to stop.

- [ ] `up` records the udid only when it boots the device itself
- [ ] `down --shutdown-sim` shuts down that udid alone, and says so when there is none
- [ ] The ipad-simulator skill says what the option does

Deferred by Arthur on 2027-01-02.
