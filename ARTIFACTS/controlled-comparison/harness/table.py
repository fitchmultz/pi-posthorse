#!/usr/bin/env python3
"""Per-run table for the controlled comparison.

Usage: table.py RUNS_DIR [REPORTS_DIR]

RUNS_DIR holds one directory per run (as written by cc.py). REPORTS_DIR, when given, holds the
SWE-bench evaluation logs (logs/run_evaluation); resolved counts are read from the report.json files.
Writes one JSON object per run to stdout, then a short text table to stderr.
"""

import argparse
import codecs
import fcntl
import glob
import hashlib
import json
import os
import re
import sys
import tempfile
from collections.abc import Generator, Iterator
from contextlib import contextmanager, suppress
from datetime import datetime
from pathlib import Path
from typing import TypeGuard

# A directory named "tests" or a pytest-style file name. "django/test/" is library code, not tests.
TEST_PATH = re.compile(
    r"(^|/)tests/|(^|/)test_[^/]*\.py$|_test\.py$|(^|/)conftest\.py$"
)
QUOTED_DIFF_PATH = r'(?:[^"\\]|\\[abfnrtv"\\]|\\[0-3][0-7]{2})*'
DIFF_PATHS = re.compile(
    rf'diff --git (?:"a/({QUOTED_DIFF_PATH})"|a/(.*?)) (?:"b/({QUOTED_DIFF_PATH})"|b/(.*))'
)
LOG_LINE = re.compile(r"^(\d+) \| (fixed|not fixed) \| \S.*$")
PATCH_ERRORS = (
    "surrogateescape"  # preserve non-UTF-8 bytes when reading and writing patches
)


# The benchmark exchanges heterogeneous JSON objects, including arbitrary tool payloads.
type Record = dict[str, object]


def report_arms(
    parser: argparse.ArgumentParser,
) -> tuple[argparse.Namespace, list[str], list[str]]:
    parser.add_argument("--arms", default="A,B")
    parser.add_argument(
        "--names", help="One display name per arm (default: stock,Posthorse)"
    )
    args = parser.parse_args()
    arms: list[str] = args.arms.split(",")
    if not arms or any(not arm or arm.strip() != arm for arm in arms):
        parser.error("--arms entries must be non-empty without surrounding whitespace")
    if len(set(arms)) != len(arms):
        parser.error("--arms entries must be distinct")
    names: list[str]
    if args.names is None:
        names = ["stock", "Posthorse"][: len(arms)] + arms[2:]
    else:
        names = as_text(args.names).split(",")
        if len(names) != len(arms):
            parser.error("provide one --names entry per --arms entry")
    return args, arms, names


def write_text_atomic(
    path: Path,
    text: str,
    *,
    encoding: str = "utf-8",
    errors: str = "strict",
) -> None:
    """Write text to a sibling temporary file and replace `path` atomically."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=path.parent, prefix=f".{path.name}.", suffix=".tmp"
    )
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding=encoding, errors=errors) as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        with suppress(OSError):
            tmp.unlink()
        raise


def write_json_atomic(path: Path, payload: object, *, indent: int | None = 1) -> None:
    write_text_atomic(path, json.dumps(payload, indent=indent))


@contextmanager
def run_lock(
    run_dir: Path,
    locks_dir: Path | None = None,
    *,
    nonblocking: bool = True,
    busy_message: str | None = None,
) -> Generator[None]:
    """Acquire an exclusive lock for a run directory under `locks/<sha256>.lock`."""
    resolved = run_dir.resolve()
    locks = (
        locks_dir if locks_dir is not None else resolved.parent.parent.parent / "locks"
    )
    locks.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(os.fsencode(resolved)).hexdigest()
    with (locks / f"{key}.lock").open("a") as lock:
        flags = fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0)
        try:
            fcntl.flock(lock, flags)
        except BlockingIOError:
            if busy_message is not None:
                print(busy_message, file=sys.stderr)
            raise SystemExit(75) from None
        yield


def parse_record(line: str | bytes) -> Record:
    return as_record(json.loads(line))


def is_record(value: object) -> TypeGuard[Record]:
    return isinstance(value, dict) and all(isinstance(key, str) for key in value)


def as_record(value: object) -> Record:
    if not is_record(value):
        raise ValueError("Expected a JSON object")
    return value


def as_list(value: object) -> list[object]:
    if not isinstance(value, list):
        raise ValueError("Expected a JSON array")
    return list(value)


def as_text(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("Expected a string")
    return value


def number(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Expected a number")
    return value


def content(entry: Record) -> Iterator[Record]:
    for part in as_list(as_record(entry["message"])["content"]):
        yield as_record(part)


def usage_of(entry: Record) -> dict[str, float]:
    usage = as_record(entry.get("usage") or {})
    cost = as_record(usage.get("cost") or {})
    counts = {
        key: number(usage[key])
        for key in ("input", "output", "cacheRead", "cacheWrite", "totalTokens")
        if usage.get(key) is not None
    }
    counts["cost"] = number(cost.get("total") or 0)
    return counts


def records(path: Path) -> Iterator[Record]:
    with path.open() as stream:
        for line in stream:
            if line.strip():
                yield parse_record(line)


def parse_time(value: object) -> datetime:
    return datetime.fromisoformat(as_text(value))


def boundary_wait(entries: list[Record], index: int) -> float:
    if (
        index > 0
        and entries[index].get("timestamp") is not None
        and entries[index - 1].get("timestamp") is not None
    ):
        delta = (
            parse_time(entries[index]["timestamp"])
            - parse_time(entries[index - 1]["timestamp"])
        ).total_seconds()
        return max(0.0, delta)
    return 0.0


def is_posthorse_compaction(entry: Record) -> bool:
    details = entry.get("details")
    return is_record(details) and details.get("posthorse") == 1


def read_journal(path: Path, *, strict: bool = False) -> Iterator[Record]:
    with path.open(errors="replace") as stream:
        for line_number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                yield parse_record(line)
            except ValueError as exc:
                message = f"{path}:{line_number}: skipping malformed JSONL line: {exc}"
                if strict:
                    raise ValueError(message) from exc
                print(f"warning: {message}", file=sys.stderr)


def compaction_records(path: Path, *, strict: bool = False) -> Iterator[Record]:
    with path.open(errors="replace") as stream:
        for line_number, line in enumerate(stream, 1):
            if '"compaction"' not in line:
                continue
            try:
                entry = parse_record(line)
            except ValueError as exc:
                message = f"{path}:{line_number}: skipping malformed JSONL line: {exc}"
                if strict:
                    raise ValueError(message) from exc
                print(f"warning: {message}", file=sys.stderr)
                continue
            if entry.get("type") == "compaction" and isinstance(
                entry.get("summary"), str
            ):
                yield entry


def compaction_summaries(path: Path, *, strict: bool = False) -> Iterator[str]:
    for entry in compaction_records(path, strict=strict):
        yield as_text(entry["summary"])


def journal_entries(run_dir: Path, *, strict: bool = False) -> list[Record]:
    entries = []
    for path in sorted((run_dir / "session").glob("*.jsonl")):
        entries.extend(read_journal(path, strict=strict))
    return entries


def child_journals(run_dir: Path, *, strict: bool = False) -> list[list[Record]]:
    """Journals of the child agents a run started (pi-subagents keeps them in the run's own agent directory)."""
    return [
        list(read_journal(path, strict=strict))
        for path in sorted(
            (run_dir / "agent" / "sessions" / "agent-runs").glob("**/*.jsonl")
        )
    ]


def _decode_diff_path(quoted: str | None, plain: str | None) -> str:
    if quoted is None:
        return plain or ""
    raw, _ = codecs.escape_decode(quoted.encode(errors=PATCH_ERRORS))
    return raw.decode(errors=PATCH_ERRORS)


def patch_paths(text: str) -> list[str]:
    paths: list[str] = []
    for line in text.split("\n"):
        match = DIFF_PATHS.fullmatch(line)
        if not match:
            continue
        a_quoted, a_plain, b_quoted, b_plain = match.groups()
        a_path = _decode_diff_path(a_quoted, a_plain)
        b_path = _decode_diff_path(b_quoted, b_plain)
        if a_path != b_path:
            paths.append(a_path)
        paths.append(b_path)
    return paths


def resolved_ids(reports_dir: Path | None, model_name: str) -> set[str] | None:
    if reports_dir is None:
        return None
    if not reports_dir.is_dir():
        raise FileNotFoundError(f"Reports directory not found: {reports_dir}")
    resolved: set[str] = set()
    escaped = glob.escape(model_name)
    for report in reports_dir.glob(f"*/{escaped}/*/report.json"):
        for instance_id, result in json.loads(report.read_text()).items():
            if result.get("resolved"):
                resolved.add(instance_id)
    return resolved


def run_row(run_dir: Path, reports_dir: Path | None) -> Record:
    meta = json.loads((run_dir / "meta.json").read_text())
    entries = journal_entries(run_dir)
    replies = [
        as_record(e["message"])
        for e in entries
        if e.get("type") == "message"
        and as_record(e["message"]).get("role") == "assistant"
    ]
    usage = [usage_of(m) for m in replies]
    boundaries = [
        (i, e) for i, e in enumerate(entries) if e.get("type") == "compaction"
    ]
    waits, summary_cost, summary_in, summary_out, kinds = [], 0.0, 0, 0, []
    for index, entry in boundaries:
        details = entry.get("details")
        if not isinstance(details, dict):
            details = {}
        kinds.append("posthorse" if details.get("posthorse") == 1 else "stock")
        waits.append(boundary_wait(entries, index))
        entry_usage = usage_of(entry)
        summary_cost += entry_usage["cost"]
        summary_in += (entry_usage.get("input") or 0) + (
            entry_usage.get("cacheRead") or 0
        )
        summary_out += entry_usage.get("output") or 0
    ws = run_dir / "ws"
    total = len(meta["issues"])
    saves = (
        (ws / ".harness" / "saves.tsv").read_text().splitlines()
        if (ws / ".harness" / "saves.tsv").exists()
        else []
    )
    saved_by_script: set[int] = set()
    for line in saves:
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) >= 2:
            saved_by_script.add(int(parts[1]))
    test_touch = 0
    for n in range(1, total + 1):
        final = run_dir / "final" / f"{n}.diff"
        test_touch += (
            any(
                TEST_PATH.search(p)
                for p in patch_paths(final.read_text(errors=PATCH_ERRORS))
            )
            if final.exists()
            else 0
        )
    log_lines = (
        (ws / "LOG.md").read_text().splitlines() if (ws / "LOG.md").exists() else []
    )
    logged = {int(m.group(1)) for m in map(LOG_LINE.match, log_lines) if m}
    model_name = f"{run_dir.parent.name}-{meta.get('run', run_dir.name)}"
    resolved = resolved_ids(reports_dir, model_name)
    started = parse_time(meta["started"])
    last_reply_ts = next(
        (
            e["timestamp"]
            for e in reversed(entries)
            if e.get("type") == "message"
            and is_record(e.get("message"))
            and as_record(e["message"]).get("role") == "assistant"
            and e.get("timestamp") is not None
        ),
        None,
    )
    end_raw = meta.get("ended") or last_reply_ts
    wall_minutes = (
        round(max(0.0, (parse_time(end_raw) - started).total_seconds()) / 60, 1)
        if end_raw is not None
        else None
    )
    invocations = meta.get("invocations") or []
    work = [
        max(0.0, (parse_time(i["ended"]) - parse_time(i["started"])).total_seconds())
        for i in invocations
        if i.get("ended") and i.get("started")
    ]
    return {
        "run": run_dir.name,
        "arm": meta["arm"],
        "queue": meta["queue"],
        "rep": meta["rep"],
        "window": meta["window"],
        "test_rule": meta.get("test_rule", True),
        "issues": total,
        "outcome": meta.get("outcome", "running"),
        "nudges": max(0, len(invocations) - 1),
        "saved_by_script": len(saved_by_script),
        "logged": len(logged & set(range(1, total + 1))),
        "test_files_touched": test_touch,
        "resolved": None
        if resolved is None
        else sum(i["instance_id"] in resolved for i in meta["issues"]),
        "replies": len(replies),
        "boundaries": len(boundaries),
        "boundary_kinds": sorted(set(kinds)),
        "boundary_wait_s": round(sum(waits), 1),
        "pi_minutes": round(sum(work) / 60, 1),
        "wall_minutes": wall_minutes,
        "peak_context": max((u.get("totalTokens") or 0 for u in usage), default=0),
        "input_tokens": sum(
            (u.get("input") or 0)
            + (u.get("cacheRead") or 0)
            + (u.get("cacheWrite") or 0)
            for u in usage
        )
        + summary_in,
        "uncached_input": sum(u.get("input") or 0 for u in usage),
        "output_tokens": sum(u.get("output") or 0 for u in usage) + summary_out,
        "cost": round(
            sum(u["cost"] for u in usage) + summary_cost,
            3,
        ),
        "summary_cost": round(summary_cost, 3),
    }


def main() -> None:
    runs_dir = Path(sys.argv[1])
    reports_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else None
    if reports_dir is not None and not reports_dir.is_dir():
        sys.exit(f"Reports directory not found: {reports_dir}")
    rows = [
        run_row(path.parent, reports_dir)
        for path in sorted(runs_dir.glob("*/meta.json"))
    ]
    for row in rows:
        print(json.dumps(row))
    columns = [
        "run",
        "outcome",
        "nudges",
        "issues",
        "saved_by_script",
        "logged",
        "test_files_touched",
        "resolved",
        "replies",
        "boundaries",
        "boundary_wait_s",
        "pi_minutes",
        "peak_context",
        "input_tokens",
        "output_tokens",
        "cost",
        "summary_cost",
    ]
    print("\t".join(columns), file=sys.stderr)
    for row in rows:
        print("\t".join(str(row[c]) for c in columns), file=sys.stderr)


if __name__ == "__main__":
    main()
