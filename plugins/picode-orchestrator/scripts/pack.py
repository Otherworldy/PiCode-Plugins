#!/usr/bin/env python3
"""Build a deterministic plugin ZIP from an explicit runtime allowlist, then hash it."""

import argparse
import hashlib
import json
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
MARKETPLACE_FILE = "marketplace.json"
MARKETPLACE_ID = "picode-orchestrator-local"
DEFAULT_BASE_URL = "http://127.0.0.1:8769"
ENTRIES = (
    ".picode-plugin/plugin.json",
    "package.json",
    "README.md",
    "extensions/orchestrator.mjs",
    "runner/model-menu.mjs",
    "src/config.mjs",
    "src/evidence.mjs",
    "src/plan.mjs",
    "src/policy.mjs",
    "src/profiles.mjs",
    "src/progress.mjs",
    "src/runtime.mjs",
    "src/shell-observations.mjs",
    "src/verification-tool.mjs",
    "src/workflow.mjs",
)
FIXED_TIME = (1980, 1, 1, 0, 0, 0)


def build(target: Path) -> str:
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_STORED) as archive:
        for name in ENTRIES:
            data = (ROOT / name).read_bytes()
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_STORED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    return hashlib.sha256(target.read_bytes()).hexdigest()


def normalize_base_url(value: str) -> str:
    parsed = urlsplit(value.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise SystemExit(f"--base-url must be an absolute http(s) URL: {value}")
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path.rstrip('/')}"


def write_marketplace(out_dir: Path, version: str, zip_name: str, digest: str, base_url: str) -> Path:
    manifest = {
        "name": MARKETPLACE_ID,
        "description": "Local-use catalogue for picode-orchestrator; served from loopback only.",
        "plugins": [
            {
                "name": "picode-orchestrator",
                "description": "Coordinate planner, executor, and review models in one session via Pi Extension + native model menu.",
                "version": version,
                "source": {
                    "source": "url",
                    "type": "zip",
                    "url": f"{base_url}/{zip_name}",
                    "sha256": digest,
                },
            }
        ],
    }
    target = out_dir / MARKETPLACE_FILE
    target.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return target


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default=str(ROOT / "dist"), help="output directory")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL)
    args = parser.parse_args()

    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    base_url = normalize_base_url(args.base_url)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"picode-orchestrator-{version}.zip"

    digest = build(target)
    Path(f"{target}.sha256").write_bytes(f"{digest}  {target.name}\n".encode("ascii"))
    catalogue = write_marketplace(out_dir, version, target.name, digest, base_url)
    print(f"zip: {target}")
    print(f"sha256: {digest}")
    print(f"catalogue: {catalogue}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
