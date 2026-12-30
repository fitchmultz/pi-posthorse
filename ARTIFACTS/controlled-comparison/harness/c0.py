#!/usr/bin/env python3
"""Controlled comparison, long tasks: one Pi session implements one Commit0 library against its tests.

Usage (run with ROOT/commit0/.venv/bin/python):
  c0.py prepare LIB...                      copy the library skeleton and its Python environment out of the Commit0 image
  c0.py check LIB...                        grade the skeleton and the reference implementation (no model call)
  c0.py run LIB ARM REP MODEL [options]     ARM is a directory under agents/ (A = stock Pi, B = Pi with Posthorse); MODEL is provider/id
      --window N        context window in tokens for both arms (default: 128000)
      --wall-hours H    stop the run after H hours (default: 5)
      --nudges K        when Pi stops with tests still failing, send "Continue." up to K times (default: 0)
      --label TEXT      suffix for the run directory name
  c0.py score MODEL_TAG [RUN...]            grade each run's final tree with Commit0's own test script
      --snapshots       also grade every snapshot taken during the run
  c0.py regrade MODEL_TAG RUN... --why TEXT grade the stops of ended runs again when their grading patch was wrong during the run
  c0.py recover-stop MODEL_TAG RUN --why TEXT  record and grade a stop the harness lost when it failed after Pi ended its turn

Layout (ROOT is the directory above this script's directory):
  ROOT/c0cache/LIB/         repo/ (skeleton, one baseline commit, no upstream history), venv/, task.json, reference.diff
  ROOT/c0runs/MODEL_TAG/RUN/ one directory per run: ws/ (what the agent sees), shadow.git (harness snapshots), session/, meta.json
"""

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import sys
import threading
import time
from functools import partial
from pathlib import Path

import c0open
import cc
from c0_grade import (
    EVAL_TIMEOUT_SECONDS,
    TEST_TIMEOUT_SECONDS,
    cmd_check,
    cmd_recover_stop,
    cmd_regrade,
    cmd_score,
    grade,
    run_patch,
)
from c0_tasks import CACHE as CACHE
from c0_tasks import (
    PROMPT,
    RUNS,
    build_workspace,
    cmd_prepare,
    snapshot,
    teardown,
    test_paths,
)
from c0_tasks import Task as Task
from c0_tasks import load_task as load_task
from cc import ROOT, now, sh
from table import Record, as_record, as_text, number, parse_record

DEFAULT_WINDOW = 128_000
SNAPSHOT_SECONDS = 300
NUDGE = "Continue."


def cmd_run(args: argparse.Namespace) -> None:
    provider, _, model_id = args.model.partition("/")
    run_name = f"{args.lib}-{args.arm}-r{args.rep}" + (
        f"-{args.label}" if args.label else ""
    )
    run_dir = RUNS / model_id / run_name
    locks = ROOT / "locks"
    locks.mkdir(exist_ok=True)
    key = hashlib.sha256(os.fsencode(run_dir.resolve())).hexdigest()
    with (locks / f"{key}.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(
                f"{run_name} is running in another process; skipped here",
                file=sys.stderr,
            )
            raise SystemExit(75) from None
        run_locked(args, run_dir, run_name, provider, model_id)


def run_locked(
    args: argparse.Namespace, run_dir: Path, run_name: str, provider: str, model_id: str
) -> None:
    container = f"c0-{model_id.replace('.', '-')}-{run_name}"
    if run_dir.exists():
        meta_path = run_dir / "meta.json"
        if meta_path.exists() and "ended" in json.loads(meta_path.read_text()):
            print(f"{run_name} already done", flush=True)
            return
    if provider not in cc.PROVIDER_HOSTS:
        sys.exit(f"Unsupported model provider: {provider}")
    check_path = RUNS / "_check" / args.lib / "check.json"
    if not check_path.exists():
        sys.exit(f"{args.lib} has no reference result. Run: c0.py check {args.lib}")
    ceiling = number(
        as_record(parse_record(check_path.read_text())["reference"])["passed"]
    )
    if run_dir.exists():
        if (
            sh(
                "docker",
                "inspect",
                "-f",
                "{{.State.Running}}",
                container,
                capture=True,
                check=False,
            ).stdout.strip()
            == "true"
        ):
            sys.exit(f"{run_name} is running now.")
        # The run was cut off (for example by a reboot). Keep what it left and start again.
        aside = RUNS / model_id / "_interrupted"
        aside.mkdir(exist_ok=True)
        shutil.rmtree(run_dir / "venv", ignore_errors=True)
        (run_dir / "agent" / "auth.json").unlink(missing_ok=True)
        run_dir.rename(aside / f"{run_name}-{int(time.time())}")
        sh("docker", "rm", "-f", container, capture=True, check=False)
        print(f"{run_name} was interrupted; moved aside and starting again", flush=True)
    arm_dir = ROOT / "agents" / args.arm
    if not (arm_dir / "settings.json").exists():
        sys.exit(f"No arm {args.arm}: {arm_dir}/settings.json is missing.")
    # An arm can name its own Pi build (pi.json) and describe a Posthorse build that is not a release (posthorse-build.json).
    pi_build = (
        json.loads((arm_dir / "pi.json").read_text())
        if (arm_dir / "pi.json").exists()
        else None
    )
    posthorse_build = (
        json.loads((arm_dir / "posthorse-build.json").read_text())
        if (arm_dir / "posthorse-build.json").exists()
        else None
    )
    node, node_prefix = cc.node_paths()
    wall = int(args.wall_hours * 3600)
    stop = threading.Event()
    working = threading.Event()  # snapshots only while Pi works, not while grading
    snapshot_lock = threading.Lock()
    watcher = None
    meta = None
    stops: list[Record] = []
    outcome = None
    run_dir.mkdir(parents=True)
    try:
        sh(
            "cp", "-a", "--reflink=auto", arm_dir, run_dir / "agent"
        )  # an arm with packages holds thousands of files
        cc.write_run_auth(run_dir / "agent", provider, wall + 3600)
        (run_dir / "agent" / "models.json").write_text(
            json.dumps(
                {
                    "providers": {
                        provider: {
                            "modelOverrides": {model_id: {"contextWindow": args.window}}
                        }
                    }
                }
            )
        )
        (run_dir / "session").mkdir()
        task, baseline = build_workspace(run_dir, args.lib, container)
        paths = test_paths(task)
        prompt = PROMPT.format(
            name=args.lib,
            src=task["src_dir"].rstrip("/"),
            tests=" and ".join(f"repo/{p}" for p in paths)
            if len(paths) > 1
            else f"under repo/{paths[0]}",
            test_cmd=task["test_cmd"],
            test_dir=task["test_dir"],
        )
        (run_dir / "PROMPT.md").write_text(prompt)
        posthorse = arm_dir / "npm" / "node_modules" / "pi-posthorse" / "package.json"
        snapshot_log: list[dict[str, str]] = []
        meta = {
            "run": run_name,
            "lib": args.lib,
            "arm": args.arm,
            "rep": args.rep,
            "model": args.model,
            "thinking": args.thinking,
            "window": args.window,
            "wall_hours": args.wall_hours,
            "nudges_allowed": args.nudges,
            "reference_passed": ceiling,
            "baseline": baseline,
            "container": container,
            "pi_version": json.loads((cc.PI_PACKAGE / "package.json").read_text())[
                "version"
            ]
            if pi_build is None
            else pi_build["version"],
            "pi_build": pi_build,
            "posthorse_build": posthorse_build,
            "container_memory": cc.CONTAINER_MEMORY,
            "posthorse_version": json.loads(posthorse.read_text())["version"]
            if posthorse.exists()
            else None,
            "arm_settings": json.loads((arm_dir / "settings.json").read_text()),
            "harness_sha256": {
                name: hashlib.sha256(
                    (Path(__file__).parent / name).read_bytes()
                ).hexdigest()
                for name in (
                    "c0.py",
                    "c0_tasks.py",
                    "c0_grade.py",
                    "cc.py",
                    "c0open.py",
                )
            },
            "image": task["image"],
            "image_id": sh(
                "docker",
                "image",
                "inspect",
                "-f",
                "{{.Id}}",
                task["image"],
                capture=True,
            ).stdout.strip(),
            "base_commit": task["base_commit"],
            "test_timeout_seconds": TEST_TIMEOUT_SECONDS,
            "suite_timeout_seconds": EVAL_TIMEOUT_SECONDS,
            "runs_side_by_side": os.environ.get("C0_PARALLEL"),
            "host": os.uname().nodename,
            "kernel": os.uname().release,
            "started": now(),
            "snapshots": snapshot_log,
            "stops": stops,
        }
        # A setup whose agent ends a turn to wait for background work needs a Pi that stays open (c0open.py).
        stays_open = bool((pi_build or {}).get("stays_open"))
        meta["invocation"] = (
            "rpc mode, open until nothing can wake the session"
            if stays_open
            else "print mode"
        )
        base = [
            *(["--mode", "rpc"] if stays_open else ["-p"]),
            "--model",
            args.model,
            "--thinking",
            args.thinking,
            "--session-dir",
            str(run_dir / "session"),
        ]
        (run_dir / "meta.json").write_text(json.dumps(meta, indent=1))
        # An arm that is somebody's whole setup brings its own global instructions file; the other arms load none.
        if not (pi_build or {}).get("context_files"):
            base.append("--no-context-files")

        def snapshots() -> None:
            while not stop.wait(SNAPSHOT_SECONDS):
                with snapshot_lock:
                    if working.is_set() and not stop.is_set():
                        snapshot_log.append(
                            {"at": now(), "commit": snapshot(run_dir, "snapshot")}
                        )

        watcher = threading.Thread(target=snapshots, daemon=True)
        watcher.start()
        deadline = time.time() + wall
        while outcome is None:
            index = len(stops)
            message = prompt if index == 0 else NUDGE
            pi_args = (
                base
                + ([] if index == 0 else ["--continue"])
                + ([] if stays_open else ["--", message])
            )
            record: Record = {"index": index, "started": now(), "timed_out": False}
            with (
                open(run_dir / f"stdout-{index}.txt", "w") as out,
                open(run_dir / f"stderr-{index}.txt", "w") as err,
            ):
                command = cc.sandbox(
                    run_dir, node, node_prefix, pi_args, provider, pi_build
                )
                working.set()
                if stays_open:
                    record.update(
                        c0open.invocation(command, message, deadline, run_dir, out, err)
                    )
                else:
                    record["exit"], record["timed_out"] = cc.wait_for_pi(
                        command, deadline, out, err
                    )
                working.clear()
            with snapshot_lock:
                record.update(ended=now(), commit=snapshot(run_dir, f"stop-{index}"))
            grading_started = time.time()
            patch, touched = run_patch(run_dir, meta, task, as_text(record["commit"]))
            record.update(
                grade(task, patch, run_dir / "grade" / f"stop-{index}"),
                test_files_changed=touched,
            )
            deadline += (
                time.time() - grading_started
            )  # the time cap counts the agent's work, not the grading
            stops.append(record)
            if record["timed_out"]:
                outcome = "wall-time"
            elif ceiling > 0 and number(record["passed"]) >= ceiling:
                outcome = "complete"
            elif index >= args.nudges:
                outcome = "stopped"
            with snapshot_lock:
                (run_dir / "meta.json").write_text(json.dumps(meta, indent=1))
    finally:
        stop.set()
        try:
            if watcher is not None and watcher.ident is not None:
                watcher.join()
            if meta is not None:
                meta["outcome"] = "harness-error"
                with snapshot_lock:
                    meta["final"] = snapshot(run_dir, "final")
                    meta["ended"] = now()
                meta["outcome"] = outcome or "harness-error"
        finally:
            try:
                teardown(run_dir, container)
            finally:
                try:
                    (run_dir / "agent" / "auth.json").unlink(missing_ok=True)
                finally:
                    if meta is not None:
                        (run_dir / "meta.json").write_text(json.dumps(meta, indent=1))
    print(
        f"{run_name} {meta['outcome']} stops={[stop_['passed'] for stop_ in stops]} of {ceiling}",
        flush=True,
    )


def emit_status(message: str) -> None:
    print(message, flush=True)


def main() -> None:
    cc.install_signal_handlers()
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)
    for name, handler in (("prepare", cmd_prepare), ("check", cmd_check)):
        sub = commands.add_parser(name)
        sub.add_argument("libs", nargs="+")
        sub.set_defaults(run=partial(handler, emit=emit_status))
    run = commands.add_parser("run")
    run.add_argument("lib")
    run.add_argument("arm")
    run.add_argument("rep", type=int)
    run.add_argument("model")
    run.add_argument("--window", type=int, default=DEFAULT_WINDOW)
    run.add_argument("--wall-hours", type=float, default=5)
    run.add_argument("--nudges", type=int, default=0)
    run.add_argument("--thinking", default=cc.THINKING)
    run.add_argument("--label")
    run.set_defaults(run=cmd_run)
    score = commands.add_parser("score")
    score.add_argument("model_tag")
    score.add_argument("runs", nargs="*")
    score.add_argument("--snapshots", action="store_true")
    score.set_defaults(run=partial(cmd_score, emit=emit_status))
    regrade = commands.add_parser("regrade")
    regrade.add_argument("model_tag")
    regrade.add_argument("runs", nargs="+")
    regrade.add_argument("--why", required=True)
    regrade.set_defaults(run=partial(cmd_regrade, emit=emit_status))
    recover = commands.add_parser("recover-stop")
    recover.add_argument("model_tag")
    recover.add_argument("run_name")
    recover.add_argument("--why", required=True)
    recover.set_defaults(run=partial(cmd_recover_stop, emit=emit_status))
    args = parser.parse_args()
    args.run(args)


if __name__ == "__main__":
    main()
