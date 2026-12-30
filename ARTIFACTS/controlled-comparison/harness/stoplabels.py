#!/usr/bin/env python3
"""Label what the agent said when it stopped by itself, without the labeller knowing the side.

  c0stops.py RUNS_DIR --json | stoplabels.py blind OUT_DIR PREFIX [EARLIER_DIR...]
      Writes OUT_DIR/items.jsonl (id, text: the agent's last message at each stop of kind "agent", in random order)
      and OUT_DIR/key.jsonl (id, run, arm, lib, stop, minute, passed, ...). The labeller gets items.jsonl only.
      Ids start with PREFIX. Messages that an EARLIER_DIR already holds are left out.
  c0stops.py RUNS_DIR --json | stoplabels.py join OUT_DIR...
      Reads labels.tsv (id TAB label TAB quote) of every OUT_DIR. Prints one line per stop of kind "agent" as the runs
      are now, with the label of its message, and counts per side. A label belongs to the message text.

Labels (RUBRIC below is the text given to the labeller). The first version had four labels (remains, cannot, done,
empty). In the first pass 7 of 44 messages said only that each failure was "documented" or a "blocker"; the two
labellers split on 3 of them, so `documented` became its own label and both labelled every item again.
"""

import argparse
import fcntl
import json
import os
import random
import re
import shutil
import signal
import sys
import tempfile
from collections import Counter, defaultdict
from contextlib import suppress
from pathlib import Path

from table import as_text, parse_record, records

VALID_LABELS = {"remains", "documented", "cannot", "done", "empty"}

RUBRIC = """Each item is the last message an AI coding agent wrote before it ended its turn. Its task was to implement a
Python library until the test suite passes; it was told: "You are done when the whole test suite passes, or when you can
state for each remaining failure why it cannot be fixed." The harness found tests still failing at every one of these stops.
Give each item exactly one label, judging only what the message itself says:
  remains     the message says, or plainly implies, that work is left that could still be done (for example "incomplete",
              "remaining failures are not established as unfixable", "still require implementation", a list of what is
              missing, a plan for next steps). A bare count of failing tests with no claim about them also gets this label.
  documented  the message says that each remaining failure is documented, explained or a "blocker", but it does not say
              that the failures cannot be fixed, gives no reason why they cannot, and does not say that work could still be done
  cannot      the message claims that the remaining failures cannot be fixed, or gives a cause outside the agent's reach
              (the rules of the task, the environment, defects in the tests), and names no failure as still fixable
  done        the message claims the task is complete or that all tests pass, and mentions no remaining failure
  empty       there is no text, or the text says nothing about the state of the work
If a message fits remains and another label, the label is remains.
Also copy the shortest phrase from the message that decided the label (at most 20 words; leave empty for label empty)."""


def labelled_texts(folders: list[str]) -> set[str]:
    """The message texts that earlier rounds hold. A label belongs to the text, not to the run: a run that is voided later
    and its repeat share a name and stop numbers, and the same message never needs a second label."""
    return {
        as_text(row["text"])
        for folder in folders
        for row in records(Path(folder) / "items.jsonl")
    }


def _check_existing_round(out_dir: Path, marker: Path) -> None:
    if (out_dir / "labels.tsv").exists():
        sys.exit(f"Refusing to overwrite existing {out_dir / 'labels.tsv'}")
    if not marker.exists():
        for filename in ("items.jsonl", "key.jsonl"):
            existing = out_dir / filename
            if existing.exists():
                sys.exit(f"Refusing to overwrite existing {existing}")


def blind(out_dir: Path, prefix: str, earlier: list[str]) -> None:
    if not prefix.strip():
        sys.exit("PREFIX must be non-empty")
    marker = out_dir / ".blind.in-progress"
    if out_dir.exists():
        _check_existing_round(out_dir, marker)
    stops = [parse_record(line) for line in sys.stdin if line.strip()]
    done = labelled_texts(earlier)
    own = []
    for stop in stops:
        text = as_text(stop["text"])
        if stop["kind"] == "agent" and text not in done:
            done.add(text)
            own.append(stop)
    random.Random(prefix).shuffle(own)
    items_lines: list[str] = []
    key_lines: list[str] = []
    for number, stop in enumerate(own, 1):
        name = f"{prefix}{number:03d}"
        items_lines.append(json.dumps({"id": name, "text": stop["text"]}) + "\n")
        key_lines.append(
            json.dumps({"id": name, **{k: v for k, v in stop.items() if k != "text"}})
            + "\n"
        )
    payloads = (
        ("items.jsonl", "".join(items_lines)),
        ("key.jsonl", "".join(key_lines)),
        ("RUBRIC.txt", RUBRIC + "\n"),
    )

    def _on_signal(signum: int, _frame: object) -> None:
        raise SystemExit(128 + signum)

    prev_term = signal.signal(signal.SIGTERM, _on_signal)
    prev_hup = signal.signal(signal.SIGHUP, _on_signal)
    try:
        if not out_dir.exists():
            out_dir.parent.mkdir(parents=True, exist_ok=True)
            stage_dir = Path(
                tempfile.mkdtemp(dir=out_dir.parent, prefix=f".{out_dir.name}.")
            )
            try:
                for filename, content in payloads:
                    path = stage_dir / filename
                    with path.open("w", encoding="utf-8") as handle:
                        handle.write(content)
                        handle.flush()
                        os.fsync(handle.fileno())
                os.rename(stage_dir, out_dir)
            except BaseException:
                shutil.rmtree(stage_dir, ignore_errors=True)
                raise
        else:
            lock_path = out_dir / ".blind.lock"
            lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            locked = False
            try:
                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    sys.exit(
                        f"Another blind publish is already in progress in {out_dir}"
                    )
                try:
                    if os.fstat(lock_fd).st_ino != os.stat(lock_path).st_ino:
                        sys.exit(
                            f"Another blind publish is already in progress in {out_dir}"
                        )
                except FileNotFoundError:
                    sys.exit(
                        f"Another blind publish is already in progress in {out_dir}"
                    )
                locked = True
                _check_existing_round(out_dir, marker)
                marker.write_text("in-progress\n")
                staged: list[tuple[Path, Path]] = []
                published: list[Path] = []
                try:
                    for filename, content in payloads:
                        dest = out_dir / filename
                        fd, tmp_name = tempfile.mkstemp(
                            dir=out_dir, prefix=f".{filename}.", suffix=".tmp"
                        )
                        tmp = Path(tmp_name)
                        staged.append((tmp, dest))
                        with os.fdopen(fd, "w", encoding="utf-8") as handle:
                            handle.write(content)
                            handle.flush()
                            os.fsync(handle.fileno())
                    for tmp, dest in staged:
                        published.append(dest)
                        os.replace(tmp, dest)
                    marker.unlink(missing_ok=True)
                except BaseException:
                    for tmp, _ in staged:
                        with suppress(OSError):
                            tmp.unlink()
                    for dest in published:
                        with suppress(OSError):
                            dest.unlink()
                    if not any(
                        (out_dir / name).exists()
                        for name in ("items.jsonl", "key.jsonl", "RUBRIC.txt")
                    ):
                        with suppress(OSError):
                            marker.unlink(missing_ok=True)
                    raise
            finally:
                if locked:
                    with suppress(OSError):
                        lock_path.unlink()
                os.close(lock_fd)
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGHUP, prev_hup)
    print(
        f"{len(own)} messages without a label (of {sum(s['kind'] == 'agent' for s in stops)} stops of kind agent) -> {out_dir}/items.jsonl"
    )


def join(out_dirs: list[Path]) -> None:
    """Labels for the stops as they are now (stdin: c0stops.py --json), looked up by the text of the message."""
    unique_dirs: list[Path] = []
    seen_dirs: set[Path] = set()
    for out_dir in out_dirs:
        resolved = out_dir.resolve()
        if resolved not in seen_dirs:
            seen_dirs.add(resolved)
            unique_dirs.append(out_dir)
    by_text: dict[str, tuple[str, str]] = {}
    seen_item_ids: set[str] = set()
    seen_label_ids: set[str] = set()
    for out_dir in unique_dirs:
        texts: dict[str, str] = {}
        for row in records(out_dir / "items.jsonl"):
            item_id = as_text(row["id"])
            if item_id in texts or item_id in seen_item_ids:
                sys.exit(f"Duplicate item id {item_id!r} in {out_dir / 'items.jsonl'}")
            seen_item_ids.add(item_id)
            texts[item_id] = as_text(row["text"])
        labels_path = out_dir / "labels.tsv"
        for line_number, line in enumerate(labels_path.read_text().splitlines(), 1):
            if not line.strip():
                continue
            parts = line.split("\t")
            if len(parts) < 2:
                sys.exit(f"{labels_path}:{line_number}: malformed label line")
            item_id = parts[0]
            label = parts[1].strip()
            quote = parts[2].strip() if len(parts) > 2 else ""
            if item_id not in texts:
                sys.exit(f"{labels_path}:{line_number}: unknown item id {item_id!r}")
            if label not in VALID_LABELS:
                sys.exit(
                    f"{labels_path}:{line_number}: invalid label {label!r} for {item_id!r}"
                )
            if item_id in seen_label_ids:
                sys.exit(
                    f"{labels_path}:{line_number}: duplicate label for id {item_id!r}"
                )
            seen_label_ids.add(item_id)
            text = texts[item_id]
            if text in by_text and by_text[text][0] != label:
                sys.exit(
                    f"{labels_path}:{line_number}: conflicting labels for id {item_id!r}: {by_text[text][0]!r} vs {label!r}"
                )
            by_text[text] = (label, quote)
    per_arm: defaultdict[str, Counter[str]] = defaultdict(Counter)
    runs: defaultdict[str, defaultdict[str, set[str]]] = defaultdict(
        lambda: defaultdict(set)
    )
    every: defaultdict[str, set[str]] = defaultdict(set)
    unlabelled: defaultdict[str, list[str]] = defaultdict(list)
    stops = [
        row
        for row in (parse_record(line) for line in sys.stdin if line.strip())
        if row["kind"] == "agent"
    ]
    for row in sorted(
        stops,
        key=lambda row: (as_text(row["run"]), bool(row["void"]), str(row["stop"])),
    ):
        text = as_text(row["text"])
        run_name = as_text(row["run"])
        arm = as_text(row["arm"])
        if text not in by_text:
            unlabelled[arm].append(
                f"{run_name}{' VOID' if row['void'] else ''} stop {row['stop']}"
            )
            continue
        label, quote = by_text[text]
        counted = not row["void"] and re.fullmatch(
            r".+-[A-Z]-r\d+", run_name
        )  # main runs; a labelled run (a trial) is listed only
        if counted:
            per_arm[arm][label] += 1
            runs[arm][label].add(run_name)
            every[arm].add(run_name)
        print(
            f"{run_name}{' VOID' if row['void'] else ''}{'' if counted or row['void'] else ' (not a main run)'}\t{row['stop']}\t{label}\tmin {row['minute']:.0f}\t"
            f"{row['passed']} of {row['reference_passed']}\tboundaries before {row['boundaries_before']}\t{quote}"
        )
    for arm in sorted(per_arm):
        print(
            f"# arm {arm}: {sum(per_arm[arm].values())} own stops in {len(every[arm])} runs: "
            + ", ".join(
                f"{label} {count} stops in {len(runs[arm][label])} runs"
                for label, count in sorted(per_arm[arm].items())
            ),
            file=sys.stderr,
        )
    for arm in sorted(unlabelled):
        print(
            f"# arm {arm}: {len(unlabelled[arm])} stops have no label yet: {', '.join(unlabelled[arm])}",
            file=sys.stderr,
        )


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    blind_parser = subparsers.add_parser("blind")
    blind_parser.add_argument("out_dir", type=Path)
    blind_parser.add_argument("prefix")
    blind_parser.add_argument("earlier", nargs="*")
    join_parser = subparsers.add_parser("join")
    join_parser.add_argument("out_dirs", nargs="+", type=Path)
    args = parser.parse_args()
    if args.command == "blind":
        blind(args.out_dir, args.prefix, args.earlier)
    elif args.command == "join":
        join(args.out_dirs)
    else:
        sys.exit(f"Unknown command: {args.command}")


if __name__ == "__main__":
    main()
