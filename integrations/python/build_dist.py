#!/usr/bin/env python3
"""
Zero-dependency PEP 427/517 wheel & sdist builder, verifier, and PyPI uploader
for tracernest-logger's Python logging.Handler integration.

Uses only Python standard library modules (`zipfile`, `tarfile`, `hashlib`,
`tomllib`, `urllib.request`) so CI builds require zero third-party packages.
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Dict, List, Optional, Tuple

try:
    import tomllib
except ModuleNotFoundError:  # Python < 3.11 fallback
    tomllib = None  # type: ignore[assignment]

PY_DIR = Path(__file__).resolve().parent


def _read_pyproject(pyproject_path: Path) -> Dict[str, object]:
    text = pyproject_path.read_text(encoding="utf-8")
    if tomllib is not None:
        return tomllib.loads(text)
    version_match = re.search(r'^version\s*=\s*"([^"]+)"', text, flags=re.MULTILINE)
    name_match = re.search(r'^name\s*=\s*"([^"]+)"', text, flags=re.MULTILINE)
    return {
        "project": {
            "name": name_match.group(1) if name_match else "tracernest-logger",
            "version": version_match.group(1) if version_match else "0.0.0",
            "description": "Zero-dependency Python logging.Handler that forwards structured logs to TracerNest Logger",
            "requires-python": ">=3.9",
            "keywords": ["tracernest", "tracernest-logger", "logging", "telemetry", "observability"],
            "license": {"text": "Apache-2.0"},
            "authors": [{"name": "TracerNest-Logger Contributors", "email": "ankit@tracernest.online"}],
            "urls": {"Homepage": "https://tracernest.info/"},
        }
    }


def _normalize_dist_name(name: str) -> str:
    return re.sub(r"[-_.]+", "_", name)


def _render_metadata(project: Dict[str, object], version: str, readme_text: str) -> str:
    name = str(project.get("name", "tracernest-logger"))
    summary = str(project.get("description", ""))
    requires_python = str(project.get("requires-python", ">=3.9"))
    license_val = project.get("license", {})
    license_name = license_val.get("text", "Apache-2.0") if isinstance(license_val, dict) else str(license_val)
    authors = project.get("authors", [])
    author_name = "TracerNest-Logger Contributors"
    author_email = "ankit@tracernest.online"
    if isinstance(authors, list) and authors and isinstance(authors[0], dict):
        author_name = str(authors[0].get("name", author_name))
        author_email = str(authors[0].get("email", author_email))
    urls = project.get("urls", {})
    homepage = str(urls.get("Homepage", "https://tracernest.info/")) if isinstance(urls, dict) else "https://tracernest.info/"
    keywords = project.get("keywords", [])
    keywords_line = ",".join(str(k) for k in keywords) if isinstance(keywords, list) else str(keywords)

    lines = [
        "Metadata-Version: 2.1",
        f"Name: {name}",
        f"Version: {version}",
        f"Summary: {summary}",
        f"Home-page: {homepage}",
        f"Author: {author_name}",
        f"Author-email: {author_email}",
        f"License: {license_name}",
        f"Keywords: {keywords_line}",
        f"Requires-Python: {requires_python}",
        "Description-Content-Type: text/markdown",
        "Classifier: License :: OSI Approved :: Apache Software License",
        "Classifier: Programming Language :: Python :: 3",
        "",
        readme_text.strip(),
        "",
    ]
    return "\n".join(lines)


def _record_hash(data: bytes) -> str:
    digest = hashlib.sha256(data).digest()
    encoded = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return f"sha256={encoded}"


def _sync_source_versions(base_dir: Path, version: str) -> None:
    pyproject_path = base_dir / "pyproject.toml"
    pyproject_text = pyproject_path.read_text(encoding="utf-8")
    pyproject_updated = re.sub(
        r'^version\s*=\s*"[^"]+"',
        f'version = "{version}"',
        pyproject_text,
        count=1,
        flags=re.MULTILINE,
    )
    if pyproject_updated != pyproject_text:
        pyproject_path.write_text(pyproject_updated, encoding="utf-8")

    handler_path = base_dir / "tracernest_handler.py"
    handler_text = handler_path.read_text(encoding="utf-8")
    handler_updated = re.sub(
        r'^__version__\s*=\s*"[^"]+"',
        f'__version__ = "{version}"',
        handler_text,
        count=1,
        flags=re.MULTILINE,
    )
    if handler_updated != handler_text:
        handler_path.write_text(handler_updated, encoding="utf-8")


def build_distributions(base_dir: Path, out_dir: Path, target_version: Optional[str] = None, sync_files: bool = False) -> Tuple[Path, Path]:
    pyproject = _read_pyproject(base_dir / "pyproject.toml")
    project = dict(pyproject.get("project", {}))  # type: ignore[arg-type]
    version = (target_version or str(project.get("version", "0.0.0"))).lstrip("v").strip()
    if not re.match(r"^[0-9]+\.[0-9]+\.[0-9]+([\-+][A-Za-z0-9.\-]+)?$", version):
        raise ValueError(f"Invalid semantic version: {version!r}")

    if sync_files:
        _sync_source_versions(base_dir, version)

    pkg_name = str(project.get("name", "tracernest-logger"))
    dist_name = _normalize_dist_name(pkg_name)
    readme_text = (base_dir / "README.md").read_text(encoding="utf-8")
    handler_bytes = (base_dir / "tracernest_handler.py").read_bytes()
    server_bytes = (base_dir / "tracernest_server.py").read_bytes()
    dashboard_path = base_dir / "dashboard.html"
    dashboard_bytes = dashboard_path.read_bytes() if dashboard_path.exists() else None
    pyproject_bytes = (base_dir / "pyproject.toml").read_bytes()
    readme_bytes = readme_text.encode("utf-8")
    test_bytes = (base_dir / "tests" / "test_handler.py").read_bytes()

    metadata_bytes = _render_metadata(project, version, readme_text).encode("utf-8")
    wheel_bytes = "\n".join(
        [
            "Wheel-Version: 1.0",
            "Generator: tracernest-stdlib-builder",
            "Root-Is-Purelib: true",
            "Tag: py3-none-any",
            "",
        ]
    ).encode("utf-8")

    out_dir.mkdir(parents=True, exist_ok=True)
    wheel_path = out_dir / f"{dist_name}-{version}-py3-none-any.whl"
    sdist_path = out_dir / f"{dist_name}-{version}.tar.gz"
    dist_info_dir = f"{dist_name}-{version}.dist-info"

    wheel_entries: List[Tuple[str, bytes]] = [
        ("tracernest_handler.py", handler_bytes),
        ("tracernest_server.py", server_bytes),
        (f"{dist_info_dir}/METADATA", metadata_bytes),
        (f"{dist_info_dir}/WHEEL", wheel_bytes),
    ]
    if dashboard_bytes is not None:
        wheel_entries.append(("dashboard.html", dashboard_bytes))

    record_buf = io.StringIO()
    writer = csv.writer(record_buf, lineterminator="\n")
    for arcname, content in wheel_entries:
        writer.writerow([arcname, _record_hash(content), str(len(content))])
    record_arcname = f"{dist_info_dir}/RECORD"
    writer.writerow([record_arcname, "", ""])
    record_bytes = record_buf.getvalue().encode("utf-8")

    with zipfile.ZipFile(wheel_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, content in [*wheel_entries, (record_arcname, record_bytes)]:
            info = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            zf.writestr(info, content)

    sdist_root = f"{dist_name}-{version}"
    sdist_entries: List[Tuple[str, bytes]] = [
        (f"{sdist_root}/PKG-INFO", metadata_bytes),
        (f"{sdist_root}/pyproject.toml", pyproject_bytes),
        (f"{sdist_root}/README.md", readme_bytes),
        (f"{sdist_root}/tracernest_handler.py", handler_bytes),
        (f"{sdist_root}/tracernest_server.py", server_bytes),
        (f"{sdist_root}/tests/test_handler.py", test_bytes),
    ]
    if dashboard_bytes is not None:
        sdist_entries.append((f"{sdist_root}/dashboard.html", dashboard_bytes))
    with tarfile.open(sdist_path, "w:gz") as tf:
        for arcname, content in sdist_entries:
            ti = tarfile.TarInfo(arcname)
            ti.size = len(content)
            ti.mode = 0o644
            ti.mtime = 1767225600
            ti.uname = "root"
            ti.gname = "root"
            tf.addfile(ti, io.BytesIO(content))

    return wheel_path, sdist_path


def verify_distributions(dist_dir: Path) -> str:
    wheels = sorted(dist_dir.glob("*.whl"))
    sdists = sorted(dist_dir.glob("*.tar.gz"))
    if not wheels or not sdists:
        raise RuntimeError(f"Expected .whl and .tar.gz artifacts in {dist_dir}")

    wheel_path = wheels[0]
    sdist_path = sdists[0]

    with zipfile.ZipFile(wheel_path, "r") as zf:
        names = set(zf.namelist())
        dist_infos = [n for n in names if n.endswith(".dist-info/RECORD")]
        if len(dist_infos) != 1:
            raise RuntimeError("Wheel missing .dist-info/RECORD")
        dist_info_prefix = dist_infos[0].rsplit("/", 1)[0]
        for required in ("METADATA", "WHEEL", "RECORD"):
            if f"{dist_info_prefix}/{required}" not in names:
                raise RuntimeError(f"Wheel missing {dist_info_prefix}/{required}")

        metadata_text = zf.read(f"{dist_info_prefix}/METADATA").decode("utf-8")
        version_match = re.search(r"^Version:\s*(.+)$", metadata_text, flags=re.MULTILINE)
        if not version_match:
            raise RuntimeError("Wheel METADATA missing Version")
        wheel_version = version_match.group(1).strip()

        record_text = zf.read(f"{dist_info_prefix}/RECORD").decode("utf-8")
        for row in csv.reader(io.StringIO(record_text)):
            if not row or row[0].endswith("/RECORD"):
                continue
            arcname, expected_hash, expected_size = row[0], row[1], row[2]
            data = zf.read(arcname)
            if str(len(data)) != expected_size:
                raise RuntimeError(f"Size mismatch for {arcname}")
            if _record_hash(data) != expected_hash:
                raise RuntimeError(f"Digest mismatch for {arcname}")

    with tarfile.open(sdist_path, "r:gz") as tf:
        members = {m.name.split("/", 1)[-1] for m in tf.getmembers() if m.isfile()}
        for required in ("PKG-INFO", "pyproject.toml", "tracernest_handler.py"):
            if required not in members:
                raise RuntimeError(f"Sdist missing {required}")

    with tempfile.TemporaryDirectory() as tmp_dir:
        with zipfile.ZipFile(wheel_path, "r") as zf:
            zf.extractall(tmp_dir)
        env = dict(os.environ)
        env["PYTHONPATH"] = tmp_dir
        res = subprocess.run(
            [
                sys.executable,
                "-c",
                "import tracernest_handler, tracernest_server; assert tracernest_handler.__version__; print(tracernest_handler.__version__)",
            ],
            cwd=tmp_dir,
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        loaded_version = res.stdout.strip()
        if loaded_version != wheel_version:
            raise RuntimeError(f"Wheel version mismatch: metadata={wheel_version} vs module={loaded_version}")

    return wheel_version


def _encode_multipart(fields: List[Tuple[str, str]], file_field: Tuple[str, str, bytes]) -> Tuple[bytes, str]:
    boundary = f"----tracernest-{uuid.uuid4().hex}"
    body = io.BytesIO()
    for key, val in fields:
        body.write(f"--{boundary}\r\n".encode("ascii"))
        body.write(f'Content-Disposition: form-data; name="{key}"\r\n\r\n'.encode("utf-8"))
        body.write(val.encode("utf-8"))
        body.write(b"\r\n")

    field_name, filename, content = file_field
    body.write(f"--{boundary}\r\n".encode("ascii"))
    body.write(f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode("utf-8"))
    body.write(b"Content-Type: application/octet-stream\r\n\r\n")
    body.write(content)
    body.write(b"\r\n")
    body.write(f"--{boundary}--\r\n".encode("ascii"))
    return body.getvalue(), f"multipart/form-data; boundary={boundary}"


def upload_to_pypi(dist_dir: Path, token: str, repository_url: str = "https://upload.pypi.org/legacy/") -> None:
    pyproject = _read_pyproject(PY_DIR / "pyproject.toml")
    project = dict(pyproject.get("project", {}))  # type: ignore[arg-type]
    name = str(project.get("name", "tracernest-logger"))
    auth_header = "Basic " + base64.b64encode(f"__token__:{token}".encode("utf-8")).decode("ascii")

    artifacts = sorted(list(dist_dir.glob("*.whl")) + list(dist_dir.glob("*.tar.gz")))
    if not artifacts:
        raise RuntimeError(f"No distributions found to upload in {dist_dir}")

    for artifact in artifacts:
        content = artifact.read_bytes()
        filetype = "bdist_wheel" if artifact.suffix == ".whl" else "sdist"
        pyversion = "py3" if artifact.suffix == ".whl" else "source"

        version_match = re.search(r"-([0-9]+\.[0-9]+\.[0-9]+[^-.]*)", artifact.name)
        version = version_match.group(1) if version_match else str(project.get("version", "0.0.0"))

        fields: List[Tuple[str, str]] = [
            (":action", "file_upload"),
            ("protocol_version", "1"),
            ("name", name),
            ("version", version),
            ("filetype", filetype),
            ("pyversion", pyversion),
            ("metadata_version", "2.1"),
            ("md5_digest", hashlib.md5(content).hexdigest()),
            ("sha256_digest", hashlib.sha256(content).hexdigest()),
            ("blake2_256_digest", hashlib.blake2b(content, digest_size=32).hexdigest()),
        ]
        payload, content_type = _encode_multipart(fields, ("content", artifact.name, content))
        req = urllib.request.Request(
            repository_url,
            data=payload,
            method="POST",
            headers={
                "Authorization": auth_header,
                "Content-Type": content_type,
                "User-Agent": f"tracernest-stdlib-uploader/{version}",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                print(f"Uploaded {artifact.name} -> HTTP {resp.status}")
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            if exc.code == 400 and "already exists" in err_body.lower():
                print(f"Skipping existing artifact on PyPI: {artifact.name}")
                continue
            raise RuntimeError(f"PyPI upload failed for {artifact.name} (HTTP {exc.code}): {err_body}") from exc


def write_release_notes(version: str, tag: str, commit: str, repo: str, out_file: Path) -> None:
    wheel_url = f"https://github.com/{repo}/releases/download/integrations%2Fpython%2Fv{version}/tracernest_logger-{version}-py3-none-any.whl"
    notes = "\n".join(
        [
            f"## TracerNest Python Integration {tag}",
            "",
            f"Zero-dependency Python `logging.Handler` (`tracernest_handler`) package synchronized with `tracernest-logger@{version}`.",
            "",
            "### Installation",
            "",
            "Install directly from the release wheel:",
            "",
            "```bash",
            f"pip install {wheel_url}",
            "```",
            "",
            "### Release Details",
            "",
            f"- **Tag:** `{tag}`",
            f"- **Commit:** `{commit}`",
            "- **Dependencies:** None (Python standard library only)",
            "",
        ]
    )
    out_file.write_text(notes, encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Zero-dependency TracerNest Python distribution builder")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build")
    p_build.add_argument("--version", default=None)
    p_build.add_argument("--out-dir", default=str(PY_DIR / "dist"))
    p_build.add_argument("--sync", action="store_true")

    p_verify = sub.add_parser("verify")
    p_verify.add_argument("--dist-dir", default=str(PY_DIR / "dist"))

    p_upload = sub.add_parser("upload")
    p_upload.add_argument("--dist-dir", default=str(PY_DIR / "dist"))

    p_notes = sub.add_parser("notes")
    p_notes.add_argument("--version", required=True)
    p_notes.add_argument("--tag", required=True)
    p_notes.add_argument("--commit", required=True)
    p_notes.add_argument("--repo", required=True)
    p_notes.add_argument("--out", required=True)

    args = parser.parse_args()
    if args.cmd == "build":
        whl, sdist = build_distributions(PY_DIR, Path(args.out_dir), target_version=args.version, sync_files=args.sync)
        print(f"Built wheel: {whl.name}")
        print(f"Built sdist: {sdist.name}")
        return 0
    if args.cmd == "verify":
        ver = verify_distributions(Path(args.dist_dir))
        print(f"Verified zero-dependency Python distributions for v{ver}")
        return 0
    if args.cmd == "upload":
        token = os.environ.get("TWINE_PASSWORD", "").strip()
        if not token:
            print("No PyPI token configured; skipping upload.")
            return 0
        upload_to_pypi(Path(args.dist_dir), token)
        return 0
    if args.cmd == "notes":
        write_release_notes(args.version, args.tag, args.commit, args.repo, Path(args.out))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
