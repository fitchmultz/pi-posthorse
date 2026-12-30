#!/usr/bin/env python3
"""Per-run table for the controlled comparison.

Usage: table.py RUNS_DIR [REPORTS_DIR]

RUNS_DIR holds one directory per run (as written by cc.py). REPORTS_DIR, when given, holds the
SWE-bench evaluation logs (logs/run_evaluation); resolved counts are read from the report.json files.
Writes one JSON object per run to stdout, then a short text table to stderr.
"""

import argparse
import codecs
import json
import re
import sys
from collections.abc import Iterator
from contextlib import suppress
from datetime import datetime
from pathlib import Path
from typing import TypeGuard

# A directory named "tests" or a pytest-style file name. "django/test/" is library code, not tests.
TEST_PATH = re.compile(
    r"(^|/)tests/|(^|/)test_[^/]*\.py$|_test\.py$|(^|/)conftest\.py$"
)
DIFF_SOURCE = r'(?:"(?:[^"\\]|\\.)*"|a/.*?)'
DIFF_PATHS = re.compile(
    rf'diff --git (?:{DIFF_SOURCE} "b/((?:[^"\\]|\\[abfnrtv"\\]|\\[0-3][0-7]{{2}})*)"|{DIFF_SOURCE} b/(.*))'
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
    names: list[str]
    if args.names is None:
        names = ["stock", "Posthorse"][: len(arms)] + arms[2:]
    else:
        names = as_text(args.names).split(",")
        if len(names) != len(arms):
            parser.error("provide one --names entry per --arms entry")
    return args, arms, names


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
    if index > 0 and "timestamp" in entries[index - 1]:
        return (
            parse_time(entries[index]["timestamp"])
            - parse_time(entries[index - 1]["timestamp"])
        ).total_seconds()
    return 0.0


def read_journal(path: Path) -> Iterator[Record]:
    with path.open(errors="replace") as stream:
        for line in stream:
            if line.strip():
                with suppress(ValueError):
                    yield parse_record(line)


def compaction_summaries(path: Path) -> Iterator[str]:
    with path.open(errors="replace") as stream:
        for line in stream:
            if '"compaction"' not in line:
                continue
            try:
                entry = parse_record(line)
            except ValueError:
                continue
            summary = entry.get("summary")
            if entry.get("type") == "compaction" and isinstance(summary, str):
                yield summary


def journal_entries(run_dir: Path) -> list[Record]:
    entries = []
    for path in sorted((run_dir / "session").glob("*.jsonl")):
        entries.extend(read_journal(path))
    return entries


def child_journals(run_dir: Path) -> list[list[Record]]:
    """Journals of the child agents a run started (pi-subagents keeps them in the run's own agent directory)."""
    return [
        list(read_journal(path))
        for path in sorted(
            (run_dir / "agent" / "sessions" / "agent-runs").glob("**/*.jsonl")
        )
    ]


def patch_paths(text: str) -> list[str]:
    paths: list[str] = []
    for line in text.split("\n"):
        match = DIFF_PATHS.fullmatch(line)
        if match:
            quoted, plain = match.groups()
            if quoted is None:
                paths.append(plain)
            else:
                raw, _ = codecs.escape_decode(quoted.encode(errors=PATCH_ERRORS))
                paths.append(raw.decode(errors=PATCH_ERRORS))
    return paths


def resolved_ids(reports_dir: Path | None, model_name: str) -> set[str] | None:
    if reports_dir is None:
        return None
    resolved: set[str] = set()
    for report in reports_dir.glob(f"*/{model_name}/*/report.json"):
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
    saved_by_script = {int(line.split("\t")[1]) for line in saves}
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
    started, ended = parse_time(meta["started"]), parse_time(meta["ended"])
    work = [
        parse_time(i["ended"]) - parse_time(i["started"]) for i in meta["invocations"]
    ]
    return {
        "run": run_dir.name,
        "arm": meta["arm"],
        "queue": meta["queue"],
        "rep": meta["rep"],
        "window": meta["window"],
        "test_rule": meta.get("test_rule", True),
        "issues": total,
        "outcome": meta["outcome"],
        "nudges": len(meta["invocations"]) - 1,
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
        "pi_minutes": round(sum(w.total_seconds() for w in work) / 60, 1),
        "wall_minutes": round((ended - started).total_seconds() / 60, 1),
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
