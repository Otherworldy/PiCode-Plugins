#!/usr/bin/env python3
"""Build a deterministic plugin ZIP from an explicit runtime allowlist.

Determinism: fixed DOS timestamp (1980-01-01), sorted entry order, STORE (no
compression), Unix 0644 attributes. Two runs over the same sources produce the
same bytes, so the sha256 next to the archive is meaningful.

The archive is what `picode plugins install-local <path>` (or the Desktop "install
from local" picker) imports directly. Tests, fixtures and the unpacked analysis
tree are deliberately excluded: only what the host executes ships.

Usage: python scripts/pack.py [--out <dir>]
"""

import argparse
import hashlib
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST_ENTRY = ".picode-plugin/plugin.json"
FIXED_TIME = (1980, 1, 1, 0, 0, 0)
ENTRIES = (
    ".picode-plugin/plugin.json",
    "README.md",
    "SPEC.md",
    "package.json",
    "extensions/orchestrator.mjs",
    "runner/model-menu.mjs",
    "src/config.mjs",
    "src/policy.mjs",
    "src/protocol.mjs",
    "src/runtime-api.mjs",
    "src/runtime.mjs",
    "src/store.mjs",
    "src/workflow.mjs",
)


def build(target: Path) -> str:
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_STORED) as archive:
        for name in sorted(ENTRIES):
            data = (ROOT / name).read_bytes()
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_STORED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    return hashlib.sha256(target.read_bytes()).hexdigest()


def read_version() -> str:
    """package.json and the manifest each carry a version: bumping one only would
    produce an archive whose name disagrees with the manifest."""
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    manifest = json.loads((ROOT / MANIFEST_ENTRY).read_text(encoding="utf-8"))
    if manifest.get("version") != version:
        raise SystemExit(
            f"version mismatch: package.json is {version}, {MANIFEST_ENTRY} is {manifest.get('version')!r}",
        )
    for name in ENTRIES:
        if not (ROOT / name).is_file():
            raise SystemExit(f"missing runtime entry: {name}")
    return version


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default=str(ROOT / "dist"), help="output directory")
    args = parser.parse_args()

    version = read_version()
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"picode-orchestrator-{version}.zip"

    digest = build(target)
    # LF only: Git Bash would otherwise fold a CR into the checksum line.
    Path(f"{target}.sha256").write_bytes(f"{digest}  {target.name}\n".encode("utf-8"))
    print(f"zip: {target}")
    print(f"sha256: {digest}")
    print(f"size: {target.stat().st_size} bytes")
    print(f"entries: {len(ENTRIES)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
