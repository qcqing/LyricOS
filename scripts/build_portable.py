from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT_DIR / "build_cache"
RELEASES_DIR = ROOT_DIR / "releases"
VERSION = (ROOT_DIR / "VERSION").read_text(encoding="utf-8").strip() if (ROOT_DIR / "VERSION").exists() else "1.3.0"

PY_EMBED_VER = "3.12.10"
PY_EMBED_URL = f"https://www.python.org/ftp/python/{PY_EMBED_VER}/python-{PY_EMBED_VER}-embed-amd64.zip"
FFMPEG_ESSENTIALS_URL = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"

WHEEL_PKGS = [
    "requests",
    "urllib3",
    "idna",
    "certifi",
    "charset-normalizer",
]

SOURCE_FILES = [
    "app.py",
    "VERSION",
    "README.md",
    "CHANGELOG.md",
    "requirements.txt",
    "启动 LyricOS.bat",
    "start.sh",
    ".gitattributes",
    ".gitignore",
]
SOURCE_DIRS = ["core", "web"]


def download_file(url: str, dest: Path, label: str):
    if dest.exists() and dest.stat().st_size > 1024:
        print(f"[cache] {label}: {dest.name} ({dest.stat().st_size / 1024 / 1024:.1f} MB)", flush=True)
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"[download] {label} <- {url}", flush=True)
    with requests.get(url, stream=True, timeout=(20, 300), allow_redirects=True) as r:
        r.raise_for_status()
        total = int(r.headers.get("Content-Length") or 0)
        got = 0
        last_pct = -10
        with open(tmp, "wb") as f:
            for chunk in r.iter_content(chunk_size=256 * 1024):
                if not chunk:
                    continue
                f.write(chunk)
                got += len(chunk)
                if total > 0:
                    pct = int(got * 100 / total)
                    if pct >= last_pct + 20:
                        print(f"  ... {pct}% ({got / 1024 / 1024:.1f}/{total / 1024 / 1024:.1f} MB)", flush=True)
                        last_pct = pct
    os.replace(tmp, dest)
    print(f"[saved] {dest.name} ({dest.stat().st_size / 1024 / 1024:.1f} MB)", flush=True)


def fetch_pypi_wheel(pkg: str, wheels_dir: Path) -> Path:
    wheels_dir.mkdir(parents=True, exist_ok=True)
    meta = requests.get(f"https://pypi.org/pypi/{pkg}/json", timeout=20).json()
    urls = meta.get("urls") or []
    # Prefer pure-python py3-none-any wheel; else cp312 win_amd64 wheel
    chosen = None
    for u in urls:
        fn = u.get("filename", "")
        if fn.endswith("py3-none-any.whl"):
            chosen = u
            break
    if not chosen:
        for u in urls:
            fn = u.get("filename", "")
            if fn.endswith(".whl") and "cp312" in fn and "win_amd64" in fn:
                chosen = u
                break
    if not chosen:
        for u in urls:
            fn = u.get("filename", "")
            if fn.endswith(".whl") and "none-any.whl" in fn:
                chosen = u
                break
    if not chosen:
        raise RuntimeError(f"No suitable wheel found on PyPI for {pkg}")
    dest = wheels_dir / chosen["filename"]
    download_file(chosen["url"], dest, f"wheel:{pkg}")
    return dest


def build_runtime_dir(stage_runtime: Path):
    py_zip = CACHE_DIR / f"python-{PY_EMBED_VER}-embed-amd64.zip"
    download_file(PY_EMBED_URL, py_zip, f"Python {PY_EMBED_VER} Embeddable")

    if stage_runtime.exists():
        shutil.rmtree(stage_runtime)
    stage_runtime.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(py_zip, "r") as zf:
        zf.extractall(stage_runtime)

    site_pkg = stage_runtime / "Lib" / "site-packages"
    site_pkg.mkdir(parents=True, exist_ok=True)

    wheels_dir = CACHE_DIR / "wheels_cp312"
    for pkg in WHEEL_PKGS:
        whl = fetch_pypi_wheel(pkg, wheels_dir)
        with zipfile.ZipFile(whl, "r") as zf:
            for member in zf.namelist():
                if member.endswith("/") or "__pycache__" in member:
                    continue
                target = site_pkg / member
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(member) as src, open(target, "wb") as dst:
                    shutil.copyfileobj(src, dst)

    # Configure python312._pth so both app root (..) and Lib/site-packages are importable
    pth_files = list(stage_runtime.glob("python*._pth"))
    if not pth_files:
        raise RuntimeError("Missing python*._pth inside embeddable package")
    pth = pth_files[0]
    zip_name = next((p.name for p in stage_runtime.glob("python*.zip")), "python312.zip")
    pth.write_text(
        f"{zip_name}\n.\n..\nLib/site-packages\nimport site\n",
        encoding="utf-8",
        newline="\r\n",
    )
    print(f"[runtime] Built portable Python {PY_EMBED_VER} + requests at {stage_runtime}", flush=True)


def extract_standalone_ffmpeg(stage_bin: Path):
    ff_zip = CACHE_DIR / "ffmpeg-release-essentials.zip"
    download_file(FFMPEG_ESSENTIALS_URL, ff_zip, "FFmpeg Windows Static Essentials")

    if stage_bin.exists():
        shutil.rmtree(stage_bin)
    stage_bin.mkdir(parents=True, exist_ok=True)

    wanted = {"ffmpeg.exe", "ffprobe.exe"}
    found = set()
    with zipfile.ZipFile(ff_zip, "r") as zf:
        for member in zf.namelist():
            base = Path(member).name.lower()
            if base in wanted and "/bin/" in member.replace("\\", "/").lower():
                dest = stage_bin / base
                with zf.open(member) as src, open(dest, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                found.add(base)
                print(f"[ffmpeg] Extracted {base} ({dest.stat().st_size / 1024 / 1024:.1f} MB)", flush=True)
    if found != wanted:
        raise RuntimeError(f"Expected {wanted} in FFmpeg zip, got {found}")


def copy_project_sources(dest_root: Path, include_ffmpeg: bool):
    for rel in SOURCE_FILES:
        src = ROOT_DIR / rel
        if not src.exists():
            continue
        dst = dest_root / rel
        if rel.endswith(".bat"):
            # Strictly enforce Windows CRLF without BOM so cmd.exe never breaks UTF-8 Chinese
            raw = src.read_bytes().lstrip(b"\xef\xbb\xbf").replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            dst.write_bytes(raw)
        else:
            shutil.copy2(src, dst)

    for dname in SOURCE_DIRS:
        src_d = ROOT_DIR / dname
        dst_d = dest_root / dname
        shutil.copytree(
            src_d,
            dst_d,
            ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo"),
        )

    guide = (
        f"LyricOS v{VERSION} · Windows 免安装绿色{'全能' if include_ffmpeg else '轻量'}便携版\r\n"
        "============================================================\r\n\r\n"
        "1. 无需安装 Python，无需配置任何环境变量！\r\n"
        "2. 直接双击本目录下的「启动 LyricOS.bat」，等待约 1-2 秒浏览器将自动打开 http://127.0.0.1:8765\r\n"
        "3. 使用完毕后，直接关闭弹出的黑色终端窗口即可彻底停止本地服务。\r\n"
        + (
            "4. 本版本已内置独立 FFmpeg 转码引擎，可在空白电脑直接处理 MP3/FLAC/AAC/M4A/WAV/OGG/OPUS/WMA 全格式音频。\r\n"
            if include_ffmpeg
            else "4. 本版本支持 MP3/FLAC 无损直嵌；如需在空白电脑转码 AAC/M4A/WAV，请下载 full 全能版或本机安装 FFmpeg。\r\n"
        )
        + "5. 你的登录凭证与歌单备份仅保存在本目录 data/ 下，删掉文件夹不留任何系统残留。\r\n"
    )
    (dest_root / "使用说明.txt").write_bytes(guide.encode("utf-8"))


def zip_folder(src_folder: Path, zip_path: Path, prefix: str):
    zip_path.parent.mkdir(parents=True, exist_ok=True)
    if zip_path.exists():
        zip_path.unlink()
    print(f"[zip] Packing {zip_path.name} ...", flush=True)
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for p in sorted(src_folder.rglob("*")):
            if p.is_dir():
                continue
            arcname = f"{prefix}/{p.relative_to(src_folder).as_posix()}"
            zf.write(p, arcname)
    print(f"[done] {zip_path} ({zip_path.stat().st_size / 1024 / 1024:.1f} MB)", flush=True)


def verify_portable_in_clean_env(full_zip: Path):
    print("\n[verify] Extracting full portable ZIP into isolated clean-PATH environment...", flush=True)
    with tempfile.TemporaryDirectory(prefix="lyricos_clean_test_") as td:
        with zipfile.ZipFile(full_zip, "r") as zf:
            zf.extractall(td)
        app_dir = next(Path(td).iterdir())
        bat = app_dir / "启动 LyricOS.bat"
        if not bat.exists():
            raise RuntimeError("Missing 启动 LyricOS.bat in extracted archive")

        # Build a completely stripped environment simulating a blank Windows PC with NO Python & NO FFmpeg
        clean_env = {
            "SystemRoot": os.environ.get("SystemRoot", r"C:\Windows"),
            "WINDIR": os.environ.get("WINDIR", r"C:\Windows"),
            "COMSPEC": os.environ.get("COMSPEC", r"C:\Windows\System32\cmd.exe"),
            "PATH": r"C:\Windows\System32;C:\Windows",
            "TEMP": td,
            "TMP": td,
            "LOCALAPPDATA": td,
            "USERPROFILE": td,
        }

        # 1. Verify bundled ffmpeg.exe & ffprobe.exe run cleanly with zero external DLLs
        for exe in ("ffmpeg.exe", "ffprobe.exe"):
            r = subprocess.run(
                [str(app_dir / "bin" / exe), "-version"],
                env=clean_env,
                capture_output=True,
                timeout=15,
            )
            if r.returncode != 0:
                raise RuntimeError(f"Bundled {exe} failed in clean PATH: {r.stderr.decode('utf-8', 'ignore')}")
            first_line = r.stdout.decode("utf-8", "ignore").splitlines()[0]
            print(f"[verify] {exe} OK -> {first_line}", flush=True)

        # 2. Launch via cmd.exe /c "启动 LyricOS.bat --no-browser --port 8799" in clean PATH
        proc = subprocess.Popen(
            ["cmd.exe", "/c", "启动 LyricOS.bat", "--no-browser", "--port", "8799"],
            cwd=str(app_dir),
            env=clean_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        try:
            health = None
            for _ in range(30):
                time.sleep(0.4)
                if proc.poll() is not None:
                    out = proc.stdout.read().decode("utf-8", "ignore")
                    raise RuntimeError(f"Bat exited prematurely (rc={proc.returncode}):\n{out}")
                try:
                    with urllib.request.urlopen("http://127.0.0.1:8799/api/health", timeout=2) as resp:
                        health = json.loads(resp.read().decode("utf-8"))
                        break
                except Exception:
                    continue
            if not health or not health.get("ok") or not health.get("ffmpeg"):
                raise RuntimeError(f"Unexpected health payload: {health}")
            print(f"[verify] CLEAN-PC /api/health PASS -> {health}", flush=True)
        finally:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            try:
                proc.wait(timeout=5)
            except Exception:
                pass


def main():
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    RELEASES_DIR.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="lyricos_build_", dir=str(CACHE_DIR)) as work:
        work_p = Path(work)
        runtime_dir = work_p / "runtime"
        bin_dir = work_p / "bin"

        build_runtime_dir(runtime_dir)
        extract_standalone_ffmpeg(bin_dir)

        # 1. Build lightweight zero-install portable ZIP (~14 MB, Python + requests)
        lite_dir = work_p / f"LyricOS-v{VERSION}-win-x64-portable"
        lite_dir.mkdir()
        copy_project_sources(lite_dir, include_ffmpeg=False)
        shutil.copytree(runtime_dir, lite_dir / "runtime")
        lite_zip = RELEASES_DIR / f"LyricOS-v{VERSION}-win-x64-portable.zip"
        zip_folder(lite_dir, lite_zip, lite_dir.name)

        # 2. Build Plan-3 all-in-one offline full ZIP (Python + requests + standalone FFmpeg)
        full_dir = work_p / f"LyricOS-v{VERSION}-win-x64-full"
        full_dir.mkdir()
        copy_project_sources(full_dir, include_ffmpeg=True)
        shutil.copytree(runtime_dir, full_dir / "runtime")
        shutil.copytree(bin_dir, full_dir / "bin")
        full_zip = RELEASES_DIR / f"LyricOS-v{VERSION}-win-x64-full.zip"
        zip_folder(full_dir, full_zip, full_dir.name)

    verify_portable_in_clean_env(full_zip)
    print("\nALL PORTABLE BUILDS & CLEAN-PC VERIFICATION SUCCEEDED!", flush=True)


if __name__ == "__main__":
    main()
