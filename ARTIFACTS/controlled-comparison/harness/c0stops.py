#!/usr/bin/env python3
"""The agent's last message at every stop of every run, for a human to read.

Usage: c0stops.py RUNS_DIR [RUN_NAME_SUBSTRING] [--chars N] [--json]
One line per stop: run, stop number, kind (c0table.stop_kind), minute, tests passing, boundaries before it, then the text.
With --json: one JSON object per stop with the whole text (input of stoplabels.py).
"""

import argparse
import json
from datetime import timedelta
from pathlib import Path

from c0table import stop_kind
from table import (
    as_record,
    as_text,
    content,
    is_record,
    journal_entries,
    number,
    parse_time,
)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("runs_dir", type=Path)
    parser.add_argument("wanted", nargs="?", default="")
    parser.add_argument("--chars", type=int, default=500)
    parser.add_argument("--json", action="store_true", dest="as_json")
    args = parser.parse_intermixed_args()
    if args.chars < 0:
        parser.error("--chars must be non-negative")
    runs_dir: Path = args.runs_dir
    wanted: str = args.wanted
    chars: int = args.chars
    as_json: bool = args.as_json
    for meta_path in sorted(runs_dir.glob("*/meta.json")):
        run_dir = meta_path.parent
        if wanted not in run_dir.name:
            continue
        meta = json.loads(meta_path.read_text())
        entries = journal_entries(run_dir)
        boundaries = [
            parse_time(e["timestamp"])
            for e in entries
            if e.get("type") == "compaction" and e.get("timestamp") is not None
        ]
        replies = [
            e
            for e in entries
            if e.get("type") == "message"
            and e.get("timestamp") is not None
            and is_record(e.get("message"))
            and as_record(e["message"]).get("role") == "assistant"
        ]
        for stop in meta.get("stops") or []:
            if not stop.get("ended"):
                continue
            stop_end = parse_time(stop["ended"])
            # The harness stamps the end in whole seconds; the last reply can carry the same second with milliseconds.
            reply_end = stop_end + timedelta(seconds=1)
            before = [r for r in replies if parse_time(r["timestamp"]) <= reply_end]
            text = ""
            if before:
                last_msg = as_record(before[-1]["message"])
                if isinstance(last_msg.get("content"), list):
                    text = " ".join(
                        as_text(part.get("text", ""))
                        for part in content(before[-1])
                        if part.get("type") == "text"
                    )
            minute = max(
                0.0, (stop_end - parse_time(meta["started"])).total_seconds() / 60
            )
            # Since the last boundary, or since the start: replies, and minutes of agent time (grading between invocations left out).
            last = max(
                [b for b in boundaries if b <= stop_end],
                default=parse_time(meta["started"]),
            )
            replies_since = sum(
                last < parse_time(r["timestamp"]) <= reply_end for r in replies
            )
            stop_index = number(stop["index"])
            agent_seconds = sum(
                max(
                    0.0,
                    (
                        min(stop_end, parse_time(other["ended"]))
                        - max(last, parse_time(other["started"]))
                    ).total_seconds(),
                )
                for other in meta["stops"]
                if other.get("ended")
                and other.get("started")
                and number(other["index"]) <= stop_index
            )
            boundaries_before = sum(b <= stop_end for b in boundaries)
            if as_json:
                print(
                    json.dumps(
                        {
                            "run": meta["run"],
                            "arm": meta["arm"],
                            "lib": meta["lib"],
                            "void": bool(meta.get("void")),
                            "stop": stop["index"],
                            "kind": stop_kind(run_dir, meta, stop),
                            "minute": round(minute, 1),
                            "passed": stop.get("passed"),
                            "reference_passed": meta.get("reference_passed"),
                            "boundaries_before": boundaries_before,
                            "text": text,
                            "replies_since_boundary": replies_since,
                            "minutes_since_boundary": round(agent_seconds / 60, 1),
                        }
                    )
                )
                continue
            print(
                f"{meta['run']}{' VOID' if meta.get('void') else ''} | stop {stop['index']} | {stop_kind(run_dir, meta, stop)} | min {minute:.0f} | "
                f"{stop.get('passed')} of {meta.get('reference_passed')} | boundaries before {boundaries_before} | "
                + text[:chars].replace("\n", " ")
            )


if __name__ == "__main__":
    main()
