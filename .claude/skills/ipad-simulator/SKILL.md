---
name: ipad-simulator
description: Use when a change needs verifying on real iPadOS Safari/WebKit rather than desktop Chromium — touch or drag-handle behaviour, the on-screen keyboard, a page that jumps when a field is tapped, textarea auto-grow, popover placement, PWA layout, "does this work on the iPad?" — or when someone reaches for the iOS Simulator, safaridriver, or `xcrun simctl`.
---

# iPad simulator verification

## Overview

Playwright covers Chromium only. The iOS Simulator on this Mac (iPad Air 11-inch M4, iOS 26.5 runtime, Xcode 27) runs the real WebKit, driven through selenium + `/usr/bin/safaridriver`. Xcode 27 has no Simulator.app: `simctl` boots and screenshots the device, and safaridriver opens it through DeviceHub.app on its own. There are two ways to drive it, and the check decides which:

| The check needs | Use |
|---|---|
| layout, a handler's effect, text, JS errors | `scripts/simpad.py`: `execute_script`, with the page mutated through the API, never the UI |
| a real tap, real typing, the keyboard, or what iOS does when a field takes the focus | `scripts/realtap.py` ([Real taps](#real-taps-and-the-keyboard)) |

The scripts hold the plumbing — do not re-derive it.

## Quick reference

```bash
S=.claude/skills/ipad-simulator/scripts/simpad.py
uv run --with selenium python $S up            # boot sim, build web/dist if stale, throwaway server on 8979
uv run --with selenium python $S shot /abs/path.png
uv run --with selenium python $S down --shutdown-sim
```

`up` prints `UDID=…`, `PORT=…`, `LOG=…`. The server is `server/tests/e2e_serve.py`: fresh temp DB, password `e2e-pw`, serves `web/dist`.

Import the same file from a check script (run it with `uv run --with selenium python check.py`):

| Need | Call |
|---|---|
| logged-in driver | `with simpad.session() as d:` |
| seed a page | `api = simpad.Api(); api.login(); simpad.seed_page(api, "Sim Test", texts)` |
| navigate + JS error capture | `simpad.goto(d, 8979, "/page/Sim%20Test")` … `simpad.js_errors(d)` |
| click something | `simpad.dispatch_click(d, ".selector")` |
| focus a block / type into it | `simpad.focus_block(d, 0)`; `simpad.set_textarea(d, text)` |
| geometry / text | `simpad.rect(d, sel)`, `simpad.text_of_all(d, sel)` |
| drag-and-drop handlers | `simpad.dnd_sweep(d, from_idx, to_idx, events, pace_ms)` |
| screenshot | `simpad.screenshot("/abs/path.png")` (simctl, shows the real screen) |

## What the simulator can and cannot prove

- **Can, with simpad**: real WebKit layout, CSS support (`CSS.supports`), React handlers for click/focus/input/drag (via synthetic events), popover geometry, JS errors during an action.
- **Can, with realtap**: taps and pointer clicks through UIKit, the on-screen keyboard and the floating keyboard bar, the scroll iOS makes to show a focused field, rotation.
- **Cannot, with simpad**: anything iOS does on a user's own press. A WebDriver tap gives the page `pointerdown` and nothing more, and `el.focus()` from a script opens no keyboard, so a pass there says nothing about either.
- **Not shown either way**: a real drag. W3C touch actions fire `dragstart` but UIKit swallows every later move, so `dragover`/`drop` never arrive. realtap has no drag step. Report that limit on the bean; a physical iPad closes it.
- **Not covered**: the installed app (PWA) and an iPhone. Say so when you report.

## Real taps and the keyboard

```bash
D=.claude/skills/ipad-simulator/scripts; OUT=<scratchpad>/realtap; mkdir -p $OUT
(cd web && pnpm build)                                         # if web/src is newer than web/dist
python3 $D/realtap.py dist $OUT/probe.js $OUT                  # a copy of web/dist with the probe
E2E_WEB_DIST=$OUT/dist uv run --with selenium python $D/simpad.py up --no-build
# seed pages with simpad.Api, as in the example below
python3 $D/realtap.py run $OUT/steps.json $OUT                 # prints what the probe says; shots in $OUT
uv run --with selenium python $D/simpad.py down --shutdown-sim
```

When another session's server has 8979, give `up` and `down` a free `--port`, `simpad.Api` the same port, and `run` that port as its last argument.

`probe.js` runs on every page of the app and reports with `say(words, values)`. Poll and report each change, so that the order of events shows. There is no step for a scroll, so the probe also scrolls the page to where the check starts:

```js
let last = "";
setTimeout(() => scrollTo(0, 1000), 2000);   // once the page's blocks are there
setInterval(() => {
  const now = JSON.stringify({ y: Math.round(scrollY), seen: Math.round(visualViewport.height),
                               focus: document.activeElement.className });
  if (now !== last) say("now", JSON.parse(last = now));
}, 100);
```

`steps.json` (the script's docstring lists every step):

```json
[["login"], ["open", "/page/Sim%20Test"], ["wait", "3"], ["tap", "line 40"], ["type", "hi"], ["wait", "2"], ["shot", "typed"]]
```

Tap only what is in sight where the page stands. The test scrolls to anything else before it taps, and that scroll looks like the app's.

A finger and a pointer are different presses to iOS. With a `click`, the field can take the focus before the page hears `mousedown`; with a `tap` it does not. An iPad with a trackpad sends clicks, so test a press with both, and repeat each one: what iOS does on a click varies from one to the next.

A `click` sometimes sends a stray `mousedown` at `clientX` -1, which takes the focus away. That is the test's pointer and not the app. Log the coordinates, and leave such a press out of the count.

Which keyboard is up depends on what came before. Read `visualViewport.height` to know which one you tested, and judge what is covered from a shot, since `offsetTop` can say the view has moved when the screen shows that it has not:

| After | Keyboard |
|---|---|
| `open`, then a tap in a field | none: the simulator takes it that a hardware keyboard is attached |
| `type` | the full on-screen keyboard |
| `type`, then a tap outside the field or `["type", "\u001b"]` (Escape), then a tap in a field | the floating bar that an iPad with a hardware keyboard shows |

To show that a fix works, run the same steps on a `dist` built without it and see them fail.

## Hard rules (each one has bitten)

| Rule | Why |
|---|---|
| `element.click()` / `send_keys` never | click starts text selection or crashes the session (`InvalidSessionIdException`); send_keys types nothing. Use `dispatch_click` / `set_textarea`, or realtap. |
| Seed via `Api.post_ops`, not the `pkm` CLI | the CLI is logged in to **prod**; the throwaway server has a different DB and password. |
| Op uids 6–32 chars | server `UID_RE`; `seed_page` enforces it. |
| `driver.get_log` does not exist | capture with `install_error_capture` **before** the action. |
| Screenshot paths absolute, under the scratchpad | relative paths resolve against the daemon's cwd; never into the repo. |
| Judge overlays from `simpad.screenshot` (simctl), never `page_screenshot` | the WebDriver image omits `position: fixed` elements portalled to `<body>` — the block menu was open in the DOM and missing from the picture. |
| Synthetic clicks land at (0,0) | `dispatch_click` sends no coordinates, so anything positioned from `clientX/Y` opens top-left. Assert on `rect(...) is not None`, not on placement. |
| Teardown = `simpad.py down` only | it kills only the listener `up` started on 8979, never a process that merely holds a connection (the simulator's Safari keeps some open). `pgrep -f pkm.server.run` also matches the launchd **prod** server on 8974. Never `launchctl bootout/kickstart`; never touch 8974/8975/8977/8978. |
| `bootstatus -b` before the first session | a cold boot takes minutes; safaridriver times out otherwise (`up` does this). |
| No `open -a Simulator`, and don't open DeviceHub by hand | there is no Simulator.app. safaridriver opens the device through DeviceHub's `devices://` URL on every session and relaunches DeviceHub if it was quit. To see the screen, use `simpad.screenshot`. |
| `The file "open" couldn't be opened`, or `timed out … Booting Simulator.app` → stop and ask Arthur | Xcode's first-launch packages are missing (this recurs after every Xcode upgrade). DeviceHub waits on an admin prompt to install them, so its `devices://` open times out. `up` and `session()` check `xcodebuild -checkFirstLaunchStatus` and refuse. The fix is Arthur running `sudo xcodebuild -runFirstLaunch`; retries and simulator restarts don't help. |

## Example

```python
# pattern: Imperative Shell — does tapping a bullet open the block menu on iPadOS, error-free?
import sys; sys.path.insert(0, ".claude/skills/ipad-simulator/scripts")
import simpad
OUT = "/private/tmp/claude-501/.../scratchpad"   # this session's scratchpad

api = simpad.Api(); api.login()
simpad.seed_page(api, "Sim Menu", ["first block", "second block"])
with simpad.session() as d:
    simpad.goto(d, 8979, "/page/Sim%20Menu")
    simpad.dispatch_click(d, ".bullet", 1)          # second block's bullet
    menu = simpad.rect(d, ".block-menu")             # None => menu did not open
    simpad.screenshot(f"{OUT}/menu.png")             # simctl: shows the menu; the WebDriver shot would not
    print({"menu": menu, "errors": simpad.js_errors(d)})
```

Selector names come from the component under test — read it first; `field-sizing: content` is supported on iOS 26.5, so the JS auto-grow fallback is *not* exercised there.
