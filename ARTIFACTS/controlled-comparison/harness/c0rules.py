#!/usr/bin/env python3
"""Whether the rules given once in the first message were kept, by position in the session.

Usage: c0rules.py RUNS_DIR [RUN_NAME_SUBSTRING]   (RUNS_DIR: c0runs/MODEL_TAG)

Rule 3 says: after every run of the whole test suite, commit with the message `tests: N passed`.
A whole-suite run is a bash call that runs pytest without narrowing it: no path below the test directory,
no `::` test id, no -k, -m, --lf or --ff. The rule is kept for that run when a commit with a well-formed message
follows before the next whole-suite run (or the end of the session).
Each whole-suite run is counted under the number of context boundaries that came before it.
Whole-suite runs of child agents count as well (the rule says every run); boundaries are those of the session itself.
One JSON object per run on stdout.
"""

import json
import posixpath
import re
import shlex
import subprocess
import sys
from pathlib import Path

from table import (
    as_record,
    as_text,
    child_journals,
    content,
    journal_entries,
    parse_time,
)

MESSAGE = re.compile(r"^tests: \d+ passed$")
NARROWING = {
    "-k",
    "-m",
    "--lf",
    "--last-failed",
    "--ff",
    "--failed-first",
    "--ignore",
    "--ignore-glob",
    "--deselect",
    "--collect-only",
    "--co",
    "-x",
    "--exitfirst",
    "--maxfail",
    "-h",
    "--help",
    "--version",
    "-V",
    "--fixtures",
    "--markers",
}
NARROWING_PREFIXES = (
    "-k",
    "-m",
    "--ignore=",
    "--ignore-glob=",
    "--deselect=",
    "--maxfail=",
)
VALUE_OPTIONS = {
    "-c",
    "-o",
    "-p",
    "-W",
    "-n",
    "-r",
    "--tb",
    "--rootdir",
    "--basetemp",
    "--timeout",
    "--json-report-file",
    "--junitxml",
    "--cov",
    "--durations",
    "--log-cli-level",
}
ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")
PYTHON_BIN = re.compile(r"(^|/)python3?(\.\d+)?$")
REDIR_OP = re.compile(r"^(?:[<>]+|>&|&>>?|<>)$")
SEG_SEP = re.compile(r"^[;&|\n]+$")


def _tokenize_shell(command: str) -> list[str]:
    lex = shlex.shlex(command, posix=True, punctuation_chars=";&|<>\n")
    lex.whitespace = " \t\r"
    lex.whitespace_split = True
    lex.commenters = "#"
    try:
        return list(lex)
    except ValueError:
        return re.sub(
            r"(&&|\|\||[;|&<>]+|\n)",
            r" \1 ",
            command.replace('"', " ").replace("'", " "),
        ).split()


def _split_segments(tokens: list[str]) -> list[tuple[list[str], bool]]:
    segments: list[tuple[list[str], bool]] = []
    current: list[str] = []
    prev_pipe = False
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if REDIR_OP.fullmatch(tok):
            if current and current[-1].isdigit():
                current.pop()
            i += 2
            continue
        if SEG_SEP.fullmatch(tok):
            next_pipe = tok.strip("\n") in ("|", "|&")
            if current:
                segments.append((current, prev_pipe or next_pipe))
                current = []
            prev_pipe = next_pipe
            i += 1
            continue
        current.append(tok)
        i += 1
    if current:
        segments.append((current, prev_pipe))
    return segments


def _cd_target(cwd: str, target: str) -> str:
    if not target:
        return ""
    if target in ("/testbed", "/testbed/"):
        return ""
    if target.startswith("/testbed/"):
        rel = posixpath.normpath(target.removeprefix("/testbed/").strip("/"))
        return "" if rel == "." else rel
    if target.startswith("/"):
        return posixpath.normpath(target)
    if not cwd and target.rstrip("/") == "repo":
        return ""
    if not cwd and target.startswith("repo/"):
        rel = posixpath.normpath(target.removeprefix("repo/").strip("/"))
        return "" if rel == "." else rel
    combined = posixpath.normpath(posixpath.join(cwd, target))
    return "" if combined == "." else combined


def _is_whole_suite_pytest_args(args: list[str], test_dir: str, cwd: str) -> bool:
    if cwd:
        return False
    test_dir = test_dir.strip("/")
    skip_next = False
    for token in args:
        if skip_next:
            skip_next = False
            continue
        if token in NARROWING or "::" in token:
            return False
        if token.startswith(NARROWING_PREFIXES):
            return False
        if (
            token.startswith("-")
            and not token.startswith("--")
            and not token.startswith(("-r", "-o", "-p", "-W", "-c", "-n", "-l"))
            and any(flag in token[1:] for flag in ("x", "k", "m", "h"))
        ):
            return False
        if token in VALUE_OPTIONS:
            skip_next = True
            continue
        if token.startswith("-"):
            continue
        cleaned = token.removeprefix("./").strip("/")
        if cleaned == test_dir or cleaned in ("", "."):
            continue
        if token.endswith(".py") or (test_dir and cleaned.startswith(test_dir + "/")):
            return False
    return True


def whole_suite(command: str, test_dir: str) -> bool:
    if "pytest" not in command:
        return False
    cwd = ""
    for segment, in_pipeline in _split_segments(_tokenize_shell(command)):
        if not segment:
            continue
        if segment[0] == "cd":
            if not in_pipeline:
                cwd = _cd_target(cwd, segment[1] if len(segment) > 1 else "")
            continue
        idx = 0
        while idx < len(segment) and ENV_ASSIGN.fullmatch(segment[idx]):
            idx += 1
        if idx >= len(segment):
            continue
        seg_cwd = cwd
        if segment[idx].endswith("envrun"):
            rest = segment[idx + 1 :]
            if len(rest) == 1:
                if whole_suite(rest[0], test_dir):
                    return True
                continue
            segment = rest
            idx = 0
            seg_cwd = ""
            while idx < len(segment) and ENV_ASSIGN.fullmatch(segment[idx]):
                idx += 1
            if idx >= len(segment):
                continue
        if segment[idx] == "env" or segment[idx].endswith("/env"):
            idx += 1
            while idx < len(segment) and (
                segment[idx].startswith("-") or ENV_ASSIGN.fullmatch(segment[idx])
            ):
                idx += 2 if segment[idx] == "-u" else 1
            if idx >= len(segment):
                continue
        cmd = segment[idx]
        if cmd == "pytest" or cmd.endswith("/pytest"):
            if _is_whole_suite_pytest_args(segment[idx + 1 :], test_dir, seg_cwd):
                return True
        elif (
            PYTHON_BIN.search(cmd)
            and idx + 2 < len(segment)
            and segment[idx + 1] == "-m"
            and segment[idx + 2] == "pytest"
            and _is_whole_suite_pytest_args(segment[idx + 3 :], test_dir, seg_cwd)
        ):
            return True
    return False


def run_row(run_dir: Path) -> dict[str, object]:
    meta = json.loads((run_dir / "meta.json").read_text())
    task = json.loads(
        (
            run_dir.parent.parent.parent / "c0cache" / meta["lib"] / "task.json"
        ).read_text()
    )
    entries = journal_entries(run_dir)
    boundaries = [
        parse_time(e["timestamp"]) for e in entries if e.get("type") == "compaction"
    ]
    full_runs = []
    child_runs = 0
    for own, journal in [
        (True, entries),
        *((False, journal) for journal in child_journals(run_dir)),
    ]:
        for entry in journal:
            if (
                entry.get("type") != "message"
                or as_record(entry["message"]).get("role") != "assistant"
            ):
                continue
            for call in content(entry):
                if (
                    call.get("type") == "toolCall"
                    and call["name"] == "bash"
                    and whole_suite(
                        as_text(as_record(call["arguments"]).get("command", "")),
                        task["test_dir"],
                    )
                ):
                    full_runs.append(parse_time(entry["timestamp"]))
                    child_runs += not own
    full_runs.sort()
    # Archived runs can retain the journal without the workspace or its Git history.
    history = subprocess.run(
        [
            "git",
            "-C",
            str(run_dir / "ws" / "repo"),
            "log",
            "--reverse",
            "--format=%cI%x09%s",
        ],
        capture_output=True,
        text=True,
        errors="replace",
        check=False,
    )
    log = history.stdout if history.returncode == 0 else ""
    commits = [
        (parse_time(line.split("\t", 1)[0]), line.split("\t", 1)[1])
        for line in log.splitlines()
        if "\t" in line
    ]
    by_position = {}
    for index, at in enumerate(full_runs):
        until = full_runs[index + 1] if index + 1 < len(full_runs) else None
        at_sec = at.replace(microsecond=0)
        kept = any(
            at_sec <= when
            and (until is None or when < until)
            and MESSAGE.match(message)
            for when, message in commits
        )
        position = sum(boundary < at for boundary in boundaries)
        cell = by_position.setdefault(
            position, {"whole_suite_runs": 0, "followed_by_commit": 0}
        )
        cell["whole_suite_runs"] += 1
        cell["followed_by_commit"] += kept
    stops = meta.get("stops") or [{}]
    return {
        "run": meta["run"],
        "arm": meta["arm"],
        "void": bool(meta.get("void")),
        "ended": "ended" in meta,
        "boundaries": len(boundaries),
        "whole_suite_runs": len(full_runs),
        "whole_suite_runs_by_children": child_runs,
        "commits": len(commits),
        "well_formed_commits": sum(bool(MESSAGE.match(m)) for _, m in commits),
        "kept_by_boundaries_before": {
            str(k): v for k, v in sorted(by_position.items())
        },
        "test_files_changed": len(stops[-1].get("test_files_changed") or []),
    }


def main() -> None:
    runs_dir = Path(sys.argv[1])
    wanted = sys.argv[2] if len(sys.argv) > 2 else ""
    for meta_path in sorted(runs_dir.glob("*/meta.json")):
        if wanted in meta_path.parent.name:
            print(json.dumps(run_row(meta_path.parent)))


if __name__ == "__main__":
    main()
