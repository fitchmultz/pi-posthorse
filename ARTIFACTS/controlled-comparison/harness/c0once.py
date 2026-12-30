#!/usr/bin/env python3
"""Grade stops again with every test run once, for a library whose Commit0 command runs every test twice.

Usage: c0once.py check LIB                 (the finished library must pass the same tests in one pass)
       c0once.py grade MODEL_TAG RUN...    (ended runs only; adds `once` to each stop in meta.json)

Commit0's command for networkx is `pytest --pyargs networkx ... networkx/`. The package name and its directory
both name the whole suite, so pytest runs each test twice in one process, and the report keeps the second result.
A half-built library can leave state behind in the first pass and then fail most of the second pass, although
the same tests pass when each runs once (sol run, networkx-A-r0 and -r2: a failing configuration test left a
backend selected; 4701 and 4801 tests passed in the first pass, 1737 and 1765 count officially).
The official grade stays where it is. The one-pass grade goes beside it: `once` on the stop, files in
grade/stop-N.once/.
"""

import json
import sys
from pathlib import Path

import c0
import cc
from table import PATCH_ERRORS, run_lock, write_json_atomic

TWICE = {"networkx"}


def once(task: c0.Task) -> c0.Task:
    """The task with a test command that names the suite one time."""
    if task["lib"] not in TWICE:
        sys.exit(f"{task['lib']}: Commit0's command already runs each test once.")
    line = next(
        (part for part in task["eval_script"].splitlines() if "--json-report" in part),
        None,
    )
    if line is None or "--pyargs" not in line or "{test_ids}" not in line:
        sys.exit(f"{task['lib']}: Commit0's test command changed shape: {line}")
    return {**task, "test_dir": ""}


def passed_test_ids(report_path: Path, ids: list[str]) -> set[str]:
    outcomes: dict[str, str] = {}
    if report_path.exists():
        for test in json.loads(report_path.read_text()).get("tests", []):
            if test.get("call") is not None:
                outcomes[test["nodeid"]] = test["call"]["outcome"]
    return {
        test_id
        for test_id in ids
        if outcomes.get(test_id, "failed") in ("passed", "xfail")
    }


def cmd_check(lib: str) -> None:
    task = c0.load_task(lib)
    out = c0.RUNS / "_check" / lib / "once"
    patch = (c0.CACHE / lib / "reference.diff").read_text(errors=PATCH_ERRORS)
    result = c0.grade(once(task), patch, out)
    check_dir = c0.RUNS / "_check" / lib
    twice = json.loads((check_dir / "check.json").read_text())["reference"]["passed"]
    ids = c0.official_test_ids(lib)
    once_ids = passed_test_ids(out / "report.json", ids)
    twice_ids = passed_test_ids(check_dir / "reference" / "report.json", ids)
    print(
        f"{lib} reference: once={result['passed']} twice={twice} of {result['tests']} ({result['test_seconds']}s)",
        flush=True,
    )
    if result["passed"] != twice or once_ids != twice_ids:
        sys.exit(
            f"{lib}: the finished library does not pass the same set of tests in one pass."
        )


def cmd_grade(model_tag: str, run_names: list[str]) -> None:
    for run_name in run_names:
        run_dir = c0.RUNS / model_tag / run_name
        with run_lock(run_dir, busy_message=f"{run_name} is locked by another process"):
            meta = json.loads((run_dir / "meta.json").read_text())
            if "ended" not in meta:
                sys.exit(f"{run_name} has not ended.")
            task = c0.load_task(meta["lib"])
            for stop in meta["stops"]:
                patch, _ = c0.run_patch(run_dir, meta, task, stop["commit"])
                once_dir = run_dir / "grade" / f"stop-{stop['index']}.once"
                patch_file = once_dir / "patch.diff"
                if (
                    "once" in stop
                    and patch_file.exists()
                    and patch_file.read_text(errors=PATCH_ERRORS) == patch
                ):
                    continue
                if "once" in stop:
                    stop.pop("once")
                    write_json_atomic(run_dir / "meta.json", meta)
                result = c0.grade(once(task), patch, once_dir)
                stop["once"] = {
                    key: result[key]
                    for key in (
                        "passed",
                        "tests",
                        "share",
                        "xfail",
                        "patch_applied",
                        "suite_timed_out",
                        "test_seconds",
                    )
                }
                write_json_atomic(run_dir / "meta.json", meta)
            print(
                f"{run_name} once={[stop['once']['passed'] for stop in meta['stops']]} official={[stop['passed'] for stop in meta['stops']]}",
                flush=True,
            )


if __name__ == "__main__":
    cc.install_signal_handlers()
    if len(sys.argv) == 3 and sys.argv[1] == "check":
        cmd_check(sys.argv[2])
    elif len(sys.argv) >= 4 and sys.argv[1] == "grade":
        cmd_grade(sys.argv[2], sys.argv[3:])
    else:
        sys.exit(__doc__)
