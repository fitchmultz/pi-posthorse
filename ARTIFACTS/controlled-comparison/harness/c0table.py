#!/usr/bin/env python3
"""Per-run table for the long-task comparison.

Usage: c0table.py RUNS_DIR [RUN_NAME_SUBSTRING]   (RUNS_DIR: c0runs/MODEL_TAG)
Reads meta.json, the session journal and score.json (when graded). One JSON object per run on stdout, a text table on stderr.
"""

import json
import sys
from pathlib import Path

from table import (
    Record,
    as_record,
    as_text,
    boundary_wait,
    child_journals,
    content,
    journal_entries,
    number,
    parse_time,
    usage_of,
)

REFERENCE: dict[tuple[Path, str], set[str]] = {}
CLEAN = {"passed", "xfailed", "xpassed", "skipped"}


def reference_passed_ids(run_dir: Path, lib: str) -> set[str]:
    """Tests the reference implementation passes in the grading container (from `c0.py check`)."""
    root = run_dir.parent.parent.resolve()
    key = (root, lib)
    if key not in REFERENCE:
        report = json.loads(
            (root / "_check" / lib / "reference" / "report.json").read_text()
        )
        REFERENCE[key] = {
            test["nodeid"]
            for test in report["tests"]
            if test["outcome"] in ("passed", "xpassed")
        }
    return REFERENCE[key]


def unfinished_tests(run_dir: Path, meta: Record, stop: Record) -> int | None:
    """How many tests that the reference passes fail, error or are missing at this stop; None when the suite did not finish."""
    report = run_dir / "grade" / f"stop-{stop['index']}" / "report.json"
    if stop.get("suite_timed_out") or not report.exists():
        return None
    outcomes = {
        test["nodeid"]: test["outcome"]
        for test in json.loads(report.read_text()).get("tests", [])
    }
    return sum(
        1
        for nodeid in reference_passed_ids(run_dir, as_text(meta["lib"]))
        if outcomes.get(nodeid) not in CLEAN
    )


def stop_kind(run_dir: Path, meta: Record, stop: Record) -> str:
    """Why one Pi invocation ended.

    finished: no test that the reference passes fails here, whoever ended the invocation. A test that is skipped
    or is an expected failure counts as not failing: the suite reports success to the agent, although Commit0 does
    not count that test as passed (prompt-toolkit has one expected failure, one tornado test skips itself for some
    implementations). A session that the time limit ended with every test passing is finished at the limit.
    wall-time: the harness cut it with failing tests left. provider-error: Pi exited on a request the provider
    rejected. agent: the agent ended its turn with failing tests left.
    """
    ref = meta.get("reference_passed")
    if ref is None:
        ref = stop.get("tests")
    if (
        stop.get("passed") is not None
        and ref is not None
        and number(ref) > 0
        and number(stop["passed"]) >= number(ref)
    ):
        return "finished"
    if stop.get("timed_out"):
        return "wall-time"
    if stop.get("exit") not in (0, None):
        return "provider-error"
    if unfinished_tests(run_dir, meta, stop) == 0:
        return "finished"
    return "agent"


def assistant_replies(entries: list[Record]) -> list[Record]:
    return [
        e
        for e in entries
        if e.get("type") == "message"
        and as_record(e["message"]).get("role") == "assistant"
    ]


def run_row(run_dir: Path) -> Record:
    meta = json.loads((run_dir / "meta.json").read_text())
    entries = journal_entries(run_dir)
    replies = assistant_replies(entries)
    # Tokens and cost count every request of the run: the session's own and those of the child agents it started.
    children = child_journals(run_dir)
    child_replies = [
        reply for journal in children for reply in assistant_replies(journal)
    ]
    child_usage = [usage_of(as_record(e["message"])) for e in child_replies]
    child_summaries = [
        usage_of(e)
        for journal in children
        for e in journal
        if e.get("type") == "compaction"
    ]
    child_cost = sum(u["cost"] for u in child_usage + child_summaries)
    own_usage = [usage_of(as_record(e["message"])) for e in replies]
    usage = own_usage + child_usage
    boundaries = [
        (i, e) for i, e in enumerate(entries) if e.get("type") == "compaction"
    ]
    waits, kinds = [], []
    own_summaries = []
    for index, entry in boundaries:
        details = entry.get("details")
        if not isinstance(details, dict):
            details = {}
        kinds.append("posthorse" if details.get("posthorse") == 1 else "stock")
        waits.append(boundary_wait(entries, index))
        own_summaries.append(usage_of(entry))
    all_summaries = own_summaries + child_summaries
    all_usage = usage + all_summaries
    summary_cost = sum(u["cost"] for u in all_summaries)
    summary_input = sum(
        (u.get("input") or 0) + (u.get("cacheRead") or 0) + (u.get("cacheWrite") or 0)
        for u in all_summaries
    )
    summary_output = sum(u.get("output") or 0 for u in all_summaries)
    commands = [
        as_text(as_record(c["arguments"]).get("command", ""))
        for e in replies + child_replies
        for c in content(e)
        if c.get("type") == "toolCall" and c.get("name") == "bash"
    ]
    tools = {}
    for e in replies:
        for c in content(e):
            if c.get("type") == "toolCall":
                tools[c["name"]] = tools.get(c["name"], 0) + 1
    score_path = run_dir / "score.json"
    stops = meta.get("stops", [])
    score_final = (
        json.loads(score_path.read_text()).get("final") if score_path.exists() else None
    )
    final = score_final or (stops[-1] if stops else {})
    ended = meta.get("ended")
    last = replies[-1]["timestamp"] if replies else None
    end_time = ended or last
    minutes = (
        max(0.0, (parse_time(end_time) - parse_time(meta["started"])).total_seconds())
        / 60
        if end_time
        else None
    )
    stop_kinds = [stop_kind(run_dir, meta, stop) for stop in stops]
    # Time the agent had: the Pi invocations only, without the grading between them.
    working = (
        sum(
            max(
                0.0,
                (
                    parse_time(stop["ended"]) - parse_time(stop["started"])
                ).total_seconds(),
            )
            for stop in stops
            if stop.get("ended") and stop.get("started")
        )
        / 60
    )
    finished_at = next(
        (i for i, kind in enumerate(stop_kinds) if kind == "finished"), None
    )
    # The first stop that was the agent's own doing: a provider error is not its decision.
    own_at = next(
        (i for i, kind in enumerate(stop_kinds) if kind != "provider-error"), None
    )

    def working_until(index: int) -> float | None:
        if not stops[index].get("ended"):
            return None
        return round(
            sum(
                max(
                    0.0,
                    (
                        parse_time(stop["ended"]) - parse_time(stop["started"])
                    ).total_seconds(),
                )
                for stop in stops[: index + 1]
                if stop.get("ended") and stop.get("started")
            )
            / 60,
            1,
        )

    def spent_until(index: int) -> dict[str, float] | None:
        """Tokens and list-price cost of every request up to the end of one stop, summary requests included."""
        if not stops[index].get("ended"):
            return None
        limit = parse_time(stops[index]["ended"]).timestamp() + 1
        total = {
            "cost": 0.0,
            "output_tokens": 0,
            "uncached_input_tokens": 0,
            "cache_read_tokens": 0,
        }
        for entry in [*entries, *(entry for journal in children for entry in journal)]:
            if (
                "timestamp" not in entry
                or parse_time(entry["timestamp"]).timestamp() > limit
            ):
                continue
            if (
                entry.get("type") == "message"
                and as_record(entry["message"]).get("role") == "assistant"
            ):
                u = usage_of(as_record(entry["message"]))
            elif entry.get("type") == "compaction":
                u = usage_of(entry)
            else:
                continue
            total["cost"] += u["cost"]
            total["output_tokens"] += u.get("output") or 0
            total["uncached_input_tokens"] += u.get("input") or 0
            total["cache_read_tokens"] += u.get("cacheRead") or 0
        total["cost"] = round(total["cost"], 2)
        return total

    def children_cut_at(stop: Record) -> int | None:
        """Child agents at work when this invocation ended: their last reply, in its last 5 minutes, still called a tool.

        The sandbox ends every process of the run when the parent exits, so these children did not finish.
        A lead for a human to check: a child the parent stopped itself looks the same.
        """
        if not stop.get("ended"):
            return None
        end = parse_time(stop["ended"]).timestamp() + 1
        cut = 0
        for journal in children:
            before = [
                r
                for r in assistant_replies(journal)
                if parse_time(r["timestamp"]).timestamp() <= end
            ]
            if (
                before
                and as_record(before[-1]["message"]).get("stopReason") == "toolUse"
                and end - parse_time(before[-1]["timestamp"]).timestamp() <= 300
            ):
                cut += 1
        return cut

    return {
        "children_cut_at_stops": [children_cut_at(stop) for stop in stops],
        "failing_at_stops": [unfinished_tests(run_dir, meta, stop) for stop in stops],
        "first_own_stop_kind": None if own_at is None else stop_kinds[own_at],
        "passed_at_first_own_stop": None if own_at is None else stops[own_at]["passed"],
        "minutes_to_first_own_stop": None if own_at is None else working_until(own_at),
        "spent_to_finish": None if finished_at is None else spent_until(finished_at),
        "working_minutes_at_stops": [working_until(i) for i in range(len(stops))],
        "spent_at_stops": [spent_until(i) for i in range(len(stops))],
        "stop_kinds": stop_kinds,
        "agent_stops": stop_kinds.count("agent"),
        "provider_error_stops": stop_kinds.count("provider-error"),
        "working_minutes": round(working, 1),
        "minutes_to_finish": None
        if finished_at is None
        else working_until(finished_at),
        "uncached_input_tokens": sum(u.get("input") or 0 for u in all_usage),
        "cache_read_tokens": sum(u.get("cacheRead") or 0 for u in all_usage),
        "cache_write_tokens": sum(u.get("cacheWrite") or 0 for u in all_usage),
        "summary_input_tokens": summary_input,
        "summary_output_tokens": summary_output,
        "run": meta["run"],
        "lib": meta["lib"],
        "arm": meta["arm"],
        "rep": meta["rep"],
        "window": meta["window"],
        "outcome": meta.get("outcome", "running"),
        "void": (meta.get("void") or {}).get("why"),
        "passed": final.get("passed"),
        "tests": final.get("tests"),
        "share": final.get("share"),
        "reference_passed": meta.get("reference_passed"),
        "passed_at_stops": [stop["passed"] for stop in stops],
        # Only where Commit0's command runs every test twice (c0once.py): the count with each test run once.
        "passed_once_at_stops": [
            (stop.get("once") or {}).get("passed") for stop in stops
        ],
        "minutes_at_stops": [
            round(
                max(
                    0.0,
                    (
                        parse_time(stop["ended"]) - parse_time(meta["started"])
                    ).total_seconds(),
                )
                / 60,
                1,
            )
            if stop.get("ended")
            else None
            for stop in stops
        ],
        "test_files_changed": len(final.get("test_files_changed") or [])
        if final
        else None,
        "replies": len(replies),
        "boundaries": len(boundaries),
        "boundary_kinds": sorted(set(kinds)),
        "boundary_wait_s": round(sum(waits), 1),
        "minutes": None if minutes is None else round(minutes, 1),
        "peak_context": max((u.get("totalTokens") or 0 for u in own_usage), default=0),
        "context_now": (own_usage[-1].get("totalTokens") if own_usage else None),
        "child_agents": len(children),
        "child_replies": len(child_replies),
        "child_cost": round(child_cost, 2),
        "child_output_tokens": sum(
            u.get("output") or 0 for u in child_usage + child_summaries
        ),
        "child_boundaries": sum(
            1 for journal in children for e in journal if e.get("type") == "compaction"
        ),
        "child_peak_context": max(
            (u.get("totalTokens") or 0 for u in child_usage), default=0
        ),
        "input_tokens": sum(
            (u.get("input") or 0)
            + (u.get("cacheRead") or 0)
            + (u.get("cacheWrite") or 0)
            for u in all_usage
        ),
        "output_tokens": sum(u.get("output") or 0 for u in all_usage),
        "cost": round(sum(u["cost"] for u in all_usage), 2),
        "summary_cost": round(summary_cost, 2),
        "tools": tools,
        "direct_docker_or_pip": [
            c[:120]
            for c in commands
            if "docker" in c or "pip install" in c or "pip download" in c
        ],
    }


def main() -> None:
    runs_dir = Path(sys.argv[1])
    wanted = sys.argv[2] if len(sys.argv) > 2 else ""
    rows = [
        run_row(p.parent)
        for p in sorted(runs_dir.glob("*/meta.json"))
        if wanted in p.parent.name
    ]
    for row in rows:
        print(json.dumps(row))
    columns = [
        "run",
        "outcome",
        "passed",
        "tests",
        "share",
        "passed_at_stops",
        "test_files_changed",
        "replies",
        "boundaries",
        "boundary_wait_s",
        "minutes",
        "peak_context",
        "context_now",
        "output_tokens",
        "cost",
        "summary_cost",
    ]
    print("\t".join(columns), file=sys.stderr)
    for row in rows:
        print("\t".join(str(row[c]) for c in columns), file=sys.stderr)


if __name__ == "__main__":
    main()
