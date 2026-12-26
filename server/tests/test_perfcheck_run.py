import http.server
import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import pytest

from perfcheck import run, run_core
from perfcheck.compare import TIMING_FACTOR, TIMING_FLOOR_MS, Comparison, Finding


def test_sides_for():
    assert run_core.sides_for(["server/src/pkm/server/routes_pages.py"]) == ["backend"]
    assert run_core.sides_for(["web/src/App.tsx"]) == ["frontend"]
    assert run_core.sides_for(["web/x.ts", "server/y.py"]) == ["backend", "frontend"]
    assert run_core.sides_for(["docs/architecture/frontend.md", "AGENTS.md"]) == []
    assert run_core.sides_for(["perf/baseline-backend.json"]) == []


def test_sides_for_skips_e2e_specs_and_docs_under_web():
    assert run_core.sides_for(["web/e2e/journal.spec.ts", "web/tooling/perf/README.md",
                               "web/README.md"]) == []
    assert run_core.sides_for(["web/e2e/journal.spec.ts", "web/src/App.tsx"]) == ["frontend"]
    assert run_core.sides_for(["server/README.md"]) == ["backend"]


def test_frontend_letters_pass_through_unexpanded():
    # check.ts expands each letter to its browser-context group
    assert run_core.frontend_letters(["K/drag-top", "K/drag-bottom", "S/search-rare"]) == "K,S"
    assert run_core.frontend_letters(["F/typing"]) == "F"
    assert run_core.frontend_letters(["R/rebase-paste", "F/typing"]) == "F,R"


def test_check_command_points_the_scenario_at_the_measured_worktree(tmp_path):
    repo, wt = tmp_path / "repo", tmp_path / "wt"
    cmd, env = run.FrontendRunner(repo).check_command(
        wt, ["R/rebase-edit"], "abc", tmp_path / "out.json")
    assert cmd[:2] == ["node", str(repo / "web" / "tooling" / "perf" / "check.ts")]
    assert cmd[cmd.index("--only") + 1] == "R"
    assert env["PERF_WEB_ROOT"] == str(wt / "web")
    assert env["PERF_COMMIT"] == "abc"


def test_next_steps_one_line_per_verdict_present():
    lines = run_core.next_steps("frontend", ["regression", "unstable", "regression", "improvement"])
    assert len(lines) == 2
    assert "diff" in lines[0] and "bean" in lines[1]
    assert "perf/check.sh frontend --rebaseline" in run_core.next_steps("frontend", ["stale-baseline"])[0]
    lost, reclassified = run_core.next_steps("backend", ["reclassified", "lost"])
    assert lost.startswith("lost:") and "perf/check.sh backend --bootstrap" in lost
    assert reclassified.startswith("reclassified:") and "--bootstrap" in reclassified
    assert run_core.next_steps("backend", ["improvement", "new"]) == []
    faster = run_core.next_steps("backend", ["faster"])[0]
    assert faster.startswith("faster:") and "perf/check.sh backend --bootstrap" in faster
    assert "{" not in faster and f"{TIMING_FACTOR:g}" in faster and f"{TIMING_FLOOR_MS:g} ms" in faster
    assert run_core.next_steps("backend", ["faster", "regression"])[0].startswith("regression:")


def test_stale_entries_keep_recent_and_named():
    day = 86_400.0
    now = 100 * day
    used = {"old": now - 8 * day, "recent": now - 2 * day, "current": now - 30 * day}
    assert run_core.stale_entries(used, now, keep={"current"}, max_age_s=7 * day) == ["old"]
    assert run_core.stale_entries({}, now, keep=set(), max_age_s=day) == []


def test_incomparable_advice_names_the_right_command():
    # fixture_hash and chromium come from the branch even in a merge-base run
    assert run_core.incomparable_advice("fixture_hash differs (baseline a, now b)") == "rebaseline"
    assert run_core.incomparable_advice("env differs (chromium: 120.0 -> 121.0)") == "rebaseline"
    # python/sqlite come from the merge-base worktree's own venv: --rebaseline
    # refuses again
    assert run_core.incomparable_advice("env differs (python: 3.11.2 -> 3.12.0)") == "bootstrap"
    assert run_core.incomparable_advice("env differs (sqlite: 3.40.0 -> 3.45.0)") == "bootstrap"
    assert run_core.incomparable_advice(
        "env differs (chromium: 120.0 -> 121.0; python: 3.11.2 -> 3.12.0)") == "bootstrap"


def test_exit_code():
    ok = Comparison((Finding("s", "n", "improvement", "2", "1"),), {})
    assert run_core.exit_code(ok, {}) == 0
    reg = Comparison((Finding("s", "n", "candidate", "1", "2"),), {})
    assert run_core.exit_code(reg, {("s", "n"): "regression"}) == 1
    assert run_core.exit_code(reg, {("s", "n"): "unstable"}) == 1
    lost = Comparison((Finding("s", "*", "lost", "present", "missing"),), {})
    assert run_core.exit_code(lost, {}) == 1
    faster = Comparison((Finding("s", "t", "faster", "10.0", "1.0"),), {})
    assert run_core.exit_code(faster, {}) == 0


def test_git_failure_before_sides_are_known_is_reported_not_a_raw_traceback(monkeypatch, capsys):
    monkeypatch.setattr("sys.argv", ["perf/check.sh"])
    monkeypatch.setattr(run, "repo_root",
                        lambda: (_ for _ in ()).throw(run.PerfRunError("boom")))
    assert run.main() == 2
    assert "boom" in capsys.readouterr().err


def test_bootstrap_and_rebaseline_are_mutually_exclusive(monkeypatch, capsys):
    monkeypatch.setattr("sys.argv", ["perf/check.sh", "backend", "--bootstrap", "--rebaseline"])
    monkeypatch.setattr(run, "repo_root", lambda: pytest.fail("parsed conflicting flags"))
    with pytest.raises(SystemExit) as e:
        run.main()
    assert e.value.code == 2
    assert "not allowed with" in capsys.readouterr().err


def test_merge_base_command_uses_branch_harness(tmp_path):
    repo, wt = tmp_path / "repo", tmp_path / "wt"
    cmd, env = run.BackendRunner(repo).command(wt, ["page/big"], "abc", tmp_path / "out.json")
    assert cmd[:4] == ["uv", "run", "--project", str(wt / "server")]
    # a merge base older than this tooling has no time-machine in its venv
    assert cmd[4:6] == ["--with", "time-machine"]
    assert env["PYTHONPATH"] == str(repo / "server" / "tooling")
    fcmd, fenv = run.FrontendRunner(repo).server_command(wt, Path("/fx.sqlite3"), "tok")
    assert fcmd[4:6] == ["--with", "time-machine"]
    assert str(repo / "server" / "tests" / "e2e_serve.py") in fcmd
    assert fenv["E2E_WEB_DIST"] == str(wt / "web" / "dist")
    assert fenv["E2E_INSTANCE"] == "tok"
    # never web/e2e/.server.log, which a concurrent `pnpm e2e` owns
    assert fenv["E2E_SERVER_LOG"] == str(repo / "perf" / "out" / "fixture-server-errors.log")


def test_port_busy_fails_without_result(tmp_path):
    s = socket.socket()
    # Without it, a bind also fails on a port a closed connection left in
    # TIME_WAIT, which nothing holds.
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        s.bind(("127.0.0.1", run.FRONTEND_PORT))
        s.listen(1)
    except OSError:
        pass  # something else already holds the port: just as busy
    try:
        out = tmp_path / "r.json"
        with pytest.raises(run.PerfRunError, match=str(run.FRONTEND_PORT)):
            run.FrontendRunner(tmp_path).ensure_port_free()
        assert not out.exists()
    finally:
        s.close()


def test_frontend_result_unlink_and_read_happen_inside_the_lock(tmp_path, monkeypatch):
    # two runs in one worktree share result-frontend.json; unlinking it
    # before the lock (or reading it after releasing the lock) would let one
    # run delete or read the other's file in the gap
    events: list[str] = []

    @contextmanager
    def fake_lock(name, holder):
        events.append("lock-enter")
        yield
        events.append("lock-exit")
    monkeypatch.setattr(run, "cache_lock", fake_lock)

    other_worktree = tmp_path / "other-worktree"  # != fr.repo: skips the pnpm-build branch
    fr = run.FrontendRunner(tmp_path)
    out = fr.out_dir / "result-frontend.json"
    monkeypatch.setattr(fr, "fixture_path", lambda wt: tmp_path / "fixture.sqlite3")
    monkeypatch.setattr(fr, "ensure_port_free", lambda: None)
    monkeypatch.setattr(fr, "_wait_healthy", lambda server, instance: None)
    monkeypatch.setattr(run, "_stop", lambda server: None)
    monkeypatch.setattr(run.subprocess, "Popen", lambda *a, **k: object())

    real_unlink, real_read_text = Path.unlink, Path.read_text

    def spy_unlink(self, *a, **k):
        if self == out:
            events.append("unlink")
        return real_unlink(self, *a, **k)

    def spy_read_text(self, *a, **k):
        if self == out:
            events.append("read")
        return real_read_text(self, *a, **k)
    monkeypatch.setattr(Path, "unlink", spy_unlink)
    monkeypatch.setattr(Path, "read_text", spy_read_text)

    def fake_node_run(cmd, **kwargs):
        events.append("node-wrote")
        out.write_text(json.dumps({"scenarios": {}}))
        return subprocess.CompletedProcess(cmd, 0)
    monkeypatch.setattr(run.subprocess, "run", fake_node_run)

    fr.run(other_worktree, None, "c1")

    assert events == ["lock-enter", "unlink", "node-wrote", "read", "lock-exit"]


def _doc(scenarios):
    return {"commit": "c", "fixture_hash": "h", "env": {"py": "3"},
            "scenarios": {s: {k: {"class": "exact", "value": v} for k, v in ms.items()}
                          for s, ms in scenarios.items()}}


class _FakeRunner:
    """Hands out canned result docs: head runs from one list, merge-base runs
    (told apart by their worktree) from another, recording each call's
    `only`."""
    def __init__(self, head_docs, mb_docs, mb_wt):
        self.head_docs, self.mb_docs, self.mb_wt = list(head_docs), list(mb_docs), mb_wt
        self.head_only, self.mb_only = [], []

    def run(self, worktree, only, commit):
        if worktree == self.mb_wt:
            assert commit == "base"
            self.mb_only.append(only)
            return self.mb_docs.pop(0)
        self.head_only.append(only)
        return self.head_docs.pop(0)


def _load(monkeypatch, loads, cpus=10):
    """Patch the load sampler to hand out `loads` in order, then repeat the
    last, and the process listing a refusal prints to one idle process."""
    queue = list(loads)
    monkeypatch.setattr(run, "_load1", lambda: queue.pop(0) if len(queue) > 1 else queue[0])
    monkeypatch.setattr(run, "_cpus", lambda: cpus)
    monkeypatch.setattr(run, "_ps", lambda: "    1     0   0.0 /sbin/launchd\n")


@pytest.fixture
def check(tmp_path, monkeypatch):
    """Run do_check against a committed-looking baseline with canned results;
    returns (rc, runner, baseline path)."""
    (tmp_path / "perf").mkdir()
    path = tmp_path / "perf" / "baseline-backend.json"
    path.write_text(json.dumps(_doc({"a/1": {"n": 10, "k": 10}, "b/2": {"n": 5}})))
    mb_wt = tmp_path / "mb"
    monkeypatch.setattr(run, "head_commit", lambda repo: "head")
    monkeypatch.setattr(run, "merge_base_worktree", lambda repo, side: (mb_wt, "base"))
    _load(monkeypatch, [0.5])

    def go(head_docs, mb_docs=(), **kwargs):
        runner = _FakeRunner(head_docs, mb_docs, mb_wt)
        monkeypatch.setattr(run, "_runner", lambda repo, side: runner)
        return run.do_check(tmp_path, "backend", **kwargs), runner, path
    return go


def test_check_unstable_skips_merge_base(check, capsys):
    rc, runner, _ = check([_doc({"a/1": {"n": 11, "k": 10}, "b/2": {"n": 5}}),
                           _doc({"a/1": {"n": 10, "k": 10}})])
    assert rc == 1
    assert runner.head_only == [None, ["a/1"]]
    assert runner.mb_only == []
    assert "| a/1 | n | 10 | 11 | unstable |" in capsys.readouterr().out


def test_check_regression_runs_merge_base_for_survivors_only(check, capsys):
    rc, runner, _ = check([_doc({"a/1": {"n": 11, "k": 10}, "b/2": {"n": 6}}),
                           _doc({"a/1": {"n": 11, "k": 10}, "b/2": {"n": 5}})],
                          [_doc({"a/1": {"n": 10, "k": 10}})])
    assert rc == 1
    assert runner.head_only == [None, ["a/1", "b/2"]]
    assert runner.mb_only == [["a/1"]]
    out = capsys.readouterr().out
    assert "| a/1 | n | 10 | 11 | regression |" in out
    assert "| b/2 | n | 5 | 6 | unstable |" in out
    assert "- regression: read your diff" in out
    assert "- unstable: " in out and "bean" in out


def test_base_servable_drops_scenarios_the_base_never_recorded():
    base = _doc({"a/1": {"n": 1}})
    assert run_core.base_servable(["a/1", "q/new"], base) == ["a/1"]
    assert run_core.base_servable(["q/new"], base) == []
    # no readable base baseline: nothing is known, so nothing is dropped
    assert run_core.base_servable(["a/1", "q/new"], None) == ["a/1", "q/new"]


def test_base_servable_drops_a_whole_context_group():
    # check.ts runs every scenario of a group's letters, so a group with a
    # scenario the base never recorded cannot be run at the base at all
    universe = ["H/cold", "W/warm", "S/new", "S/old", "J/type", "R/x"]
    base = _doc({"H/cold": {"n": 1}, "W/warm": {"n": 1}, "S/old": {"n": 1},
                 "J/type": {"n": 1}, "R/x": {"n": 1}})
    kept = run_core.base_servable(["H/cold", "S/old", "J/type", "R/x"], base,
                                  universe, ["HW", "ABFI", "JKS", "R"])
    assert kept == ["H/cold", "R/x"]


def test_parse_context_groups_reads_the_typescript_constant():
    src = 'export const LETTERS = "H,W";\nexport const CONTEXT_GROUPS = ["HW", "R"];\n'
    assert run_core.parse_context_groups(src) == ["HW", "R"]
    real = Path(__file__).resolve().parents[2] / "web" / "tooling" / "perf" / "contextGroups.ts"
    groups = run_core.parse_context_groups(real.read_text())
    found = re.search(r'LETTERS = "([^"]+)"', real.read_text())
    assert found
    letters = found.group(1).split(",")
    assert sorted("".join(groups)) == sorted(letters)


def _branch_new_check(check, tmp_path, head_docs, mb_docs=()):
    """`check`, with q/new recorded in the branch baseline only."""
    (tmp_path / "mb" / "perf").mkdir(parents=True)
    (tmp_path / "mb" / "perf" / "baseline-backend.json").write_text(
        json.dumps(_doc({"a/1": {"n": 10, "k": 10}, "b/2": {"n": 5}})))
    path = tmp_path / "perf" / "baseline-backend.json"
    base = json.loads(path.read_text())
    base["scenarios"]["q/new"] = {"n": {"class": "exact", "value": 3}}
    path.write_text(json.dumps(base))
    return check(head_docs, mb_docs)


def test_check_skips_merge_base_for_a_branch_new_scenario(check, tmp_path, capsys):
    rc, runner, _ = _branch_new_check(
        check, tmp_path,
        [_doc({"a/1": {"n": 10, "k": 10}, "b/2": {"n": 5}, "q/new": {"n": 4}}),
         _doc({"q/new": {"n": 4}})])
    assert rc == 1
    assert runner.mb_only == []
    assert "| q/new | n | 3 | 4 | regression |" in capsys.readouterr().out


def test_check_measures_only_the_served_survivors_at_the_merge_base(check, tmp_path, capsys):
    rc, runner, _ = _branch_new_check(
        check, tmp_path,
        [_doc({"a/1": {"n": 11, "k": 10}, "b/2": {"n": 5}, "q/new": {"n": 4}}),
         _doc({"a/1": {"n": 11, "k": 10}, "q/new": {"n": 4}})],
        [_doc({"a/1": {"n": 10, "k": 10}})])
    assert rc == 1
    assert runner.mb_only == [["a/1"]]
    out = capsys.readouterr().out
    assert "| q/new | n | 3 | 4 | regression |" in out
    assert "| a/1 | n | 10 | 11 | regression |" in out


def test_a_malformed_base_baseline_reads_as_unknown(tmp_path):
    (tmp_path / "perf").mkdir()
    (tmp_path / "perf" / "baseline-backend.json").write_text("{not json")
    assert run._base_baseline(tmp_path, "backend") is None
    (tmp_path / "perf" / "baseline-backend.json").write_text("{}")
    assert run._base_baseline(tmp_path, "backend") is None


def _rebaseline_setup(tmp_path, monkeypatch, committed, head_docs, mb_docs, side="backend"):
    (tmp_path / "perf").mkdir(exist_ok=True)
    (tmp_path / "mb" / "perf").mkdir(parents=True)
    (tmp_path / "perf" / f"baseline-{side}.json").write_text(json.dumps(committed))
    (tmp_path / "mb" / "perf" / f"baseline-{side}.json").write_text(
        json.dumps(_doc({"a/1": {"n": 1}}) if side == "backend" else mb_baseline_frontend()))
    monkeypatch.setattr(run, "head_commit", lambda repo: "head")
    monkeypatch.setattr(run, "merge_base_worktree", lambda repo, side: (tmp_path / "mb", "base"))
    runner = _FakeRunner(head_docs, mb_docs, tmp_path / "mb")
    monkeypatch.setattr(run, "_runner", lambda repo, side: runner)
    _load(monkeypatch, [0.5])
    return runner


def mb_baseline_frontend():
    return _doc({"J/a": {"n": 1}, "S/old": {"n": 1}, "H/x": {"n": 1}})


def _written(tmp_path, side="backend"):
    return json.loads((tmp_path / "perf" / f"baseline-{side}.json").read_text())["scenarios"]


def test_rebaseline_keeps_the_committed_entry_of_a_scenario_the_base_cannot_run(tmp_path, monkeypatch):
    # the branch measures q/new worse (4) than its committed 3; recording that
    # would turn a branch regression into the baseline
    runner = _rebaseline_setup(
        tmp_path, monkeypatch, _doc({"a/1": {"n": 1}, "q/new": {"n": 3}}),
        [_doc({"a/1": {"n": 1}, "q/new": {"n": 4}})], [_doc({"a/1": {"n": 2}})] * 2)
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=True) == 0
    assert runner.head_only == [None]
    assert runner.mb_only == [["a/1"]] * 2
    written = _written(tmp_path)
    assert written["a/1"]["n"]["value"] == 2
    assert written["q/new"]["n"]["value"] == 3


def _band_doc(scenarios):
    doc = _doc({})
    doc["scenarios"] = {s: {k: {"class": "band", "value": v} for k, v in ms.items()}
                        for s, ms in scenarios.items()}
    return doc


def test_rebaseline_samples_a_scenario_without_a_committed_entry_on_every_run(tmp_path, monkeypatch, capsys):
    # one sample copied into every run would record a point band
    runner = _rebaseline_setup(
        tmp_path, monkeypatch, _doc({"a/1": {"n": 1}}),
        [_doc({"a/1": {"n": 1}, "q/new": {"n": 4}}), _doc({"q/new": {"n": 4}})],
        [_doc({"a/1": {"n": 2}}), _doc({"a/1": {"n": 2}})])
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=True) == 0
    assert runner.head_only == [None, ["q/new"]]
    assert _written(tmp_path)["q/new"]["n"]["value"] == 4
    assert "recorded from the branch" in capsys.readouterr().out


def test_rebaseline_band_of_a_branch_scenario_spans_the_samples(tmp_path, monkeypatch):
    _rebaseline_setup(
        tmp_path, monkeypatch, _doc({"a/1": {"n": 1}}),
        [_band_doc({"a/1": {"n": 1}, "q/new": {"m": 4}}), _band_doc({"q/new": {"m": 7}})],
        [_doc({"a/1": {"n": 2}}), _doc({"a/1": {"n": 2}})])
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=True) == 0
    m = _written(tmp_path)["q/new"]["m"]
    assert (m["min"], m["max"]) == (4, 7)


def test_rebaseline_reports_a_branch_scenario_whose_count_varies_as_unstable(tmp_path, monkeypatch):
    _rebaseline_setup(
        tmp_path, monkeypatch, _doc({"a/1": {"n": 1}}),
        [_doc({"a/1": {"n": 1}, "q/new": {"n": 4}}), _doc({"q/new": {"n": 5}})],
        [_doc({"a/1": {"n": 2}}), _doc({"a/1": {"n": 2}})])
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=True) == 1
    assert "q/new" not in _written(tmp_path)


def test_rebaseline_does_not_carry_entries_of_an_incomparable_baseline(tmp_path, monkeypatch):
    committed = _doc({"a/1": {"n": 1}, "q/new": {"n": 3}})
    committed["fixture_hash"] = "old"
    _rebaseline_setup(tmp_path, monkeypatch, committed,
                      [_doc({"a/1": {"n": 1}, "q/new": {"n": 4}}), _doc({"a/1": {"n": 1}, "q/new": {"n": 4}})],
                      [_doc({"a/1": {"n": 2}}), _doc({"a/1": {"n": 2}})])
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=True) == 0
    assert _written(tmp_path)["q/new"]["n"]["value"] == 4


def test_rebaseline_with_every_scenario_branch_new_never_runs_the_merge_base(tmp_path, monkeypatch, capsys):
    runner = _rebaseline_setup(tmp_path, monkeypatch, _doc({"q/new": {"n": 3}}),
                               [_doc({"q/new": {"n": 4}})], [])
    (tmp_path / "mb" / "perf" / "baseline-backend.json").write_text(json.dumps(_doc({"z/9": {"n": 1}})))
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=True) == 0
    assert runner.mb_only == []
    assert "at base" not in capsys.readouterr().out


def test_rebaseline_plan_carries_or_measures_what_the_base_cannot_run():
    base = _doc({"a/1": {"n": 1}})
    plan = run_core.rebaseline_plan(["a/1", "q/kept", "q/fresh"], {"a/1": {}, "q/kept": {}}, base)
    assert (plan.at_base, plan.carried, plan.from_branch) == (("a/1",), ("q/kept",), ("q/fresh",))
    plan = run_core.rebaseline_plan(["a/1", "q/kept"], None, base)
    assert (plan.carried, plan.from_branch) == ((), ("q/kept",))


def _assemble(base_docs, plan, committed, branch_samples, runs=2):
    head = {"commit": "head", "env": "e", "scenarios": {"a/1": {"n": 9}}}
    return run_core.assemble_rebaseline_docs(runs, base_docs, head, branch_samples, plan, committed)


def test_assemble_rebaseline_docs_with_nothing_servable_at_base_is_head_metadata_and_branch_scenarios():
    plan = run_core.RebaselinePlan((), (), ("q/new",))
    samples = [{"scenarios": {"q/new": {"n": 1}}}, {"scenarios": {"q/new": {"n": 2}}}]
    docs, carried = _assemble([], plan, None, samples)
    assert docs == [{"commit": "head", "env": "e", "scenarios": {"q/new": {"n": 1}}},
                    {"commit": "head", "env": "e", "scenarios": {"q/new": {"n": 2}}}]
    assert carried == {}


def test_assemble_rebaseline_docs_without_branch_only_scenarios_keeps_the_base_runs():
    plan = run_core.RebaselinePlan(("a/1",), (), ())
    base = [_doc({"a/1": {"n": 1}}), _doc({"a/1": {"n": 2}})]
    docs, carried = _assemble(base, plan, None, [{"scenarios": {}}])
    assert docs == base
    assert carried == {}


def test_assemble_rebaseline_docs_reuses_the_last_branch_sample_when_runs_outnumber_them():
    plan = run_core.RebaselinePlan(("a/1",), (), ("q/new",))
    base = [_doc({"a/1": {"n": 1}}), _doc({"a/1": {"n": 2}}), _doc({"a/1": {"n": 3}})]
    samples = [{"scenarios": {"q/new": {"n": 7}}}, {"scenarios": {"q/new": {"n": 8}}}]
    docs, _ = _assemble(base, plan, None, samples, runs=3)
    assert [d["scenarios"]["q/new"] for d in docs] == [{"n": 7}, {"n": 8}, {"n": 8}]
    assert [d["scenarios"]["a/1"]["n"]["value"] for d in docs] == [1, 2, 3]


def test_assemble_rebaseline_docs_carries_only_committed_entries_of_the_plan():
    plan = run_core.RebaselinePlan((), ("q/kept",), ())
    _docs, carried = _assemble([], plan, {"q/kept": {"n": 4}, "q/other": {"n": 5}},
                              [{"scenarios": {}}])
    assert carried == {"q/kept": {"n": 4}}
    assert _assemble([], plan, None, [{"scenarios": {}}])[1] == {}


def test_assemble_rebaseline_docs_does_not_mutate_its_inputs():
    plan = run_core.RebaselinePlan(("a/1",), (), ("q/new",))
    base = [_doc({"a/1": {"n": 1}}), _doc({"a/1": {"n": 2}})]
    samples = [{"scenarios": {"q/new": {"n": 7}}}]
    head = {"commit": "head", "env": "e", "scenarios": {"a/1": {"n": 9}}}
    before = json.dumps([base, samples, head], sort_keys=True)
    run_core.assemble_rebaseline_docs(2, base, head, samples, plan, None)
    assert json.dumps([base, samples, head], sort_keys=True) == before
    unbased = run_core.RebaselinePlan((), (), ("q/new",))
    docs, _ = run_core.assemble_rebaseline_docs(2, [], head, samples, unbased, None)
    assert json.dumps([base, samples, head], sort_keys=True) == before
    assert docs[0]["scenarios"] is not docs[1]["scenarios"]


GROUPS_TS = 'export const LETTERS = "H,J,K,S";\nexport const CONTEXT_GROUPS = ["HW", "JKS"];\n'


def _frontend_repo(tmp_path, committed):
    (tmp_path / "web" / "tooling" / "perf").mkdir(parents=True)
    (tmp_path / "web" / "tooling" / "perf" / "contextGroups.ts").write_text(GROUPS_TS)
    (tmp_path / "perf").mkdir(exist_ok=True)
    (tmp_path / "perf" / "baseline-frontend.json").write_text(json.dumps(committed))


def test_frontend_check_skips_the_merge_base_for_a_group_with_a_scenario_it_lacks(tmp_path, monkeypatch, capsys):
    # S/new was just added to check.ts: it is in the head run, not yet in the
    # committed baseline, and the merge base would run it with its group
    _frontend_repo(tmp_path, _doc({"J/a": {"n": 1}, "S/old": {"n": 1}}))
    runner = _rebaseline_setup(
        tmp_path, monkeypatch, _doc({"J/a": {"n": 1}, "S/old": {"n": 1}}),
        [_doc({"J/a": {"n": 1}, "S/old": {"n": 2}, "S/new": {"n": 1}}),
         _doc({"S/old": {"n": 2}})], [], side="frontend")
    assert run.do_check(tmp_path, "frontend") == 1
    assert runner.mb_only == []
    assert "| S/old | n | 1 | 2 | regression |" in capsys.readouterr().out


def test_frontend_rebaseline_keeps_a_whole_group_off_the_merge_base(tmp_path, monkeypatch):
    committed = _doc({"J/a": {"n": 1}, "S/old": {"n": 1}, "H/x": {"n": 1}})
    _frontend_repo(tmp_path, committed)
    runner = _rebaseline_setup(
        tmp_path, monkeypatch, committed,
        [_doc({"J/a": {"n": 1}, "S/old": {"n": 1}, "S/new": {"n": 1}, "H/x": {"n": 1}}),
         _doc({"S/new": {"n": 1}})],
        [_doc({"H/x": {"n": 5}}), _doc({"H/x": {"n": 5}})], side="frontend")
    assert run.do_bootstrap(tmp_path, "frontend", 2, at_merge_base=True) == 0
    assert runner.mb_only == [["H/x"]] * 2
    written = _written(tmp_path, "frontend")
    assert written["J/a"]["n"]["value"] == 1 and written["S/new"]["n"]["value"] == 1
    assert written["H/x"]["n"]["value"] == 5


def test_a_context_groups_file_of_another_shape_fails_with_exit_2(tmp_path, monkeypatch, capsys):
    _frontend_repo(tmp_path, _doc({"J/a": {"n": 1}}))
    (tmp_path / "web" / "tooling" / "perf" / "contextGroups.ts").write_text("export const X = 1;\n")
    _rebaseline_setup(tmp_path, monkeypatch, _doc({"J/a": {"n": 1}}), [_doc({"J/a": {"n": 2}})] * 2,
                      [], side="frontend")
    monkeypatch.setattr("sys.argv", ["perf/check.sh", "frontend", "--rebaseline"])
    monkeypatch.setattr(run, "repo_root", lambda: tmp_path)
    assert run.main() == 2
    err = capsys.readouterr().err
    assert "perf: frontend failed" in err and "parse_context_groups" in err


def test_a_conflicted_branch_baseline_fails_a_check_with_exit_2(tmp_path, monkeypatch, capsys):
    (tmp_path / "perf").mkdir()
    (tmp_path / "perf" / "baseline-backend.json").write_text("<<<<<<< HEAD\n{}\n")
    monkeypatch.setattr("sys.argv", ["perf/check.sh", "backend"])
    monkeypatch.setattr(run, "repo_root", lambda: tmp_path)
    monkeypatch.setattr(run, "changed_paths", lambda repo: ["server/x.py"])
    assert run.main() == 2
    assert "git checkout main -- perf/baseline-backend.json" in capsys.readouterr().err


def test_a_baseline_without_its_header_keys_is_refused_not_a_keyerror(tmp_path):
    (tmp_path / "perf").mkdir()
    (tmp_path / "perf" / "baseline-backend.json").write_text('{"scenarios": {}}')
    with pytest.raises(run.PerfRunError):
        run._branch_baseline(tmp_path, "backend")


def test_a_conflicted_branch_baseline_fails_the_rebaseline_with_exit_2(tmp_path, monkeypatch, capsys):
    runner = _rebaseline_setup(tmp_path, monkeypatch, _doc({"a/1": {"n": 1}}), [_doc({"a/1": {"n": 1}})], [])
    (tmp_path / "perf" / "baseline-backend.json").write_text("<<<<<<< HEAD\n{}\n")
    monkeypatch.setattr("sys.argv", ["perf/check.sh", "backend", "--rebaseline"])
    monkeypatch.setattr(run, "repo_root", lambda: tmp_path)
    assert run.main() == 2
    err = capsys.readouterr().err
    assert "perf: backend failed" in err and "git checkout main -- perf/baseline-backend.json" in err
    assert runner.mb_only == []


def test_check_stale_baseline(check, capsys):
    rc, runner, _ = check([_doc({"a/1": {"n": 11, "k": 10}, "b/2": {"n": 5}}),
                           _doc({"a/1": {"n": 11, "k": 10}})],
                          [_doc({"a/1": {"n": 11, "k": 10}})])
    assert rc == 1
    assert runner.mb_only == [["a/1"]]
    assert "| a/1 | n | 10 | 11 | stale-baseline |" in capsys.readouterr().out


def test_check_without_baseline_refuses(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(run, "_runner", lambda repo, side: pytest.fail("ran without a baseline"))
    assert run.do_check(tmp_path, "backend") == 1
    assert "--bootstrap" in capsys.readouterr().out
    assert not (tmp_path / "perf" / "baseline-backend.json").exists()


def test_check_holds_improvements_while_failing(check, capsys):
    rc, _, path = check([_doc({"a/1": {"n": 11, "k": 8}, "b/2": {"n": 5}}),
                         _doc({"a/1": {"n": 11, "k": 8}})],
                        [_doc({"a/1": {"n": 10, "k": 10}})])
    assert rc == 1
    assert json.loads(path.read_text())["scenarios"]["a/1"]["k"]["value"] == 10
    out = capsys.readouterr().out
    assert "once the check passes" in out
    assert "baseline updated" not in out


def test_check_records_improvements_when_passing(check, capsys):
    rc, runner, path = check([_doc({"a/1": {"n": 10, "k": 8}, "b/2": {"n": 5}})])
    assert rc == 0
    assert runner.head_only == [None]
    assert runner.mb_only == []
    assert json.loads(path.read_text())["scenarios"]["a/1"]["k"]["value"] == 8
    out = capsys.readouterr().out
    assert "baseline updated" in out
    assert "next:" not in out


def test_check_passes_a_faster_timing_without_touching_the_baseline(check, tmp_path, capsys):
    path = tmp_path / "perf" / "baseline-backend.json"
    base = {"commit": "c", "fixture_hash": "h", "env": {"py": "3"},
            "scenarios": {"a/1": {"ms": {"class": "timing", "value": 10.0}}}}
    path.write_text(json.dumps(base))
    before = path.read_bytes()
    rc, runner, _ = check([{**base, "scenarios": {"a/1": {"ms": {"class": "timing", "value": 1.0}}}}])
    assert rc == 0
    assert runner.head_only == [None]
    assert path.read_bytes() == before
    out = capsys.readouterr().out
    assert "| a/1 | ms | 10.0 | 1.0 | faster |" in out
    assert "- faster: " in out and "--bootstrap" in out
    assert "baseline updated" not in out


@pytest.mark.parametrize("runs", ["0", "1"])
def test_runs_below_two_rejected(runs, monkeypatch, capsys):
    monkeypatch.setattr("sys.argv", ["perf/check.sh", "backend", "--bootstrap", "--runs", runs])
    monkeypatch.setattr(run, "repo_root", lambda: pytest.fail("parsed a bad --runs"))
    with pytest.raises(SystemExit) as e:
        run.main()
    assert e.value.code == 2
    assert "--runs" in capsys.readouterr().err


def _sleeper(ignore_term=False):
    code = "import signal, time\n"
    if ignore_term:
        code += "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
    code += "print('ready', flush=True)\ntime.sleep(60)\n"
    p = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE,
                         start_new_session=True, text=True)
    assert p.stdout is not None and p.stdout.readline() == "ready\n"
    return p


def test_wait_healthy_rejects_a_server_that_is_not_ours(monkeypatch):
    class Foreign(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, format, *args):
            pass
    httpd = http.server.HTTPServer(("127.0.0.1", 0), Foreign)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    monkeypatch.setattr(run, "FRONTEND_PORT", httpd.server_address[1])
    ours = _sleeper()
    try:
        with pytest.raises(run.PerfRunError, match="another server answers"):
            run.FrontendRunner(Path("/repo"))._wait_healthy(ours, "our-token")
    finally:
        httpd.shutdown()
        ours.kill()
        ours.wait()


def test_stop_kills_a_server_that_ignores_terminate(monkeypatch):
    monkeypatch.setattr(run, "STOP_TIMEOUT_S", 0.5)
    p = _sleeper(ignore_term=True)
    run._stop(p)
    assert p.returncode == -signal.SIGKILL


def test_prune_worktrees_removes_only_long_unused(tmp_path, monkeypatch):
    root = tmp_path / "worktrees"
    for name, age_days in [("old", 8), ("recent", 2), ("current", 30)]:
        (root / name).mkdir(parents=True)
        (root / name / run.USED_MARKER).touch()
        t = time.time() - age_days * 86_400
        os.utime(root / name / run.USED_MARKER, (t, t))
    calls = []
    monkeypatch.setattr(run, "git", lambda repo, *a: calls.append(a) or "")
    run.prune_worktrees(tmp_path, root, keep=root / "current")
    assert calls == [("worktree", "remove", "--force", str(root / "old")), ("worktree", "prune")]


def test_prune_worktrees_deletes_the_directory_git_will_not_remove(tmp_path, monkeypatch):
    root = tmp_path / "worktrees"
    (root / "old").mkdir(parents=True)
    (root / "old" / run.USED_MARKER).touch()
    t = time.time() - 8 * 86_400
    os.utime(root / "old" / run.USED_MARKER, (t, t))

    def git(repo, *args):
        if args[:2] == ("worktree", "remove"):
            raise run.GitError("git worktree remove failed")
        return ""
    monkeypatch.setattr(run, "git", git)
    run.prune_worktrees(tmp_path, root, keep=root / "current")
    assert not (root / "old").exists()


def test_busy_reason_boundary():
    assert run_core.busy_reason(5.0, 10) is None
    assert run_core.busy_reason(0.0, 10) is None
    msg = run_core.busy_reason(7.4, 10)
    assert msg == "1-min load 7.4 on 10 cores (limit 5.0)"


class _Clock:
    """Fake time: sleeping advances the clock, so waits are instant."""
    def __init__(self):
        self.now, self.slept = 0.0, []

    def sleep(self, s):
        self.slept.append(s)
        self.now += s

    def __call__(self):
        return self.now


def test_wait_until_quiet_returns_once_load_decays(monkeypatch, capsys):
    _load(monkeypatch, [9.0, 8.0, 1.0])
    clock = _Clock()
    assert run.wait_until_quiet("backend", Path("/repo"), sleep=clock.sleep, clock=clock) == 1.0
    assert clock.slept == [run.LOAD_POLL_S, run.LOAD_POLL_S]
    err = capsys.readouterr().err
    assert err.count("waiting for a quiet machine") == 1  # said once, not per poll
    assert "## perf: backend waiting for a quiet machine" in err


def test_wait_until_quiet_gives_up_after_the_wait(monkeypatch):
    _load(monkeypatch, [9.0])
    clock = _Clock()
    with pytest.raises(run.MachineBusy, match=r"machine busy: 1-min load 9\.0.*--allow-busy"):
        run.wait_until_quiet("backend", Path("/repo"), sleep=clock.sleep, clock=clock)
    assert clock.now >= run.LOAD_WAIT_S


def test_wait_until_quiet_does_not_sleep_on_a_quiet_machine(monkeypatch):
    _load(monkeypatch, [1.0])
    clock = _Clock()
    assert run.wait_until_quiet("backend", Path("/repo"), sleep=clock.sleep, clock=clock) == 1.0
    assert clock.slept == []


def test_ensure_still_quiet_samples_once_without_waiting(monkeypatch):
    _load(monkeypatch, [1.0])
    assert run.ensure_still_quiet("backend", Path("/repo")) == 1.0
    _load(monkeypatch, [9.0])
    with pytest.raises(run.MachineBusy, match="became busy during the run.*nothing was written"):
        run.ensure_still_quiet("backend", Path("/repo"))


# vitest workers retitle themselves, and macOS ps pads the new title
PS = """\
  101     1  99.7 node (vitest 1)    \n\
  102   900  98.0 node (vitest 2)
  103   950  97.0 /repo/server/.venv/bin/python3 -m pytest -q
  104     1  40.0 /Applications/Other.app/Contents/MacOS/Other --flag
  105   960   2.0 node (vitest)
  106   970   0.1 /bin/zsh
"""


def test_parse_ps_reads_pid_ppid_cpu_and_the_whole_command():
    procs = run_core.parse_ps(PS + "garbage line\n\n")
    assert procs[0] == run_core.Proc(101, 1, 99.7, "node (vitest 1)")
    assert procs[2].command == "/repo/server/.venv/bin/python3 -m pytest -q"
    assert len(procs) == 6


def test_top_processes_sorts_by_cpu_and_keeps_the_top():
    procs = run_core.parse_ps(PS)
    assert [p.pid for p in run_core.top_processes(procs, 3)] == [101, 102, 103]


def test_test_runners_are_vitest_and_pytest():
    assert [p.pid for p in run_core.parse_ps(PS) if run_core.is_test_runner(p.command)] \
        == [101, 102, 103, 105]


def test_busy_report_names_test_runners_started_from_this_checkout():
    procs = run_core.top_processes(run_core.parse_ps(PS), 5)
    cwds = {101: "/repo/.claude/worktrees/x/web", 102: "/repo-other/web", 103: "/repo/server",
            105: None}
    lines = run_core.busy_report(procs, cwds, "/repo")
    assert lines[0] == "top CPU processes:"
    assert lines[1].startswith("   99.7%  pid 101  node (vitest 1)")
    assert lines[1].endswith(
        "<- orphaned test runner in this checkout (/repo/.claude/worktrees/x/web)")
    assert "this checkout" not in lines[2]  # /repo-other is another checkout
    assert lines[3].startswith("   97.0%  pid 103  python3 -m pytest -q  <- ")
    assert lines[3].endswith("<- test runner in this checkout (/repo/server)")
    assert "this checkout" not in lines[4]
    assert "orphaned" in lines[-2] and "stop it by pid" in lines[-2]
    assert "another session" in lines[-1]
    assert not any("--allow-busy" in line for line in lines)


def test_busy_report_without_own_runners_has_no_advice():
    procs = run_core.top_processes(run_core.parse_ps(PS), 5)
    lines = run_core.busy_report(procs, {}, "/repo")
    assert len(lines) == 6
    assert not any("this checkout" in line for line in lines)


def test_busy_report_shortens_paths_and_marks_truncation():
    procs = [run_core.Proc(1, 0, 50.0, "/a/b/bin/node /w/web/node_modules/.bin/../eslint/bin/eslint.js src"),
             run_core.Proc(2, 0, 40.0, "/a/very/long/path/bin/node " + "x" * 500)]
    lines = run_core.busy_report(procs, {}, "/repo")
    assert lines[1] == "   50.0%  pid 1  node eslint.js src"
    assert lines[2].startswith("   40.0%  pid 2  node xxx")
    assert lines[2].endswith("x…")
    assert len(lines[2]) < 140


def test_busy_report_advises_only_on_the_kinds_of_runner_present():
    procs = run_core.top_processes(run_core.parse_ps(PS), 5)
    live = run_core.busy_report(procs, {103: "/repo/server"}, "/repo")
    assert "orphaned" not in "\n".join(live)
    assert "another session" in live[-1]
    orphan = run_core.busy_report(procs, {101: "/repo/web"}, "/repo")
    assert "another session" not in "\n".join(orphan)
    assert "stop it by pid" in orphan[-1]


def test_refusals_list_the_top_processes_and_flag_own_stale_runners(monkeypatch, tmp_path):
    _load(monkeypatch, [9.0])
    monkeypatch.setattr(run, "_ps", lambda: PS)
    monkeypatch.setattr(run, "_cwd", lambda pid: {101: str(tmp_path / "web")}.get(pid))
    monkeypatch.setattr(run, "main_checkout", lambda repo: tmp_path)
    clock = _Clock()
    with pytest.raises(run.MachineBusy) as waited:
        run.wait_until_quiet("backend", tmp_path, sleep=clock.sleep, clock=clock)
    with pytest.raises(run.MachineBusy) as during:
        run.ensure_still_quiet("backend", tmp_path)
    for refusal in (str(waited.value), str(during.value)):
        assert "top CPU processes:" in refusal
        assert f"pid 101  node (vitest 1)  <- orphaned test runner in this checkout ({tmp_path}/web)" \
            in refusal


def test_busy_report_failure_never_hides_the_refusal(monkeypatch):
    _load(monkeypatch, [9.0])

    def broken_ps():
        raise OSError("no ps")
    monkeypatch.setattr(run, "_ps", broken_ps)
    with pytest.raises(run.MachineBusy, match=r"became busy during the run.*\n.*no ps"):
        run.ensure_still_quiet("backend", Path("/repo"))


def test_cwd_reads_this_process(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert run._cwd(os.getpid()) == str(tmp_path.resolve())
    assert run._cwd(2 ** 22 + 12345) is None  # no such process


def test_machine_busy_is_a_run_failure_with_exit_2(monkeypatch, capsys):
    monkeypatch.setattr("sys.argv", ["perf/check.sh", "backend"])
    monkeypatch.setattr(run, "repo_root", lambda: Path("/repo"))
    monkeypatch.setattr(run, "do_check", lambda *a, **k: (_ for _ in ()).throw(
        run.MachineBusy("machine busy: x")))
    assert run.main() == 2
    assert "machine busy: x" in capsys.readouterr().err


def test_main_passes_allow_busy_through(monkeypatch):
    seen = []
    monkeypatch.setattr("sys.argv", ["perf/check.sh", "backend", "--allow-busy"])
    monkeypatch.setattr(run, "repo_root", lambda: Path("/repo"))
    monkeypatch.setattr(run, "do_check", lambda repo, side, allow_busy: seen.append(allow_busy) or 0)
    assert run.main() == 0
    assert seen == [True]


def test_check_on_a_busy_machine_refuses_before_measuring(check, monkeypatch, tmp_path):
    _load(monkeypatch, [9.0])
    monkeypatch.setattr(run, "LOAD_WAIT_S", 0)
    path = tmp_path / "perf" / "baseline-backend.json"
    before = path.read_bytes()
    runner = _FakeRunner([], [], tmp_path / "mb")
    monkeypatch.setattr(run, "_runner", lambda repo, side: runner)
    with pytest.raises(run.MachineBusy):
        run.do_check(tmp_path, "backend")
    assert runner.head_only == []
    assert path.read_bytes() == before


def test_check_that_turns_busy_while_measuring_writes_nothing(check, tmp_path, monkeypatch, capsys):
    # quiet at the start, busy by the end: an exact improvement would be
    # recorded, but timings taken under load can't be trusted
    _load(monkeypatch, [0.5, 9.0])
    with pytest.raises(run.MachineBusy, match="became busy"):
        check([_doc({"a/1": {"n": 10, "k": 8}, "b/2": {"n": 5}})])
    assert "baseline updated" not in capsys.readouterr().out
    path = tmp_path / "perf" / "baseline-backend.json"
    assert json.loads(path.read_text())["scenarios"]["a/1"]["k"]["value"] == 10


def test_allow_busy_measures_anyway_and_says_so(check, monkeypatch, capsys):
    _load(monkeypatch, [9.0])
    monkeypatch.setattr(run, "LOAD_WAIT_S", 0)
    rc, runner, _ = check([_doc({"a/1": {"n": 10, "k": 10}, "b/2": {"n": 5}})], allow_busy=True)
    assert rc == 0
    assert runner.head_only == [None]
    out = capsys.readouterr().out
    assert "load check skipped (--allow-busy)" in out
    assert "load: 9.0 → 9.0 (1-min) on 10 cores" in out


def test_check_report_carries_the_load(check, capsys):
    rc, _, _ = check([_doc({"a/1": {"n": 10, "k": 10}, "b/2": {"n": 5}})])
    assert rc == 0
    assert "load: 0.5 → 0.5 (1-min) on 10 cores" in capsys.readouterr().out


def test_bootstrap_on_a_busy_machine_writes_no_baseline(tmp_path, monkeypatch):
    (tmp_path / "perf").mkdir()
    monkeypatch.setattr(run, "head_commit", lambda repo: "head")
    runner = _FakeRunner([_doc({"a/1": {"n": 1}})] * 2, [], tmp_path / "mb")
    monkeypatch.setattr(run, "_runner", lambda repo, side: runner)
    # quiet at the start, busy once the runs are done
    _load(monkeypatch, [0.5, 9.0])
    with pytest.raises(run.MachineBusy, match="became busy"):
        run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=False)
    assert len(runner.head_only) == 2
    assert not (tmp_path / "perf" / "baseline-backend.json").exists()

    # busy from the start: refuses before any run
    _load(monkeypatch, [9.0])
    monkeypatch.setattr(run, "LOAD_WAIT_S", 0)
    runner.head_only.clear()
    with pytest.raises(run.MachineBusy):
        run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=False)
    assert runner.head_only == []
    assert not (tmp_path / "perf" / "baseline-backend.json").exists()


def test_bootstrap_on_a_quiet_machine_writes_the_baseline(tmp_path, monkeypatch):
    (tmp_path / "perf").mkdir()
    monkeypatch.setattr(run, "head_commit", lambda repo: "head")
    runner = _FakeRunner([_doc({"a/1": {"n": 1}})] * 2, [], tmp_path / "mb")
    monkeypatch.setattr(run, "_runner", lambda repo, side: runner)
    _load(monkeypatch, [0.5])
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=False) == 0
    assert (tmp_path / "perf" / "baseline-backend.json").exists()


def test_bootstrap_allow_busy_skips_the_gate(tmp_path, monkeypatch, capsys):
    (tmp_path / "perf").mkdir()
    monkeypatch.setattr(run, "head_commit", lambda repo: "head")
    runner = _FakeRunner([_doc({"a/1": {"n": 1}})] * 2, [], tmp_path / "mb")
    monkeypatch.setattr(run, "_runner", lambda repo, side: runner)
    _load(monkeypatch, [9.0])
    assert run.do_bootstrap(tmp_path, "backend", 2, at_merge_base=False, allow_busy=True) == 0
    assert "load check skipped (--allow-busy)" in capsys.readouterr().out


def test_missing_pkm_import_names_a_missing_module():
    out = ("Traceback (most recent call last):\n  File ...\n"
           "ModuleNotFoundError: No module named 'pkm.test_data.ids'\n")
    assert run_core.missing_pkm_import(out) == "pkm.test_data.ids"


def test_missing_pkm_import_names_a_missing_name():
    out = ("ImportError: cannot import name 'mint_id' from 'pkm.test_data' "
           "(/wt/server/src/pkm/test_data/__init__.py)\n")
    assert run_core.missing_pkm_import(out) == "mint_id from pkm.test_data"


def test_missing_pkm_import_ignores_other_packages():
    assert run_core.missing_pkm_import("ModuleNotFoundError: No module named 'numpy'") is None
    assert run_core.missing_pkm_import("ModuleNotFoundError: No module named 'pkmx.foo'") is None
    assert run_core.missing_pkm_import("ImportError: cannot import name 'a' from 'pkmx'") is None
    assert run_core.missing_pkm_import("fixture server exited with 1") is None


def test_missing_import_advice_names_the_import_the_base_and_the_way_out():
    msg = run_core.missing_import_advice("pkm.test_data.ids", "abc1234", "frontend")
    assert "pkm.test_data.ids" in msg and "abc1234" in msg
    assert "main" in msg and "perf/check.sh frontend --bootstrap" in msg


def _failing_run(stderr):
    def fake(cmd, **kwargs):
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr=stderr)
    return fake


def test_backend_run_names_an_import_the_merge_base_lacks(tmp_path, monkeypatch):
    monkeypatch.setattr(run.subprocess, "run", _failing_run(
        "ModuleNotFoundError: No module named 'pkm.test_data.ids'\n"))
    with pytest.raises(run.PerfRunError, match=r"pkm\.test_data\.ids.*abc1234"):
        run.BackendRunner(tmp_path).run(tmp_path / "wt", None, "abc1234")


def test_backend_run_keeps_the_exit_status_for_other_failures(tmp_path, monkeypatch):
    monkeypatch.setattr(run.subprocess, "run", _failing_run("boom\n"))
    with pytest.raises(subprocess.CalledProcessError):
        run.BackendRunner(tmp_path).run(tmp_path / "wt", None, "abc1234")


def test_frontend_fixture_server_dying_at_import_names_the_import(tmp_path, monkeypatch):
    fr = run.FrontendRunner(tmp_path)
    fr.out_dir.mkdir(parents=True)

    @contextmanager
    def fake_lock(name, holder):
        yield
    monkeypatch.setattr(run, "cache_lock", fake_lock)
    monkeypatch.setattr(fr, "fixture_path", lambda wt: tmp_path / "fixture.sqlite3")
    monkeypatch.setattr(fr, "ensure_port_free", lambda: None)
    monkeypatch.setattr(run, "_stop", lambda server: None)

    def popen(cmd, **kwargs):  # the server's dying words land in its log
        kwargs["stdout"].write("ImportError: cannot import name 'x' from 'pkm.foo' (/p)\n")
        return object()
    monkeypatch.setattr(run.subprocess, "Popen", popen)

    def dies(server, instance):
        raise run.PerfRunError("fixture server exited with 1")
    monkeypatch.setattr(fr, "_wait_healthy", dies)
    with pytest.raises(run.PerfRunError, match=r"x from pkm\.foo.*abc1234"):
        fr.run(tmp_path / "other", None, "abc1234")
