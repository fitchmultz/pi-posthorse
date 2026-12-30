#!/usr/bin/env python3
"""Mark one ended run as not counting and move it aside, so that the run can be repeated under its name.

Usage: c0void.py MODEL_TAG RUN SUFFIX --why TEXT     (from the directory that holds c0runs/)
Renames c0runs/MODEL_TAG/RUN to RUN-SUFFIX and records {"why", "directory_renamed_from", "at"} as meta.void.
The tables leave void runs out and list them with the reason. Nothing is deleted.
"""

import argparse
import json
import sys
from datetime import UTC, datetime
from pathlib import Path

from table import run_lock, write_json_atomic


def validate_segment(name: str, value: str) -> str:
    if not value or "/" in value or "\\" in value or value == "." or ".." in value:
        sys.exit(f"Invalid {name}: {value!r}")
    return value


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("tag")
    parser.add_argument("run")
    parser.add_argument("suffix")
    parser.add_argument("--why", required=True)
    args = parser.parse_args()
    tag = validate_segment("MODEL_TAG", args.tag)
    run = validate_segment("RUN", args.run)
    suffix = validate_segment("SUFFIX", args.suffix)
    source = Path("c0runs") / tag / run
    target = source.with_name(f"{run}-{suffix}")
    with run_lock(source, busy_message=f"{run} is locked by another process"):
        meta_path = source / "meta.json"
        if not meta_path.is_file():
            sys.exit(f"{source} has no meta.json")
        meta = json.loads(meta_path.read_text())
        if "ended" not in meta:
            sys.exit(f"{run} has not ended")
        if "void" in meta:
            sys.exit(f"{run} is already void")
        if target.exists():
            sys.exit(f"{target} exists")
        meta["void"] = {
            "why": args.why,
            "directory_renamed_from": run,
            "at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%MZ"),
        }
        source.rename(target)
        try:
            write_json_atomic(target / "meta.json", meta)
        except BaseException:
            target.rename(source)
            raise
    print(f"{run} -> {target.name}")


if __name__ == "__main__":
    main()
