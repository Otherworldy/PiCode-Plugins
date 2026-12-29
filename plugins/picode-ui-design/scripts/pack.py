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
MARKETPLACE_ID = "picode-ui-design-local"
DEFAULT_BASE_URL = "http://127.0.0.1:8768"
STATIC_ENTRIES = (
    ".picode-plugin/plugin.json",
    "package.json",
    "README.md",
    "extensions/ui-design.ts",
    "src/ui-design-state.mjs",
    "src/ui-design-bundle.mjs",
    "src/prompts/index.mjs",
    "src/prompts/workflow.mjs",
    "src/prompts/design-thinking.mjs",
    "src/prompts/visual-design.mjs",
    "src/prompts/interaction-design.mjs",
    "src/prompts/quality-review.mjs",
)
UI_DIR = "ui"
FIXED_TIME = (1980, 1, 1, 0, 0, 0)


def collect_entries() -> list[str]:
    entries = list(STATIC_ENTRIES)
    ui_root = ROOT / UI_DIR
    if not (ui_root / "index.html").is_file():
        raise SystemExit("ui/index.html is missing; run `npm run build:ui` before packing.")
    if not (ui_root / "bridge-script.asset.js").is_file():
        raise SystemExit("ui/bridge-script.asset.js is missing; run `npm run build:ui` before packing.")
    ui_files = sorted(
        p.relative_to(ROOT).as_posix()
        for p in ui_root.rglob("*")
        if p.is_file()
    )
    entries.extend(ui_files)
    return entries


def build(target: Path) -> str:
    entries = collect_entries()
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in entries:
            data = (ROOT / name).read_bytes()
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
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
        "description": "Local-use catalogue for picode-ui-design; served from loopback only.",
        "plugins": [
            {
                "name": "picode-ui-design",
                "description": "UI Design Mode with strict designs/* sandbox, multi-file offline HTML/CSS prototype preview, visual annotations, and prototype-only review via Pi Extension + native GUI.",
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
    target = out_dir / f"picode-ui-design-{version}.zip"

    digest = build(target)
    Path(f"{target}.sha256").write_bytes(f"{digest}  {target.name}\n".encode("ascii"))
    catalogue = write_marketplace(out_dir, version, target.name, digest, base_url)
    print(f"zip: {target}")
    print(f"sha256: {digest}")
    print(f"catalogue: {catalogue}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
