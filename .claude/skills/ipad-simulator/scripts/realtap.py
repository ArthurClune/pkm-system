# pattern: Imperative Shell
"""Real taps and a real keyboard in the iPad simulator's Safari.

WebDriver's taps never reach the page as a press, so this drives Safari from
a UI test (XCUITest, in realtap/). A UI test cannot run JavaScript: a probe
script added to a copy of the built SPA reports what the page measures.

    realtap.py dist PROBE.js OUT     copy web/dist to OUT/dist with the probe
    realtap.py run STEPS.json OUT [PORT]
                                     play the steps, print the probe's lines,
                                     write each shot to OUT/<name>.png. PORT is
                                     the one simpad's server was given

PROBE.js calls say("words", {any: "values"}), on any page of the app. Each
line starts with the page's path. Only the tab in front is heard, since Safari
keeps the tabs of earlier runs.

STEPS.json is a list of steps:
    ["login"]            log in on simpad's server (always the first step)
    ["open", "/page/X"]  a path of simpad's server, or a whole URL, so that
                         one run can compare two builds
    ["tap", "words"]     the first field, button, link or text saying them.
                         One that is out of sight is scrolled to first
    ["click", "words"]   the same with a trackpad's pointer
    ["type", "words"]    into what has the focus; "\\u001b" is Escape
    ["wait", "1.5"]      seconds
    ["rotate", "landscape"] or ["rotate", "portrait"]
    ["shot", "name"]

REALTAP_DEVICE names a simulator other than simpad's. REALTAP_COLLECTOR moves
the port that the probe reports to; set it for dist and for run.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import simpad

COLLECTOR_PORT = int(os.environ.get("REALTAP_COLLECTOR", "8980"))
PROJECT = Path(__file__).resolve().parent / "realtap" / "RealTap.xcodeproj"
SAY = """window.say = (words, values) => {
  if (document.visibilityState !== "visible") return;
  new Image().src = "http://localhost:PORT/?" + encodeURIComponent(
    [location.pathname, words, JSON.stringify(values ?? {})].join(" "));
};
""".replace("PORT", str(COLLECTOR_PORT))


def make_dist(probe: Path, out: Path) -> Path:
    dist = out / "dist"
    if dist.exists():
        shutil.rmtree(dist)
    shutil.copytree(simpad.REPO_ROOT / "web" / "dist", dist)
    # a service worker would go on serving an earlier probe
    (dist / "sw.js").unlink(missing_ok=True)
    (dist / "app-assets" / "probe.js").write_text(SAY + probe.read_text())
    index = dist / "index.html"
    index.write_text(index.read_text().replace(
        "</body>", '<script src="/app-assets/probe.js"></script></body>'))
    return dist


def expand(steps: list[list[str]], port: int) -> list[list[str]]:
    server = f"http://localhost:{port}"
    full: list[list[str]] = []
    for step in steps:
        if step[0] == "login":
            full += [["open", f"{server}/login"], ["tap", "password"],
                     ["type", simpad.DEFAULT_PASSWORD + "\n"], ["wait", "1"]]
        elif step[0] == "open":
            full.append(["open", step[1] if "://" in step[1]
                         else server + step[1]])
        else:
            full.append(step)
    return full


class Collector(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        print(urllib.parse.unquote(self.path[2:]), flush=True)
        self.send_response(204)
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:
        pass


def save_shots(result: Path, out: Path) -> None:
    raw = out / "attachments"
    shutil.rmtree(raw, ignore_errors=True)
    subprocess.run(["xcrun", "xcresulttool", "export", "attachments", "--path",
                    str(result), "--output-path", str(raw)],
                   check=True, capture_output=True)
    for test in json.loads((raw / "manifest.json").read_text()):
        for shot in test["attachments"]:
            exported = raw / shot["exportedFileName"]
            if exported.suffix == ".png":
                # the name is <shot>_<index>_<uuid>.png
                name = shot["suggestedHumanReadableName"].rsplit("_", 2)[0]
                print(shutil.copy(exported, out / f"{name}.png"))


def run(steps: list[list[str]], out: Path, port: int) -> int:
    simpad.check_xcode_first_launch()
    udid = simpad.find_booted_udid(
        os.environ.get("REALTAP_DEVICE", simpad.DEFAULT_DEVICE))
    result = out / "run.xcresult"
    shutil.rmtree(result, ignore_errors=True)
    collector = ThreadingHTTPServer(("127.0.0.1", COLLECTOR_PORT), Collector)
    threading.Thread(target=collector.serve_forever, daemon=True).start()
    done = subprocess.run(
        ["xcodebuild", "test", "-project", str(PROJECT), "-scheme", "RealTap",
         "-destination", f"id={udid}", "-derivedDataPath", str(out / "build"),
         "-resultBundlePath", str(result)],
        # xcodebuild hands the test what follows TEST_RUNNER_
        env={**os.environ, "TEST_RUNNER_STEPS": json.dumps(expand(steps, port))},
        capture_output=True, text=True, check=False)
    collector.shutdown()
    (out / "xcodebuild.log").write_text(done.stdout + done.stderr)
    if result.exists():
        save_shots(result, out)
    for line in done.stdout.splitlines():
        if "error:" in line or line.startswith("Test Case") and "ed (" in line:
            print(line)
    return done.returncode


def main(argv: list[str]) -> int:
    match argv:
        case ["dist", probe, out]:
            print(make_dist(Path(probe), Path(out).resolve()))
            return 0
        case ["run", steps, out, *port] if len(port) < 2:
            return run(json.loads(Path(steps).read_text()), Path(out).resolve(),
                       int(port[0]) if port else simpad.DEFAULT_PORT)
    print(__doc__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
