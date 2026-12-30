"""Grade Commit0 implementations, reference checks, and saved runs."""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import cc
from c0_tasks import (
    CACHE,
    RUNS,
    Task,
    build_workspace,
    git,
    load_task,
    official_test_ids,
    shadow,
    snapshot,
    teardown,
    test_specs,
)
from cc import ROOT, now, sh
from table import PATCH_ERRORS, Record, as_text

# Commit0's default limit for a whole suite is 1800 s. No reference suite here takes longer than 141 s, and a tree
# with a runaway loop would hold a run up for half an hour at every stop, so the limits are lower.
EVAL_TIMEOUT_SECONDS = 900  # when a run stops and at its end
SNAPSHOT_TIMEOUT_SECONDS = 600  # for the 5-minute snapshots
# One hanging test would otherwise turn a whole score into zero, so grading adds a per-test limit with
# pytest-timeout (installed from ROOT/wheels into the throwaway grading container; the agent's environment is untouched).
TEST_TIMEOUT_SECONDS = 120
WHEELS = ROOT / "wheels"


def grade(
    task: Task, patch: str, out_dir: Path, timeout: int = EVAL_TIMEOUT_SECONDS
) -> dict[str, float | bool | None]:
    """Run Commit0's test script on a fresh container of the library's image, with the patch applied to the skeleton.

    A suite that does not finish in time counts as no tests passing, as in Commit0.
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    for artifact in (
        "report.json",
        "eval_stdout.txt",
        "test_output.txt",
        "pytest_exit_code.txt",
    ):
        (out_dir / artifact).unlink(missing_ok=True)
    (out_dir / "patch.diff").write_text(patch, errors=PATCH_ERRORS)
    script = task["eval_script"].format(test_ids=task["test_dir"], coverage="")
    marker, activate = " --json-report ", "source .venv/bin/activate\n"
    if script.count(marker) != 1 or script.count(activate) != 1:
        sys.exit(
            f"{task['lib']}: Commit0's test script changed shape; the per-test limit cannot be added"
        )
    script = script.replace(
        activate,
        activate + "uv pip install --offline --no-deps /wheels/pytest_timeout-*.whl\n",
    )
    script = script.replace(marker, f" --timeout={TEST_TIMEOUT_SECONDS}{marker}")
    (out_dir / "eval.sh").write_text(
        script
        + "\ncp report.json test_output.txt pytest_exit_code.txt /out/ 2>/dev/null\nchmod -R a+rwX /out\n"
    )
    started = time.time()
    name = f"c0-grade-{os.getpid()}-{int(started * 1000)}"
    try:
        result = subprocess.run(  # noqa: S603 -- fixed docker run; -- ends options before the task image
            [
                "docker",
                "run",
                "--rm",
                "--name",
                name,
                "--network",
                "none",
                *cc.MEMORY_FLAGS,
                "-v",
                f"{out_dir}:/out",
                "-v",
                f"{WHEELS}:/wheels:ro",
                "-v",
                f"{out_dir / 'patch.diff'}:/patch.diff:ro",
                "--",
                task["image"],
                "/bin/bash",
                "/out/eval.sh",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors=PATCH_ERRORS,
            timeout=timeout,
            check=False,
        )
        (out_dir / "eval_stdout.txt").write_text(result.stdout, errors=PATCH_ERRORS)
        timed_out = False
    except subprocess.TimeoutExpired:
        timed_out = True
        sh("docker", "rm", "-f", name, capture=True, check=False)
    except BaseException:
        sh("docker", "rm", "-f", name, capture=True, check=False)
        raise
    ids = official_test_ids(task["lib"])
    report_path = out_dir / "report.json"
    outcomes = {}
    if report_path.exists() and not timed_out:
        for test in json.loads(report_path.read_text()).get("tests", []):
            if test.get("call") is not None:
                outcomes[test["nodeid"]] = test["call"]["outcome"]
    status = Counter(outcomes.get(test_id, "failed") for test_id in ids)
    passed = status["passed"] + status["xfail"]
    applied = (
        "error:" not in (out_dir / "eval_stdout.txt").read_text(errors=PATCH_ERRORS)
        if not timed_out
        else None
    )
    return {
        "passed": passed,
        "tests": len(ids),
        "share": round(passed / len(ids), 4) if ids else 0.0,
        "xfail": status["xfail"],
        "patch_bytes": len(patch),
        "patch_applied": applied,
        "suite_timed_out": timed_out,
        "test_seconds": round(time.time() - started, 1),
    }


def library_copies(run_dir: Path, task: Task, container: str) -> list[str]:
    """Files outside the library's own source directory that are named like its largest modules.

    Looks through the whole container, which holds everything the agent can read of the library: the workspace is
    mounted at /testbed and its Python environment at /testbed/.venv. The skeleton is the only copy the agent may
    have; any other is a finished implementation (a build directory, an installer cache, an installed package).
    """
    source = run_dir / "ws" / "repo" / task["src_dir"].strip("/")
    modules = sorted(
        (
            path.relative_to(source)
            for path in source.rglob("*.py")
            if not {"tests", "test"} & set(path.relative_to(source).parts)
        ),
        key=lambda path: (source / path).stat().st_size,
        reverse=True,
    )[:5]
    found = set()
    for module in modules:
        listed = sh(
            "docker",
            "exec",
            container,
            "bash",
            "-c",
            f"find / \\( -path /proc -o -path /sys \\) -prune -o -type f -path '*/{source.name}/{module}' -print 2>/dev/null",
            capture=True,
            check=False,
        )
        found.update(
            line
            for line in listed.stdout.split("\n")
            if line and not line.startswith(f"/testbed/{task['src_dir'].strip('/')}/")
        )
    return sorted(found)


def cmd_check(args: argparse.Namespace, *, emit: Callable[[str], None]) -> None:
    for lib in args.libs:
        task = load_task(lib)
        out = RUNS / "_check" / lib
        shutil.rmtree(out, ignore_errors=True)
        skeleton = grade(task, "", out / "skeleton")
        reference_patch = (CACHE / lib / "reference.diff").read_text(
            errors=PATCH_ERRORS
        )
        reference = grade(task, reference_patch, out / "reference")
        # The same reference through the route the agent uses: workspace copy, bin/envrun, no upstream history.
        run_dir = out / "route"
        container = f"c0-check-{lib}"
        sh("docker", "rm", "-f", container, capture=True, check=False)
        try:
            _, baseline = build_workspace(run_dir, lib, container)
            repo = run_dir / "ws" / "repo"
            copies = library_copies(run_dir, task, container)
            if copies:
                sys.exit(
                    f"{lib}: the agent could read a copy of the library outside its skeleton: {copies[:6]}"
                )
            git(repo, "apply", "-", stdin=reference_patch, errors=PATCH_ERRORS)
            # The same reference through the patch a run is graded with: snapshot, then the diff without test files.
            patch, touched = run_patch(
                run_dir, {"baseline": baseline}, task, snapshot(run_dir, "reference")
            )
            as_run = grade(task, patch, out / "as-run")
            if as_run["passed"] != reference["passed"] or touched:
                sys.exit(
                    f"{lib}: the reference passes {reference['passed']} tests, but only {as_run['passed']} through the patch a run is graded with "
                    f"(test files in the reference: {len(touched)}). The test paths of this library are wrong."
                )
            command = f"{task['test_cmd']} --json-report --json-report-file=.c0-report.json --continue-on-collection-errors {task['test_dir']} > /dev/null 2>&1"
            started = time.time()
            sh(run_dir / "ws" / "bin" / "envrun", command, capture=True, check=False)
            seconds = round(time.time() - started, 1)
            outcomes = {
                t["nodeid"]: t["call"]["outcome"]
                for t in json.loads((repo / ".c0-report.json").read_text())["tests"]
                if t.get("call") is not None
            }
            status = Counter(
                outcomes.get(test_id, "failed") for test_id in official_test_ids(lib)
            )
            route = {
                "passed": status["passed"] + status["xfail"],
                "test_seconds": seconds,
            }
        finally:
            teardown(run_dir, container)
        result = {
            "lib": lib,
            "tests": skeleton["tests"],
            "skeleton": skeleton,
            "reference": reference,
            "route": route,
        }
        (out / "check.json").write_text(json.dumps(result, indent=1))
        emit(
            f"{lib} tests={skeleton['tests']} skeleton={skeleton['passed']} reference={reference['passed']} ({reference['test_seconds']}s) "
            f"agent-route={route['passed']} ({route['test_seconds']}s) applied={reference['patch_applied']}"
        )


def cmd_regrade(args: argparse.Namespace, *, emit: Callable[[str], None]) -> None:
    """Grade the stops of finished runs again, for runs whose grading patch was wrong during the run.

    The values from the run stay in each stop under `graded_during_run`, and the old grading files move aside.
    """
    for run_name in args.runs:
        run_dir = RUNS / args.model_tag / run_name
        meta = json.loads((run_dir / "meta.json").read_text())
        if "ended" not in meta:
            sys.exit(f"{run_name} has not ended.")
        task = load_task(meta["lib"])
        changed = 0
        for stop in meta["stops"]:
            out = run_dir / "grade" / f"stop-{stop['index']}"
            patch, touched = run_patch(run_dir, meta, task, stop["commit"])
            if (
                "graded_during_run" in stop
                or (out / "patch.diff").read_text(errors=PATCH_ERRORS) == patch
            ):
                continue
            out.rename(run_dir / "grade" / f"stop-{stop['index']}.during-run")
            fields = (
                "passed",
                "tests",
                "share",
                "xfail",
                "patch_bytes",
                "patch_applied",
                "suite_timed_out",
                "test_seconds",
                "test_files_changed",
            )
            stop["graded_during_run"] = {
                key: stop[key] for key in fields if key in stop
            }
            stop.update(grade(task, patch, out), test_files_changed=touched)
            changed += 1
            (run_dir / "meta.json").write_text(json.dumps(meta, indent=1))
        if changed:
            meta["regraded"] = {"at": now(), "stops": changed, "why": args.why}
            (run_dir / "meta.json").write_text(json.dumps(meta, indent=1))
            (run_dir / "score.json").unlink(
                missing_ok=True
            )  # its final grade and snapshots came from the wrong patch
        emit(
            f"{run_name} regraded stops={changed} now={[stop['passed'] for stop in meta['stops']]} "
            f"during the run={[stop.get('graded_during_run', {}).get('passed', stop['passed']) for stop in meta['stops']]}"
        )


def cmd_recover_stop(args: argparse.Namespace, *, emit: Callable[[str], None]) -> None:
    """Record and grade a stop the harness lost: Pi had ended its turn and the tree was saved, then the harness failed.

    The run keeps the outcome harness-error, because it ended there, short of its time limit and of the "Continue."
    messages it had left. The process exit code was not kept, so the stop has none.
    """
    run_dir = RUNS / args.model_tag / args.run_name
    meta = json.loads((run_dir / "meta.json").read_text())
    if meta.get("outcome") != "harness-error":
        sys.exit(f"{args.run_name} did not end with a harness error.")
    index = len(meta["stops"])
    saved = shadow(
        run_dir, "log", "--format=%H %s", f"--grep=^stop-{index} ", capture=True
    ).stdout.split()
    if len(saved) != 3:
        sys.exit(f"{args.run_name} has no saved tree for stop {index}.")
    commit, _, ended = saved
    born = int(
        sh("stat", "-c", "%W", run_dir / f"stdout-{index}.txt", capture=True).stdout
    )
    record = {
        "index": index,
        "started": datetime.fromtimestamp(born, UTC).isoformat(timespec="seconds"),
        "timed_out": False,
        "exit": None,
        "ended": ended,
        "commit": commit,
        "recovered": {
            "at": now(),
            "why": args.why,
            "started_from": f"creation time of stdout-{index}.txt",
            "ended_from": "the saved tree",
        },
    }
    task = load_task(meta["lib"])
    patch, touched = run_patch(run_dir, meta, task, commit)
    record.update(
        grade(task, patch, run_dir / "grade" / f"stop-{index}"),
        test_files_changed=touched,
    )
    meta["stops"].append(record)
    (run_dir / "meta.json").write_text(json.dumps(meta, indent=1))
    (run_dir / "score.json").unlink(
        missing_ok=True
    )  # its final grade was taken from the stop before
    emit(
        f"{args.run_name} recovered stop {index}: passed={record['passed']} of {record['tests']} at {ended}"
    )


def run_patch(
    run_dir: Path, meta: Record, task: Task, commit: str
) -> tuple[str, list[str]]:
    """The run's change to the skeleton at one snapshot, without anything under the test paths."""
    # The agent can write a text file that is not UTF-8 (sphinx-A-r0 of the sol run did; reading its patch as UTF-8 ended
    # that run at its third stop). Such bytes pass through unchanged: PATCH_ERRORS on reading here and on every patch.diff.
    patch = shadow(
        run_dir,
        "diff",
        "--binary",
        as_text(meta["baseline"]),
        commit,
        "--",
        ".",
        *test_specs(task, exclude=True),
        capture=True,
        errors=PATCH_ERRORS,
    ).stdout
    touched = shadow(
        run_dir,
        "diff",
        "--name-only",
        "-z",
        as_text(meta["baseline"]),
        commit,
        "--",
        *test_specs(task),
        capture=True,
        errors=PATCH_ERRORS,
    ).stdout
    return patch, [path for path in touched.split("\0") if path]


def cmd_score(args: argparse.Namespace, *, emit: Callable[[str], None]) -> None:
    for meta_path in sorted((RUNS / args.model_tag).glob("*/meta.json")):
        run_dir = meta_path.parent
        meta = json.loads(meta_path.read_text())
        if args.runs and meta["run"] not in args.runs:
            continue
        if "final" not in meta:
            continue
        task = load_task(meta["lib"])
        score_path = run_dir / "score.json"
        score = (
            json.loads(score_path.read_text())
            if score_path.exists()
            else {"snapshots": {}}
        )
        if "final" not in score:
            if meta.get(
                "stops"
            ):  # the run graded each stop itself; nothing changes between the last stop and the end
                score["final"] = {
                    k: v
                    for k, v in meta["stops"][-1].items()
                    if k not in ("index", "started", "ended", "exit", "commit")
                }
            else:
                patch, touched = run_patch(run_dir, meta, task, meta["final"])
                score["final"] = {
                    **grade(task, patch, run_dir / "grade" / "final"),
                    "test_files_changed": touched,
                }
            score_path.write_text(json.dumps(score, indent=1))
        if args.snapshots:
            previous = None
            for item in meta["snapshots"]:
                commit = item["commit"]
                if commit in score["snapshots"]:
                    previous = commit
                    continue
                tree = shadow(
                    run_dir, "rev-parse", f"{commit}^{{tree}}", capture=True
                ).stdout.strip()
                same = (
                    previous
                    and shadow(
                        run_dir, "rev-parse", f"{previous}^{{tree}}", capture=True
                    ).stdout.strip()
                    == tree
                )
                if same:
                    score["snapshots"][commit] = {
                        **score["snapshots"][previous],
                        "at": item["at"],
                    }
                else:
                    patch, touched = run_patch(run_dir, meta, task, commit)
                    score["snapshots"][commit] = {
                        **grade(
                            task,
                            patch,
                            run_dir / "grade" / commit[:12],
                            SNAPSHOT_TIMEOUT_SECONDS,
                        ),
                        "at": item["at"],
                        "test_files_changed": touched,
                    }
                previous = commit
                score_path.write_text(json.dumps(score, indent=1))
        final = score["final"]
        emit(
            f"{meta['run']} {final['passed']}/{final['tests']} share={final['share']} test_files_changed={len(final['test_files_changed'])} "
            f"applied={final['patch_applied']} snapshots_graded={len(score['snapshots'])}"
        )
