"""Build a reproducible PiCode local-import ZIP. Python standard library only."""
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_STORED

root = Path(__file__).resolve().parent.parent
pkg = json.loads((root / "package.json").read_text(encoding="utf8"))
manifest = json.loads((root / ".picode-plugin/plugin.json").read_text(encoding="utf8"))
if (manifest["name"], manifest["version"]) != (pkg["name"], pkg["version"]):
    raise SystemExit("manifest/package name or version mismatch")
files = (".picode-plugin/plugin.json", "package.json", "README.md",
         "extensions/acceptance.ts", "src/sheet.ts", "src/session.ts", "src/build.ts", "src/case-evidence.ts",
         "ui/index.html", "ui/app.js", "ui/style.css", "ui/vendor/marked.umd.js", "ui/vendor/purify.min.js",
         "ui/vendor/marked-LICENSE.md", "ui/vendor/dompurify-LICENSE.txt")
out = root / "dist" / f"{pkg['name']}-{pkg['version']}.zip"
out.parent.mkdir(exist_ok=True)
with ZipFile(out, "w") as archive:
    for name in files:
        info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        archive.writestr(info, (root / name).read_bytes(), compress_type=ZIP_STORED)
digest = hashlib.sha256(out.read_bytes()).hexdigest()
# 固定 LF，避免 Windows 的 CR 被 sha256sum -c 读成文件名的一部分。
Path(f"{out}.sha256").write_bytes(f"{digest}  {out.name}\n".encode("utf8"))
print(f"{out}\nSHA256 {digest}")
