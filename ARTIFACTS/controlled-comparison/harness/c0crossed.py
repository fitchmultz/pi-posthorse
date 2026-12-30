#!/usr/bin/env python3
"""Sessions that reached a context boundary against sessions that did not, and the first quit after a boundary.

Usage: c0crossed.py RESULTS_DIR [--arms A,B] [--names stock,Posthorse]     (RESULTS_DIR: results/MODEL_TAG)

Reads runs.jsonl (c0table.py) and stops.jsonl (c0stops.py --json). Main runs that have ended and count.
Per side, for the sessions with one or more boundaries and for the sessions with none: how they ended, minutes of
agent time, tests passing at the end, times the agent quit unfinished. Then, for each session with a boundary, the
first quit that came after a boundary: minutes and replies since the last boundary before it.
"""

import argparse
import re
import statistics
from pathlib import Path

from table import Record, as_list, as_text, number, records, report_arms


def ending(row: Record) -> str:
    kinds = as_list(row["stop_kinds"])
    if "finished" in kinds:
        return "finished"
    if row.get("outcome") == "harness-error" or not kinds:
        return "harness error"
    if kinds[-1] == "wall-time":
        return "time limit"
    if kinds[-1] == "provider-error":
        return "provider error"
    return "nudges used up"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("results_dir")
    args, arms, names = report_arms(parser)
    main_run = re.compile(rf"^.+-({'|'.join(map(re.escape, arms))})-r\d+$")
    folder = Path(args.results_dir)
    rows = [
        row
        for row in records(folder / "runs.jsonl")
        if main_run.match(as_text(row["run"]))
        and not row.get("void")
        and row.get("outcome") not in (None, "running")
    ]
    stops = [
        stop
        for stop in records(folder / "stops.jsonl")
        if main_run.match(as_text(stop["run"])) and not stop["void"]
    ]
    for arm, name in zip(arms, names, strict=True):
        mine = [row for row in rows if row["arm"] == arm]
        print(f"## {name}: {len(mine)} sessions")
        for crossed, label in (
            (True, "with one or more boundaries"),
            (False, "with no boundary"),
        ):
            part = [row for row in mine if (number(row["boundaries"]) > 0) == crossed]
            if not part:
                print(f"{label}: 0 sessions")
                continue
            ends = [ending(row) for row in part]
            shares = [
                1.0
                if end == "finished"
                else min(1.0, number(row["passed"]) / reference)
                for row, end in zip(part, ends, strict=True)
                if (reference := number(row.get("reference_passed") or 0)) > 0
                and (end == "finished" or row.get("passed") is not None)
            ]
            share = f"{100 * statistics.mean(shares):.1f}%" if shares else "-"
            end_labels = ["finished", "time limit", "nudges used up"]
            end_labels.extend(
                extra
                for extra in ("provider error", "harness error")
                if ends.count(extra)
            )
            print(
                f"{label}: {len(part)} sessions; "
                + ", ".join(f"{end} {ends.count(end)}" for end in end_labels)
                + f"; minutes {statistics.mean(number(row['working_minutes']) for row in part):.1f}; tests passing at the end {share};"
                f" times the agent quit unfinished {sum(number(row['agent_stops']) for row in part)}"
            )
        ended = {as_text(row["run"]): ending(row) for row in mine}
        first: dict[str, Record] = {}
        for stop in sorted(
            stops, key=lambda stop: (as_text(stop["run"]), number(stop["stop"]))
        ):
            if (
                stop["arm"] == arm
                and as_text(stop["run"]) in ended
                and stop["kind"] == "agent"
                and number(stop["boundaries_before"]) >= 1
            ):
                first.setdefault(as_text(stop["run"]), stop)
        with_boundary = [
            as_text(row["run"]) for row in mine if number(row["boundaries"]) > 0
        ]
        print(
            f"first quit after a boundary: in {len(first)} of the {len(with_boundary)} sessions with a boundary"
        )
        for run, stop in sorted(first.items()):
            print(
                f"    {run:<30} stop {stop['stop']}, after boundary {stop['boundaries_before']}: {stop['minutes_since_boundary']} min, {stop['replies_since_boundary']} replies later"
            )
        never = [run for run in with_boundary if run not in first]
        if never:
            print(
                "no quit after a boundary: "
                + ", ".join(f"{run} ({ended[run]})" for run in sorted(never))
            )
        print()


if __name__ == "__main__":
    main()
