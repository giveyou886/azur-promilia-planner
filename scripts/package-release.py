# Copyright (C) 2026 Azur Promilia Planner contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Create source/offline ZIPs with an explicit allowlist (Python 3.10+, stdlib only)."""
from pathlib import Path
import hashlib
import json
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED_NAMES = {"USER_GUIDE.txt", "GITHUB发布指南.md"}


def safe_file(path: Path) -> Path:
    if path.is_symlink() or not path.resolve().is_relative_to(ROOT.resolve()):
        raise ValueError(f"Refusing path outside the repository: {path.name}")
    if not path.is_file():
        raise FileNotFoundError(f"Required release file is missing: {path.relative_to(ROOT)}")
    return path


def main():
    subprocess.run(["node", "scripts/build.js", "--check"], cwd=ROOT, check=True)
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    version = package["version"]
    if any(c not in "0123456789.-abcdefghijklmnopqrstuvwxyz" for c in version):
        raise ValueError("Unsupported release version")
    data = json.loads((ROOT / "data/planner.json").read_text(encoding="utf-8"))
    if data["meta"]["appVersion"] != version:
        raise ValueError("package.json and data.meta.appVersion must have the same version")
    top = ["index.html", ".nojekyll", ".gitignore", ".gitattributes", "package.json",
           "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "CONTRIBUTING.md",
           "CHANGELOG.md", "ASSET_SOURCES.json"]
    source = [safe_file(ROOT / name) for name in top]
    for folder in ["src", "data", "scripts", "tests", "docs"]:
        for path in sorted((ROOT / folder).rglob("*")):
            if path.is_file() and path.name not in EXCLUDED_NAMES and path.suffix in {".js", ".json", ".html", ".css", ".py", ".md"} and "__pycache__" not in path.parts:
                source.append(safe_file(path))
    issue_templates = ROOT / ".github" / "ISSUE_TEMPLATE"
    if issue_templates.is_dir():
        for path in sorted(issue_templates.iterdir()):
            if path.is_file() and path.suffix in {".yml", ".yaml", ".md"}:
                source.append(safe_file(path))
    icons = []
    for item in data["characters"] + data["equipment"]:
        if not item.get("icon"):
            continue
        rel = Path(item["icon"])
        if rel.is_absolute() or rel.parts[0] != "assets" or rel.suffix.lower() != ".png":
            raise ValueError("Only referenced local PNGs under assets/ may be packaged")
        icons.append(safe_file(ROOT / rel))
    source += icons
    offline = [safe_file(ROOT / name) for name in ["index.html", "LICENSE", "THIRD_PARTY_NOTICES.md", "ASSET_SOURCES.json"]] + icons
    destination = ROOT / "dist"
    destination.mkdir(exist_ok=True)
    if destination.is_symlink() or not destination.resolve().is_relative_to(ROOT.resolve()):
        raise ValueError("Refusing a release directory outside the repository")
    hashes = []
    for kind, files in [("source", source), ("offline", offline)]:
        name = f"azur-promilia-planner-v{version}-{kind}.zip"
        archive = destination / name
        if archive.is_symlink():
            raise ValueError("Refusing a symlink archive target")
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
            for path in sorted(set(files)):
                bundle.write(path, path.relative_to(ROOT).as_posix())
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        hashes.append(f"{digest}  {name}")
        print(f"{name}: {archive.stat().st_size:,} bytes, {len(set(files))} files")
    (destination / "SHA256SUMS.txt").write_text("\n".join(hashes) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
