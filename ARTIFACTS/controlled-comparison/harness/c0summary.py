#!/usr/bin/env python3
"""Side-by-side summary of the long-task comparison.

Usage: c0table.py RUNS_DIR 2>/dev/null | c0summary.py [--json] [--arms A,B] [--names stock,Posthorse] [--once]
Reads the per-run rows of c0table.py on stdin. Uses only runs named LIB-ARM-rN (no label) that have ended.
Default sides: A = official Pi with its own compaction, B = the same Pi with Posthorse. Differences are second minus first.

Definitions
- finished: a stop where the suite had no failing test (see c0table.stop_kind).
- own stop: a stop that is not a provider error. The first own stop is where the agent first ended its turn.
- quit: an own stop with failing tests left, before the time limit.
- share: tests passing / tests the reference implementation passes; 1.0 when finished.
- Minutes, tokens and cost of a run count until it finished, or until it ended when it did not finish.
  Tokens and cost include the child agents a run started; replies and context boundaries are the session's own,
  those of child agents have their own lines.
- Every library counts the same: values are averaged over the repetitions of a library, then over libraries.
- --once: where a run has a grade with every test run once (c0once.py; networkx, whose Commit0 command runs
  every test twice in one process and keeps the second result), that grade replaces the official one.
"""

import argparse
import json
import random
import re
import statistics
import sys
from collections.abc import Callable, Sequence

from table import Record, as_list, as_record, as_text, number, parse_record, report_arms

type Pair = tuple[str, int, float, float]

NAME = re.compile(r"^(?P<lib>.+)-(?P<arm>[A-Za-z0-9]+)-r(?P<rep>\d+)$")


def share(passed: object, row: Record, finished: bool) -> float | None:
    reference = number(row.get("reference_passed") or 0)
    if reference <= 0:
        return None
    if finished:
        return 1.0
    if passed is None:
        return None
    return min(1.0, number(passed) / reference)


def _once_kind(
    kind: object, passed_once: object, passed_official: object, reference: float
) -> object:
    if reference > 0 and number(passed_once) >= reference:
        return "finished"
    if (
        kind == "finished"
        and reference > 0
        and passed_official is not None
        and number(passed_once) < number(passed_official)
    ):
        return "agent"
    return kind


def enrich(row: Record, once_requested: bool) -> Record:
    kinds = as_list(row["stop_kinds"])
    once = as_list(row.get("passed_once_at_stops") or [])
    row = row.copy()
    row["graded_once"] = (
        once_requested and bool(once) and len(once) == len(kinds) and None not in once
    )
    effective_kinds = list(kinds)
    official_finished_at = next(
        (i for i, kind in enumerate(kinds) if kind == "finished"), None
    )
    own_at = next(
        (i for i, kind in enumerate(effective_kinds) if kind != "provider-error"),
        None,
    )
    if row["graded_once"]:
        reference = number(row.get("reference_passed") or 0)
        official_stops = as_list(row.get("passed_at_stops") or [])
        if len(official_stops) != len(once):
            official_stops = [None] * len(once)
        effective_kinds = [
            _once_kind(kind, passed_once, passed_official, reference)
            for kind, passed_once, passed_official in zip(
                kinds, once, official_stops, strict=True
            )
        ]
        own_at = next(
            (i for i, kind in enumerate(effective_kinds) if kind != "provider-error"),
            None,
        )
        row.update(
            stop_kinds=effective_kinds,
            agent_stops=effective_kinds.count("agent"),
            provider_error_stops=effective_kinds.count("provider-error"),
            first_own_stop_kind=None if own_at is None else effective_kinds[own_at],
            passed=once[-1],
            passed_at_first_own_stop=None if own_at is None else once[own_at],
        )
    finished_first = row["first_own_stop_kind"] == "finished"
    effective_finished_at = next(
        (i for i, kind in enumerate(effective_kinds) if kind == "finished"), None
    )
    finished = effective_finished_at is not None
    minutes_to_finish = row.get("minutes_to_finish")
    spent_raw = row.get("spent_to_finish")
    if row["graded_once"] and effective_finished_at != official_finished_at:
        if effective_finished_at is None:
            minutes_to_finish = None
            spent_raw = None
        else:
            working_stops = as_list(row.get("working_minutes_at_stops") or [])
            wall_stops = as_list(row.get("minutes_at_stops") or [])
            spent_stops = as_list(row.get("spent_at_stops") or [])
            if (
                effective_finished_at < len(working_stops)
                and working_stops[effective_finished_at] is not None
            ):
                minutes_to_finish = working_stops[effective_finished_at]
            elif (
                effective_finished_at == own_at
                and row.get("minutes_to_first_own_stop") is not None
            ):
                minutes_to_finish = row["minutes_to_first_own_stop"]
            elif (
                effective_finished_at < len(wall_stops)
                and wall_stops[effective_finished_at] is not None
            ):
                minutes_to_finish = wall_stops[effective_finished_at]
            elif effective_finished_at == len(effective_kinds) - 1:
                minutes_to_finish = row["working_minutes"]
            else:
                minutes_to_finish = None

            if (
                effective_finished_at < len(spent_stops)
                and spent_stops[effective_finished_at] is not None
            ):
                spent_raw = spent_stops[effective_finished_at]
            elif effective_finished_at == len(effective_kinds) - 1:
                spent_raw = {
                    "cost": row["cost"],
                    "output_tokens": row["output_tokens"],
                    "uncached_input_tokens": row["uncached_input_tokens"],
                    "cache_read_tokens": row["cache_read_tokens"],
                }
            else:
                spent_raw = None
        row["minutes_to_finish"] = minutes_to_finish
        row["spent_to_finish"] = spent_raw
    spent = as_record(spent_raw) if spent_raw is not None else {}
    finished_at_end = (
        effective_finished_at is not None
        and effective_finished_at == len(effective_kinds) - 1
    )
    return {
        **row,
        "finished": finished,
        "finished_first": finished_first,
        "quit": number(row["agent_stops"]) > 0,
        "share_first": share(row["passed_at_first_own_stop"], row, finished_first),
        "share_end": share(row["passed"], row, finished),
        "cost_to_finish": spent.get("cost"),
        "output_to_finish": spent.get("output_tokens"),
        # What the run used until it finished, or until it ended unfinished. The harness sends "Continue." to a
        # finished run when one expected failure keeps it below the reference count; that work is not counted.
        "minutes_used": minutes_to_finish if finished else row["working_minutes"],
        "cost_used": (
            spent["cost"]
            if "cost" in spent
            else (row["cost"] if finished_at_end else None)
        )
        if finished
        else row["cost"],
        "output_used": (
            spent["output_tokens"]
            if "output_tokens" in spent
            else (row["output_tokens"] if finished_at_end else None)
        )
        if finished
        else row["output_tokens"],
        "fresh_input_used": (
            spent["uncached_input_tokens"]
            if "uncached_input_tokens" in spent
            else (row["uncached_input_tokens"] if finished_at_end else None)
        )
        if finished
        else row["uncached_input_tokens"],
        "cached_input_used": (
            spent["cache_read_tokens"]
            if "cache_read_tokens" in spent
            else (row["cache_read_tokens"] if finished_at_end else None)
        )
        if finished
        else row["cache_read_tokens"],
    }


def mean(values: Sequence[object]) -> float | None:
    present = [number(v) for v in values if v is not None]
    return None if not present else sum(present) / len(present)


def by_library(
    rows: list[Record], arm: str, key: str
) -> tuple[dict[str, float | None], float | None]:
    """Mean over libraries of the mean over a library's repetitions."""
    libs = sorted({as_text(r["lib"]) for r in rows})
    per_lib = {
        lib: mean(
            [r[key] for r in rows if as_text(r["lib"]) == lib and r["arm"] == arm]
        )
        for lib in libs
    }
    return per_lib, mean(list(per_lib.values()))


def paired(rows: list[Record], key: str, first: str, second: str) -> list[Pair]:
    """(library, repetition) pairs that have the value on both sides."""
    index: dict[tuple[str, int, str], Record] = {}
    for r in rows:
        k = (as_text(r["lib"]), int(number(r["rep"])), as_text(r["arm"]))
        if k in index:
            raise ValueError(f"Duplicate run for {k[0]}-{k[2]}-r{k[1]}")
        index[k] = r
    out: list[Pair] = []
    for (lib, rep, arm), row in sorted(index.items()):
        other = index.get((lib, rep, second))
        if (
            arm == first
            and other is not None
            and row[key] is not None
            and other[key] is not None
        ):
            out.append((lib, rep, number(row[key]), number(other[key])))
    return out


def bootstrap_difference(
    pairs: list[Pair], draws: int = 10000, seed: int = 140
) -> tuple[float, float, float, int] | None:
    """95% interval of the mean B minus A difference, resampling whole libraries (each library counts once)."""
    by_lib: dict[str, list[float]] = {}
    for lib, _rep, a, b in pairs:
        by_lib.setdefault(lib, []).append(b - a)
    lib_means = [sum(v) / len(v) for v in by_lib.values()]
    if len(lib_means) < 2:
        return None
    rng = random.Random(seed)
    samples = sorted(
        sum(rng.choices(lib_means, k=len(lib_means))) / len(lib_means)
        for _ in range(draws)
    )
    return (
        sum(lib_means) / len(lib_means),
        samples[int(0.025 * draws)],
        samples[int(0.975 * draws) - 1],
        len(lib_means),
    )


def fmt(value: float | None, digits: int = 1, unit: str = "") -> str:
    return "-" if value is None else f"{value:.{digits}f}{unit}"


def pct(value: float | None) -> str:
    return "-" if value is None else f"{100 * value:.1f}%"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--json", action="store_true")
    args, arms, names = report_arms(parser)
    if len(arms) != 2 or not all(arms) or arms[0] == arms[1]:
        parser.error("--arms must specify two distinct arms")
    first, second = arms
    first_name, second_name = names
    rows = []
    running = 0
    void = []
    for line in sys.stdin:
        if not line.strip():
            continue
        row = parse_record(line)
        name = NAME.match(as_text(row["run"]))
        if not name or name["arm"] not in (first, second):
            continue
        if row.get(
            "void"
        ):  # a run that does not count (a harness fault, a broken rule); its repeat has the same name
            void.append(row)
            continue
        if row["outcome"] == "running":
            running += 1
            continue
        rows.append(enrich(row, args.once))
    if args.json:
        for row in rows:
            print(json.dumps(row))
        return
    libs = sorted({as_text(r["lib"]) for r in rows})
    print(
        f"Runs ended: {len(rows)} ({first_name} {sum(r['arm'] == first for r in rows)}, {second_name} {sum(r['arm'] == second for r in rows)}); still running: {running}"
    )
    for row in void:
        print(
            f"Not counted: {row['run']} ({first_name if row['arm'] == first else second_name}): {row['void']}"
        )
    if args.once:
        graded_once = [r for r in rows if r["graded_once"]]
        print(
            f"Graded with every test run once: {len(graded_once)} runs ({', '.join(sorted({as_text(r['lib']) for r in graded_once})) or 'none'}); the other runs have the official grade, which runs each test once"
        )
    print()
    print("## Per side (every library counts the same)")
    lines = [
        (
            "Finished within the limit",
            lambda arm: (
                f"{sum(bool(r['finished']) for r in rows if r['arm'] == arm)} of {sum(r['arm'] == arm for r in rows)}"
            ),
        ),
        (
            "Finished without a 'Continue.'",
            lambda arm: (
                f"{sum(bool(r['finished_first']) for r in rows if r['arm'] == arm)} of {sum(r['arm'] == arm for r in rows)}"
            ),
        ),
        (
            "Runs where the agent quit unfinished",
            lambda arm: (
                f"{sum(bool(r['quit']) for r in rows if r['arm'] == arm)} of {sum(r['arm'] == arm for r in rows)}"
            ),
        ),
        (
            "Times the agent quit unfinished",
            lambda arm: str(
                sum(number(r["agent_stops"]) for r in rows if r["arm"] == arm)
            ),
        ),
        (
            "Turns ended by a provider error",
            lambda arm: str(
                sum(number(r["provider_error_stops"]) for r in rows if r["arm"] == arm)
            ),
        ),
        (
            "Tests passing when the agent first stopped",
            lambda arm: pct(by_library(rows, arm, "share_first")[1]),
        ),
        (
            "Minutes until the agent first stopped",
            lambda arm: fmt(by_library(rows, arm, "minutes_to_first_own_stop")[1]),
        ),
        (
            "Tests passing at the end",
            lambda arm: pct(by_library(rows, arm, "share_end")[1]),
        ),
        (
            "Minutes per run, to finish or to the end",
            lambda arm: fmt(by_library(rows, arm, "minutes_used")[1]),
        ),
        ("Replies per run", lambda arm: fmt(by_library(rows, arm, "replies")[1], 0)),
        *(
            [
                (
                    "Child agents started per run",
                    lambda arm: fmt(by_library(rows, arm, "child_agents")[1]),
                ),
                (
                    "Replies of child agents per run",
                    lambda arm: fmt(by_library(rows, arm, "child_replies")[1], 0),
                ),
                (
                    "Context boundaries in child agents per run",
                    lambda arm: fmt(by_library(rows, arm, "child_boundaries")[1]),
                ),
            ]
            if any(r.get("child_agents") for r in rows)
            else []
        ),
        (
            "Context boundaries per run",
            lambda arm: fmt(by_library(rows, arm, "boundaries")[1]),
        ),
        (
            "Seconds blocked at boundaries per run",
            lambda arm: fmt(by_library(rows, arm, "boundary_wait_s")[1]),
        ),
        (
            "Output tokens per run",
            lambda arm: fmt(by_library(rows, arm, "output_used")[1], 0),
        ),
        (
            "Fresh input tokens per run",
            lambda arm: fmt(by_library(rows, arm, "fresh_input_used")[1], 0),
        ),
        (
            "Cached input tokens per run",
            lambda arm: fmt(by_library(rows, arm, "cached_input_used")[1], 0),
        ),
        (
            "List-price cost per run",
            lambda arm: fmt(by_library(rows, arm, "cost_used")[1], 2, " USD"),
        ),
        (
            "  of which summary requests",
            lambda arm: fmt(by_library(rows, arm, "summary_cost")[1], 2, " USD"),
        ),
        (
            "List-price cost billed, all runs",
            lambda arm: fmt(
                sum(number(r["cost"]) for r in rows if r["arm"] == arm), 2, " USD"
            ),
        ),
    ]
    print(f"{'':44}{first_name:>24}{second_name:>24}")
    for label, value in lines:
        print(f"{label:44}{value(first):>24}{value(second):>24}")
    print()
    print(
        "## Runs that finished on both sides of a pair (same library, same repetition)"
    )
    for key, label, digits, unit in (
        ("minutes_to_finish", "Minutes to finish", 1, ""),
        ("cost_to_finish", "List-price cost to finish", 2, " USD"),
        ("output_to_finish", "Output tokens to finish", 0, ""),
    ):
        pairs = paired([r for r in rows if r["finished"]], key, first, second)
        if not pairs:
            print(f"{label}: no pair finished on both sides")
            continue
        a, b = [p[2] for p in pairs], [p[3] for p in pairs]
        faster = sum(y < x for x, y in zip(a, b, strict=True))
        print(
            f"{label}: {len(pairs)} pairs. {first_name} mean {fmt(mean(a), digits, unit)}, median {fmt(statistics.median(a), digits, unit)}; "
            f"{second_name} mean {fmt(mean(b), digits, unit)}, median {fmt(statistics.median(b), digits, unit)}; {second_name} lower in {faster} of {len(pairs)}"
        )
    print()
    print(f"## Difference, {second_name} minus {first_name}, over pairs")
    for key, label, scale, unit in (
        ("share_first", "Tests passing when the agent first stopped", 100, " points"),
        ("share_end", "Tests passing at the end", 100, " points"),
        ("minutes_used", "Minutes, to finish or to the end", 1, " min"),
        ("cost_used", "List-price cost", 1, " USD"),
    ):
        pairs = paired(rows, key, first, second)
        result = bootstrap_difference(pairs)
        higher = sum(b > a for _l, _r, a, b in pairs)
        lower = sum(b < a for _l, _r, a, b in pairs)
        if result is None:
            print(f"{label}: {len(pairs)} pairs, too few libraries for an interval")
            continue
        centre, low, high, count = result
        print(
            f"{label}: {scale * centre:+.1f}{unit} (95% interval {scale * low:+.1f} to {scale * high:+.1f}; {count} libraries, {len(pairs)} pairs; "
            f"{second_name} higher in {higher}, lower in {lower}, equal in {len(pairs) - higher - lower})"
        )
    print()
    print(
        f"## Per library (mean of the repetitions that ended): {first_name} | {second_name}"
    )
    print(
        f"{'library':24}{'runs':>8}{'finished':>10}{'quit':>8}{'first stop':>18}{'at min':>14}{'end':>18}{'min':>14}{'USD':>14}{'bound.':>10}{'wait s':>12}"
    )
    for lib in libs:
        cells = [
            "|".join(
                str(
                    sum(
                        bool(r[key])
                        for r in rows
                        if as_text(r["lib"]) == lib and r["arm"] == arm
                    )
                )
                for arm in (first, second)
            )
            for key in ("finished", "quit")
        ]

        def both(key: str, show: Callable[[float | None], str], lib: str = lib) -> str:
            return "|".join(
                show(
                    mean(
                        [
                            r[key]
                            for r in rows
                            if as_text(r["lib"]) == lib and r["arm"] == arm
                        ]
                    )
                )
                for arm in (first, second)
            )

        count = "|".join(
            str(sum(as_text(r["lib"]) == lib and r["arm"] == arm for r in rows))
            for arm in (first, second)
        )
        print(
            f"{lib:24}{count:>8}{cells[0]:>10}{cells[1]:>8}{both('share_first', pct):>18}{both('minutes_to_first_own_stop', fmt):>14}"
            f"{both('share_end', pct):>18}{both('minutes_used', fmt):>14}{both('cost_used', lambda v: fmt(v, 2)):>14}{both('boundaries', fmt):>10}{both('boundary_wait_s', lambda v: fmt(v, 0)):>12}"
        )


if __name__ == "__main__":
    main()
