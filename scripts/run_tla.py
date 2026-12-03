#!/usr/bin/env python3
"""
Deterministic TLA+ / TLC v1.7.4 model-checking runner for DentistryExplained.

Verifies:
1. Immutable pinned tla2tools-v1.7.4.jar SHA256 checksum.
2. Every *_Fixed.cfg passes with exit code 0 and ZERO dead actions under -coverage 1.
3. Every *_Buggy*.cfg fails with exit code 12 and violates its exact expected safety invariant.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

EXPECTED_JAR_NAME = "tla2tools-v1.7.4.jar"
EXPECTED_JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

REPO_ROOT = Path(__file__).resolve().parent.parent
TLA_DIR = REPO_ROOT / "formal" / "tla"


@dataclass(frozen=True)
class ModelCheckCase:
    spec: str
    cfg: str
    expect_pass: bool
    expected_violation: str | None = None
    expected_actions: int | None = None


CASES: tuple[ModelCheckCase, ...] = (
    # Spec 1: ArticleAutosaveAndPublish
    ModelCheckCase(
        spec="ArticleAutosaveAndPublish.tla",
        cfg="ArticleAutosaveAndPublish_Fixed.cfg",
        expect_pass=True,
        expected_actions=10,
    ),
    ModelCheckCase(
        spec="ArticleAutosaveAndPublish.tla",
        cfg="ArticleAutosaveAndPublish_BuggyStaleOverwrite.cfg",
        expect_pass=False,
        expected_violation="NoStaleContentRegression",
    ),
    ModelCheckCase(
        spec="ArticleAutosaveAndPublish.tla",
        cfg="ArticleAutosaveAndPublish_BuggyPublishedRevert.cfg",
        expect_pass=False,
        expected_violation="NoDirectPublishedToDraft",
    ),
    ModelCheckCase(
        spec="ArticleAutosaveAndPublish.tla",
        cfg="ArticleAutosaveAndPublish_BuggyArchivedEdit.cfg",
        expect_pass=False,
        expected_violation="ArchivedNeverMutatedByAutosave",
    ),
    # Spec 2: VerificationAndModerationWorkflow
    ModelCheckCase(
        spec="VerificationAndModerationWorkflow.tla",
        cfg="VerificationAndModerationWorkflow_Fixed.cfg",
        expect_pass=True,
        expected_actions=14,
    ),
    ModelCheckCase(
        spec="VerificationAndModerationWorkflow.tla",
        cfg="VerificationAndModerationWorkflow_BuggyRevokedReviewer.cfg",
        expect_pass=False,
        expected_violation="AuthorizedCommitRolesOnly",
    ),
    ModelCheckCase(
        spec="VerificationAndModerationWorkflow.tla",
        cfg="VerificationAndModerationWorkflow_BuggyDoubleVerifRace.cfg",
        expect_pass=False,
        expected_violation="SingleDecisionPerVerificationCycle",
    ),
    ModelCheckCase(
        spec="VerificationAndModerationWorkflow.tla",
        cfg="VerificationAndModerationWorkflow_BuggyDoubleModRace.cfg",
        expect_pass=False,
        expected_violation="SingleDecisionPerModerationItem",
    ),
)


def resolve_tla_jar() -> Path:
    candidates: list[Path] = []
    env_jar = os.environ.get("TLA2TOOLS_JAR")
    if env_jar:
        candidates.append(Path(env_jar))
    candidates.append(Path.home() / ".local" / "share" / "tla" / EXPECTED_JAR_NAME)
    candidates.append(Path("/usr/local/share/tla") / EXPECTED_JAR_NAME)

    for candidate in candidates:
        if candidate.is_file():
            return candidate

    searched = ", ".join(str(c) for c in candidates)
    raise FileNotFoundError(f"Could not locate {EXPECTED_JAR_NAME}. Searched: {searched}")


def verify_sha256(jar_path: Path) -> str:
    h = hashlib.sha256()
    with jar_path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    digest = h.hexdigest()
    if digest != EXPECTED_JAR_SHA256:
        raise RuntimeError(
            f"SHA256 mismatch for {jar_path}: expected {EXPECTED_JAR_SHA256}, got {digest}"
        )
    return digest


def parse_coverage_actions(output: str) -> tuple[list[tuple[str, int]], list[str]]:
    """
    Parse TLC -coverage output for top-level action counts.
    TLC v1.7.4 format:
      <ActionName line X, col Y to line A, col B of module M>: N:M
    where N is distinct states generated (or transitions) and M is total states generated.
    """
    actions: list[tuple[str, int]] = []
    dead_actions: list[str] = []

    in_coverage = False
    action_re = re.compile(
        r"^<([A-Za-z0-9_]+)\s+line\s+\d+,\s+col\s+\d+\s+to\s+line\s+\d+,\s+col\s+\d+\s+of\s+module\s+[^>]+>:\s+(\d+)(?::(\d+))?"
    )

    for raw_line in output.splitlines():
        line = raw_line.strip()
        if line.startswith("The coverage statistics at"):
            in_coverage = True
            continue
        if in_coverage and line.startswith("End of statistics."):
            break
        if not in_coverage:
            continue
        match = action_re.match(line)
        if match:
            action_name = match.group(1)
            first_count = int(match.group(2))
            second_count = int(match.group(3)) if match.group(3) is not None else first_count
            total = max(first_count, second_count)
            actions.append((action_name, total))
            if total == 0:
                dead_actions.append(action_name)

    return actions, dead_actions


def parse_state_counts(output: str) -> tuple[int | None, int | None]:
    m = re.search(
        r"(\d+)\s+states generated,\s+(\d+)\s+distinct states found",
        output,
    )
    if not m:
        return None, None
    return int(m.group(1)), int(m.group(2))


def run_case(jar_path: Path, case: ModelCheckCase) -> None:
    spec_path = TLA_DIR / case.spec
    cfg_path = TLA_DIR / case.cfg

    if not spec_path.is_file():
        raise FileNotFoundError(f"Missing TLA+ spec: {spec_path}")
    if not cfg_path.is_file():
        raise FileNotFoundError(f"Missing TLA+ cfg: {cfg_path}")

    metadir = tempfile.mkdtemp(prefix="tlc-meta-")
    try:
        cmd = [
            "java",
            "-XX:+UseParallelGC",
            "-cp",
            str(jar_path),
            "tlc2.TLC",
            "-workers",
            "auto",
            "-cleanup",
            "-metadir",
            metadir,
            "-config",
            str(cfg_path),
        ]
        if case.expect_pass:
            cmd.extend(["-coverage", "1"])
        cmd.append(str(spec_path))

        t0 = time.monotonic()
        proc = subprocess.run(
            cmd,
            cwd=str(TLA_DIR),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            check=False,
        )
        elapsed = time.monotonic() - t0
        output = proc.stdout
        generated, distinct = parse_state_counts(output)

        if case.expect_pass:
            if proc.returncode != 0:
                print(output, file=sys.stderr)
                raise RuntimeError(
                    f"[FAIL] {case.cfg}: expected rc=0, got rc={proc.returncode}"
                )
            actions, dead = parse_coverage_actions(output)
            if not actions:
                print(output, file=sys.stderr)
                raise RuntimeError(
                    f"[FAIL] {case.cfg}: failed to parse any coverage actions from TLC output"
                )
            if case.expected_actions is not None and len(actions) != case.expected_actions:
                print(output, file=sys.stderr)
                raise RuntimeError(
                    f"[FAIL] {case.cfg}: expected {case.expected_actions} actions in coverage, parsed {len(actions)}"
                )
            if dead:
                print(output, file=sys.stderr)
                raise RuntimeError(
                    f"[FAIL] {case.cfg}: detected dead actions with 0 executions: {dead}"
                )
            print(
                f"[PASS] {case.cfg}: rc=0, states={generated}/{distinct} distinct, "
                f"actions={len(actions)} (0 dead, 0 deadlocks), {elapsed:.2f}s"
            )
        else:
            if proc.returncode != 12:
                print(output, file=sys.stderr)
                raise RuntimeError(
                    f"[FAIL] {case.cfg}: expected rc=12 (invariant violation), got rc={proc.returncode}"
                )
            assert case.expected_violation is not None
            needle = f"Invariant {case.expected_violation} is violated."
            if needle not in output:
                print(output, file=sys.stderr)
                raise RuntimeError(
                    f"[FAIL] {case.cfg}: expected '{needle}' in TLC output"
                )
            print(
                f"[PASS] {case.cfg}: rc=12 (expected violation: {case.expected_violation}), "
                f"states={generated}/{distinct} distinct, {elapsed:.2f}s"
            )
    finally:
        shutil.rmtree(metadir, ignore_errors=True)


def main() -> int:
    jar_path = resolve_tla_jar()
    digest = verify_sha256(jar_path)
    print(f"[TLA+] Using {jar_path} (SHA256 verified: {digest[:16]}...)")

    t_all = time.monotonic()
    for case in CASES:
        run_case(jar_path, case)
    total_elapsed = time.monotonic() - t_all
    print(
        f"[TLA+] ALL {len(CASES)} model checks passed "
        f"({sum(1 for c in CASES if c.expect_pass)} Fixed + "
        f"{sum(1 for c in CASES if not c.expect_pass)} Buggy) in {total_elapsed:.2f}s."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
