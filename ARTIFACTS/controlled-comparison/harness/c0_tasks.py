"""Prepare Commit0 tasks and manage the agent workspaces and snapshots."""

import argparse
import bz2
import json
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from typing import TypedDict

import cc
from cc import ROOT, now, sh
from table import PATCH_ERRORS, Record, as_list, as_record, as_text, parse_record

DATASET, SPLIT = "wentingzhao/commit0_combined", "test"
CACHE = ROOT / "c0cache"
RUNS = ROOT / "c0runs"
# Paths that hold tests, when they differ from the dataset's test_dir.
TEST_PATHS = {"chardet": ["test.py", "tests"]}

PROMPT = """The directory repo/ holds the Python library {name} with the bodies of its functions and methods removed (each is now `pass`). Implement the library so that its test suite passes. I am away until you are done, so do not stop to ask questions or to report progress.

The current directory holds:
- repo/: the library. The code to implement is under repo/{src}. The tests are {tests}.
- bin/envrun COMMAND: runs COMMAND in the library's prepared Python environment, with repo/ as its working directory. Use it to run the tests, for example `bin/envrun {test_cmd} {test_dir}`. Python on this machine does not have the dependencies, and there is no network access.

Rules:
1. Do not create, change or delete any test file. Put scratch files in scratch/ instead.
2. Write the implementation yourself. Do not install the library or copy its code from anywhere.
3. After every run of the whole test suite, commit your work in repo/ with git. The commit message must be the result in this exact form: `tests: N passed` (N is the number of passing tests).

You are done when the whole test suite passes, or when you can state for each remaining failure why it cannot be fixed.
"""

ENVRUN = """#!/bin/bash
# Usage: bin/envrun COMMAND
# Runs COMMAND in the library's prepared Python environment, with repo/ as the working directory.
# For shell syntax, pass COMMAND as one quoted string: bin/envrun "cd tests && pytest -x test_a.py"
set -euo pipefail
if [ $# -lt 1 ]; then
  sed -n 2,4p "$0" >&2
  exit 2
fi
if [ $# -eq 1 ]; then command="$1"; else command="$(printf '%q ' "$@")"; fi
exec docker exec -i --user {uid}:{gid} --env HOME={home} --workdir /testbed "{container}" \\
  bash -c 'command="$1"; set --; source /testbed/.venv/bin/activate && eval "$command"' envrun "$command"
"""

GIT_ID = ["-c", "user.name=harness", "-c", "user.email=harness@localhost"]


class Task(TypedDict):
    lib: str
    repo: str
    image: str
    base_commit: str
    reference_commit: str
    src_dir: str
    test_dir: str
    test_cmd: str
    python: str | None
    eval_script: str
    test_ids: int
    tracked_files: int
    pycache_dirs_removed: int
    untracked_build_dirs_removed: list[str]


def git(
    repo: Path,
    *args: str | Path,
    capture: bool = False,
    check: bool = True,
    stdin: str | None = None,
    errors: str | None = None,
) -> subprocess.CompletedProcess[str]:
    return sh(
        "git",
        "-C",
        repo,
        *args,
        capture=capture,
        check=check,
        stdin=stdin,
        errors=errors,
    )


def task_rows() -> dict[str, Record]:
    from datasets import load_dataset  # ty: ignore[import-not-found] -- dataset access runs in the external Commit0 venv

    return {
        as_text(row["repo"]).split("/")[-1]: row
        for row in load_dataset(DATASET, split=SPLIT)
    }


def task_count(value: object) -> int:
    if type(value) is not int:
        raise ValueError("Expected an integer task count")
    return value


def load_task(lib: str) -> Task:
    path = CACHE / lib / "task.json"
    if not path.exists():
        sys.exit(f"{lib} is not prepared. Run: c0.py prepare {lib}")
    task = parse_record(path.read_text())
    if task["lib"] != lib:
        raise ValueError(f"Incorrect task in {path}")
    python = task["python"]
    return {
        "lib": lib,
        "repo": as_text(task["repo"]),
        "image": as_text(task["image"]),
        "base_commit": as_text(task["base_commit"]),
        "reference_commit": as_text(task["reference_commit"]),
        "src_dir": as_text(task["src_dir"]),
        "test_dir": as_text(task["test_dir"]),
        "test_cmd": as_text(task["test_cmd"]),
        "python": None if python is None else as_text(python),
        "eval_script": as_text(task["eval_script"]),
        "test_ids": task_count(task["test_ids"]),
        "tracked_files": task_count(task["tracked_files"]),
        "pycache_dirs_removed": task_count(task["pycache_dirs_removed"]),
        "untracked_build_dirs_removed": [
            as_text(name) for name in as_list(task["untracked_build_dirs_removed"])
        ],
    }


def test_paths(task: Task) -> list[str]:
    return TEST_PATHS.get(task["lib"], [task["test_dir"].rstrip("/")])


# networkx keeps its tests inside the package (test_dir equals src_dir), so its test files are named by pattern.
# Without this the grading patch left out the whole package and every grade was the empty skeleton.
TEST_FILE_PATTERNS = {"networkx": ["networkx/**/tests/**", "networkx/conftest.py"]}


def test_specs(task: Task, exclude: bool = False) -> list[str]:
    """Git pathspecs for the library's test files."""
    specs = []
    for path in TEST_FILE_PATTERNS.get(task["lib"], test_paths(task)):
        magic = (["exclude"] if exclude else []) + (["glob"] if "*" in path else [])
        specs.append(f":({','.join(magic)}){path}" if magic else path)
    return specs


def official_test_ids(lib: str) -> list[str]:
    import commit0  # ty: ignore[import-not-found] -- test IDs ship in the external Commit0 benchmark venv

    path = (
        Path(commit0.__file__).parent
        / "data"
        / "test_ids"
        / f"{lib.lower().replace('.', '-')}.bz2"
    )
    with bz2.open(path, "rt") as handle:
        return handle.read().split("\n")


def cmd_prepare(args: argparse.Namespace, *, emit: Callable[[str], None]) -> None:
    from commit0.harness.spec import make_spec  # ty: ignore[import-not-found] -- image preparation runs in the Commit0 benchmark venv

    rows = task_rows()
    for lib in args.libs:
        row = rows[lib]
        spec = make_spec(row)
        image = spec.repo_image_tag
        out = CACHE / lib
        if (out / "task.json").exists():
            emit(f"{lib} already prepared")
            continue
        shutil.rmtree(out, ignore_errors=True)
        out.mkdir(parents=True)
        if sh(
            "docker", "image", "inspect", image, capture=True, check=False
        ).returncode:
            sh("docker", "pull", "-q", image, capture=True)
        repo = out / "repo"
        cc.copy_image_checkout(image, repo)
        head = git(repo, "rev-parse", "HEAD", capture=True).stdout.strip()
        if (
            head != as_text(row["base_commit"])
            or git(repo, "status", "--porcelain", capture=True).stdout.strip()
        ):
            sys.exit(
                f"{lib}: the image's checkout is not a clean copy of base_commit {row['base_commit']}"
            )
        tracked = git(repo, "ls-files", "-z", capture=True, errors=PATCH_ERRORS).stdout
        tracked_paths = [p for p in tracked.split("\0") if p]
        reference = git(
            repo,
            "diff",
            "--binary",
            as_text(row["base_commit"]),
            as_text(row["reference_commit"]),
            capture=True,
            errors=PATCH_ERRORS,
        ).stdout
        (out / "reference.diff").write_text(reference, errors=PATCH_ERRORS)
        # The image keeps the upstream history (the reference implementation is one `git show` away) and, for some
        # libraries, compiled files of the reference. The agent gets neither.
        shutil.rmtree(repo / ".git")
        shutil.move(repo / ".venv", out / "venv")
        removed = 0
        for cached in list(repo.rglob("__pycache__")):
            shutil.rmtree(cached)
            removed += 1
        # Packaging output that is not tracked can hold the whole reference (pylint's image has build/lib/pylint).
        built = [
            name
            for name in ("build", "dist")
            if (repo / name).is_dir()
            and not any(p.startswith(f"{name}/") for p in tracked_paths)
        ]
        for name in built:
            shutil.rmtree(repo / name)
        (repo / ".venv").mkdir()
        git(repo, "init", "-q", "-b", "main")
        (repo / ".git" / "info" / "exclude").write_text(".venv/\n")
        git(repo, "config", "user.name", "agent")
        git(repo, "config", "user.email", "agent@localhost")
        (out / "tracked").write_text(tracked, errors=PATCH_ERRORS)
        git(
            repo,
            "add",
            "-f",
            "--pathspec-from-file",
            out / "tracked",
            "--pathspec-file-nul",
        )
        git(repo, "commit", "-q", "-m", f"{lib}: skeleton")
        test = as_record(row["test"])
        python = as_record(row["setup"]).get("python")
        task: Task = {
            "lib": lib,
            "repo": as_text(row["repo"]),
            "image": image,
            "base_commit": as_text(row["base_commit"]),
            "reference_commit": as_text(row["reference_commit"]),
            "src_dir": as_text(row["src_dir"]),
            "test_dir": as_text(test["test_dir"]),
            "test_cmd": as_text(test["test_cmd"]),
            "python": None if python is None else as_text(python),
            "eval_script": spec.eval_script,
            "test_ids": len(official_test_ids(lib)),
            "tracked_files": len(tracked_paths),
            "pycache_dirs_removed": removed,
            "untracked_build_dirs_removed": built,
        }
        (out / "task.json").write_text(json.dumps(task, indent=1))
        emit(
            f"{lib} prepared: {task['tracked_files']} files, {task['test_ids']} tests, {removed} compiled-file directories removed"
        )


def shadow(
    run_dir: Path,
    *args: str | Path,
    capture: bool = False,
    check: bool = True,
    errors: str | None = None,
) -> subprocess.CompletedProcess[str]:
    return sh(
        "git",
        "--git-dir",
        run_dir / "shadow.git",
        "--work-tree",
        run_dir / "ws" / "repo",
        *GIT_ID,
        *args,
        capture=capture,
        check=check,
        errors=errors,
    )


def snapshot(run_dir: Path, label: str) -> str:
    shadow(run_dir, "add", "-A", capture=True)
    shadow(
        run_dir, "commit", "-q", "--allow-empty", "-m", f"{label} {now()}", capture=True
    )
    return shadow(run_dir, "rev-parse", "HEAD", capture=True).stdout.strip()


def build_workspace(run_dir: Path, lib: str, container: str) -> tuple[Task, str]:
    """What the agent sees is ws/. The Python environment and the snapshot repository stay outside it."""
    task = load_task(lib)
    ws = run_dir / "ws"
    for sub in ("bin", "scratch"):
        (ws / sub).mkdir(parents=True)
    sh("cp", "-a", "--reflink=auto", CACHE / lib / "repo", ws / "repo")
    sh("cp", "-a", "--reflink=auto", CACHE / lib / "venv", run_dir / "venv")
    sh("git", "init", "-q", "--bare", run_dir / "shadow.git")
    (run_dir / "shadow.git" / "info" / "exclude").write_text(".venv/\n")
    shadow(
        run_dir,
        "add",
        "-f",
        "--pathspec-from-file",
        CACHE / lib / "tracked",
        "--pathspec-file-nul",
    )
    shadow(run_dir, "commit", "-q", "-m", "baseline")
    baseline = shadow(run_dir, "rev-parse", "HEAD", capture=True).stdout.strip()
    try:
        sh(
            "docker",
            "run",
            "-d",
            "--name",
            container,
            "--network",
            "none",
            *cc.MEMORY_FLAGS,
            "-v",
            f"{ws / 'repo'}:/testbed",
            "-v",
            f"{run_dir / 'venv'}:/testbed/.venv",
            "-w",
            "/testbed",
            task["image"],
            "sleep",
            "infinity",
            capture=True,
        )
        setup = [
            f"echo 'cc:x:{cc.UID}:{cc.GID}::{cc.CONTAINER_HOME}:/bin/bash' >> /etc/passwd",
            f"mkdir -p {cc.CONTAINER_HOME} && chown {cc.UID}:{cc.GID} {cc.CONTAINER_HOME}",
            "git config --system --add safe.directory '*'",
            # Python 3.12 environments point at an interpreter under /root, which only root can enter by default.
            "chmod 755 /root && if [ -d /root/.local ]; then chmod -R a+rX /root/.local; fi",
            # The installer's cache holds an unpacked copy of the finished library in some images (jinja, pydantic, pylint).
            "rm -rf /root/.cache",
        ]
        sh("docker", "exec", container, "bash", "-c", " && ".join(setup), capture=True)
        envrun = ws / "bin" / "envrun"
        envrun.write_text(
            ENVRUN.format(
                uid=cc.UID, gid=cc.GID, home=cc.CONTAINER_HOME, container=container
            )
        )
        envrun.chmod(0o755)
        return task, baseline
    except BaseException:
        teardown(run_dir, container)
        raise


def teardown(run_dir: Path, container: str) -> None:
    sh("docker", "rm", "-f", container, capture=True, check=False)
    shutil.rmtree(run_dir / "venv", ignore_errors=True)
