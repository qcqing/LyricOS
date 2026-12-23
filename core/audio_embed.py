from __future__ import annotations

import json
import os
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path

SUPPORTED_DIRECT_EXTS = {"mp3", "flac"}
SUPPORTED_LOSSLESS_CONVERT_EXTS = {"wav", "aiff", "aif", "ape", "wv", "alac"}
SUPPORTED_LOSSY_CONVERT_EXTS = {"aac", "m4a", "mp4", "ogg", "oga", "opus", "wma", "amr", "webm"}
ALL_SUPPORTED_AUDIO_EXTS = SUPPORTED_DIRECT_EXTS | SUPPORTED_LOSSLESS_CONVERT_EXTS | SUPPORTED_LOSSY_CONVERT_EXTS

_FFMPEG_CACHE = {"checked": False, "path": None}


def find_ffmpeg() -> str | None:
    """Locate a working ffmpeg executable (PATH, project bin/, or common installed locations)."""
    if _FFMPEG_CACHE["checked"]:
        return _FFMPEG_CACHE["path"]

    candidates = []
    env_ff = os.environ.get("LYRICOS_FFMPEG")
    if env_ff:
        candidates.append(env_ff)

    # Project-local portable ffmpeg (highest priority for zero-install portable builds)
    proj_root = Path(__file__).resolve().parent.parent
    candidates.extend([
        str(proj_root / "bin" / "ffmpeg.exe"),
        str(proj_root / "bin" / "ffmpeg"),
    ])

    which_ff = shutil.which("ffmpeg")
    if which_ff:
        candidates.append(which_ff)

    # Common Windows / macOS / Linux installation locations (including creative suites)
    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA", "")
        user_prof = os.environ.get("USERPROFILE", "")
        candidates.extend([
            r"D:\Programs\ffmpeg\bin\ffmpeg.exe",
            r"C:\ffmpeg\bin\ffmpeg.exe",
            r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
            r"C:\Program Files (x86)\ffmpeg\bin\ffmpeg.exe",
            r"D:\Krita (x64)\bin\ffmpeg.exe",
            r"C:\Program Files\Krita (x64)\bin\ffmpeg.exe",
            r"D:\Topaz\Topaz Video AI\ffmpeg.exe",
            r"C:\Program Files\Topaz Labs LLC\Topaz Video AI\ffmpeg.exe",
            os.path.join(user_prof, "scoop", "shims", "ffmpeg.exe"),
            r"C:\ProgramData\chocolatey\bin\ffmpeg.exe",
        ])
        if local_app:
            winget_links = os.path.join(local_app, "Microsoft", "WinGet", "Links", "ffmpeg.exe")
            candidates.append(winget_links)
    else:
        candidates.extend([
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/usr/bin/ffmpeg",
        ])

    found = None
    for c in candidates:
        if c and os.path.isfile(c):
            found = c
            break

    _FFMPEG_CACHE["checked"] = True
    _FFMPEG_CACHE["path"] = found
    return found


def detect_real_ext(raw: bytes, fallback_ext: str) -> str:
    """Detect actual container/codec from magic bytes to protect against misnamed files."""
    ext = (fallback_ext or "").lower().lstrip(".")
    if len(raw) >= 4:
        if raw[:4] == b"fLaC":
            return "flac"
        if raw[:4] == b"RIFF" and len(raw) >= 12 and raw[8:12] == b"WAVE":
            return "wav"
        if raw[:4] == b"OggS":
            return "ogg"
        if len(raw) >= 8 and raw[4:8] == b"ftyp":
            return "m4a"
        if raw[:3] == b"ID3":
            # Check what follows the ID3v2 header (could be MP3 or ID3-tagged ADTS AAC)
            if len(raw) >= 10:
                sz = _from_synchsafe(raw[6:10])
                skip = 10 + sz
                if skip + 2 <= len(raw):
                    b0, b1 = raw[skip], raw[skip + 1]
                    if b0 == 0xFF and (b1 & 0xF6) == 0xF0:
                        return "aac"
            return "mp3"
        # Raw ADTS AAC frame sync: 12-bit 0xFFF, layer bits (bits 1-2 of byte 1) == 00
        if raw[0] == 0xFF and (raw[1] & 0xF6) == 0xF0:
            return "aac"
        # Raw MPEG Audio Layer 3 frame sync: 11-bit sync + layer != 00
        if raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0 and (raw[1] & 0x06) != 0x00:
            return "mp3"
    return ext


def _synchsafe(n: int) -> bytes:
    return bytes([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f])


def _from_synchsafe(b: bytes) -> int:
    return ((b[0] & 0x7f) << 21) | ((b[1] & 0x7f) << 14) | ((b[2] & 0x7f) << 7) | (b[3] & 0x7f)


def _decode_id3_text(content: bytes) -> str:
    if not content:
        return ""
    enc = content[0]
    raw = content[1:]
    try:
        if enc == 0: return raw.decode("latin1", errors="ignore").strip("\x00")
        if enc == 1: return raw.decode("utf-16", errors="ignore").strip("\x00")
        if enc == 2: return raw.decode("utf-16-be", errors="ignore").strip("\x00")
        if enc == 3: return raw.decode("utf-8", errors="ignore").strip("\x00")
    except Exception:
        pass
    return ""


def _make_id3_text(fid: str, text: str) -> bytes:
    payload = b"\x01" + text.encode("utf-16")
    return fid.encode("ascii") + struct.pack(">I", len(payload)) + b"\x00\x00" + payload


def _make_id3_uslt(text: str, lang: str = "zho") -> bytes:
    desc = b"\xff\xfe\x00\x00"
    payload = b"\x01" + lang.encode("ascii")[:3] + desc + text.encode("utf-16")
    return b"USLT" + struct.pack(">I", len(payload)) + b"\x00\x00" + payload


def _probe_metadata_with_ffmpeg(raw: bytes, ext: str) -> dict:
    meta = {"title": "", "artist": "", "album": "", "lyrics": "", "has_cover": False}
    ff = find_ffmpeg()
    if not ff:
        return meta
    ffprobe = str(Path(ff).with_name("ffprobe.exe" if os.name == "nt" else "ffprobe"))
    if not os.path.isfile(ffprobe):
        return meta
    try:
        with tempfile.TemporaryDirectory(prefix="lyricos_probe_") as td:
            inp = os.path.join(td, f"in.{ext or 'bin'}")
            with open(inp, "wb") as f:
                f.write(raw)
            kwargs = {"capture_output": True, "timeout": 15}
            if os.name == "nt":
                kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
            res = subprocess.run(
                [ffprobe, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", inp],
                **kwargs,
            )
            if res.returncode != 0:
                return meta
            info = json.loads(res.stdout.decode("utf-8", errors="ignore") or "{}")
            tags = {k.lower(): str(v) for k, v in ((info.get("format") or {}).get("tags") or {}).items()}
            for st in (info.get("streams") or []):
                if (st.get("disposition") or {}).get("attached_pic"):
                    meta["has_cover"] = True
                for k, v in (st.get("tags") or {}).items():
                    tags.setdefault(k.lower(), str(v))
            meta["title"] = tags.get("title", "")
            meta["artist"] = tags.get("artist", "") or tags.get("album_artist", "")
            meta["album"] = tags.get("album", "")
            for lk in ("lyrics", "lyrics-zho", "lyrics-eng", "lyrics-xxx", "unsyncedlyrics", "©lyr"):
                if tags.get(lk):
                    meta["lyrics"] = tags[lk]
                    break
    except Exception:
        pass
    return meta


def read_audio_metadata(raw: bytes, ext: str) -> dict:
    real_ext = detect_real_ext(raw, ext)
    meta = {"title": "", "artist": "", "album": "", "lyrics": "", "has_cover": False}
    try:
        if real_ext == "mp3" and raw[:3] == b"ID3" and len(raw) >= 10:
            ver = raw[3]
            sz = _from_synchsafe(raw[6:10])
            data = raw[10:10 + min(sz, 4 * 1024 * 1024)]
            pos = 0
            while pos + 10 <= len(data):
                fid = data[pos:pos+4]
                if fid == b"\x00\x00\x00\x00": break
                fsz = _from_synchsafe(data[pos+4:pos+8]) if ver == 4 else struct.unpack(">I", data[pos+4:pos+8])[0]
                pos += 10
                if fsz <= 0 or pos + fsz > len(data): break
                body = data[pos:pos+fsz]
                pos += fsz
                fstr = fid.decode("ascii", errors="ignore")
                if fstr == "TIT2": meta["title"] = _decode_id3_text(body)
                elif fstr == "TPE1": meta["artist"] = _decode_id3_text(body)
                elif fstr == "TALB": meta["album"] = _decode_id3_text(body)
                elif fstr == "APIC": meta["has_cover"] = True
                elif fstr == "USLT" and len(body) > 4:
                    enc = body[0]
                    rest = body[4:]
                    if enc in (1, 2):
                        idx = rest.find(b"\x00\x00")
                        lrc_b = rest[idx+2:] if idx != -1 else rest
                        meta["lyrics"] = lrc_b.decode("utf-16" if enc == 1 else "utf-16-be", errors="ignore").strip("\x00")
                    else:
                        idx = rest.find(b"\x00")
                        lrc_b = rest[idx+1:] if idx != -1 else rest
                        meta["lyrics"] = lrc_b.decode("utf-8" if enc == 3 else "latin1", errors="ignore").strip("\x00")
        elif real_ext == "flac" and raw[:4] == b"fLaC":
            pos = 4
            while pos + 4 <= len(raw):
                hdr = raw[pos:pos+4]
                is_last = (hdr[0] & 0x80) != 0
                btype = hdr[0] & 0x7f
                blen = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3]
                pos += 4
                body = raw[pos:pos+blen]
                pos += blen
                if btype == 6:
                    meta["has_cover"] = True
                elif btype == 4:
                    p = 0
                    vlen = struct.unpack("<I", body[p:p+4])[0]
                    p += 4 + vlen
                    cnt = struct.unpack("<I", body[p:p+4])[0]
                    p += 4
                    for _ in range(cnt):
                        if p + 4 > len(body): break
                        clen = struct.unpack("<I", body[p:p+4])[0]
                        p += 4
                        cstr = body[p:p+clen].decode("utf-8", errors="ignore")
                        p += clen
                        if "=" in cstr:
                            k, v = cstr.split("=", 1)
                            ku = k.upper()
                            if ku == "TITLE": meta["title"] = v
                            elif ku == "ARTIST": meta["artist"] = v
                            elif ku == "ALBUM": meta["album"] = v
                            elif ku in ("LYRICS", "UNSYNCEDLYRICS"): meta["lyrics"] = v
                if is_last: break
        else:
            return _probe_metadata_with_ffmpeg(raw, real_ext)
    except Exception:
        pass
    return meta


def _detect_image_info(img: bytes, fallback_mime: str = "") -> tuple[str, int, int]:
    """Detect JPEG/PNG MIME type and pixel dimensions from raw image bytes."""
    if not img:
        return "", 0, 0
    if img[:8] == b"\x89PNG\r\n\x1a\n" and len(img) >= 24:
        w, h = struct.unpack(">II", img[16:24])
        return "image/png", w, h
    if img[:2] == b"\xff\xd8":
        w, h = 0, 0
        pos = 2
        n = len(img)
        while pos + 4 < n:
            if img[pos] != 0xFF:
                pos += 1
                continue
            while pos < n and img[pos] == 0xFF:
                pos += 1
            if pos >= n:
                break
            marker = img[pos]
            pos += 1
            if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
                continue
            if pos + 2 > n:
                break
            seg_len = struct.unpack(">H", img[pos:pos + 2])[0]
            if marker in (0xC0, 0xC1, 0xC2, 0xC3) and pos + 7 <= n:
                h, w = struct.unpack(">HH", img[pos + 3:pos + 7])
                break
            pos += max(2, seg_len)
        return "image/jpeg", w, h
    return (fallback_mime or "image/jpeg"), 0, 0


def _make_id3_apic(cover_bytes: bytes, cover_mime: str = "") -> bytes:
    mime, _, _ = _detect_image_info(cover_bytes, cover_mime)
    payload = b"\x00" + mime.encode("ascii") + b"\x00\x03\x00" + cover_bytes
    return b"APIC" + struct.pack(">I", len(payload)) + b"\x00\x00" + payload


def _make_flac_picture_block(cover_bytes: bytes, cover_mime: str = "") -> bytes:
    mime, w, h = _detect_image_info(cover_bytes, cover_mime)
    mime_b = mime.encode("ascii")
    body = bytearray()
    body.extend(struct.pack(">I", 3))  # Front Cover
    body.extend(struct.pack(">I", len(mime_b)))
    body.extend(mime_b)
    body.extend(struct.pack(">I", 0))  # Empty description
    body.extend(struct.pack(">IIII", w, h, 24, 0))
    body.extend(struct.pack(">I", len(cover_bytes)))
    body.extend(cover_bytes)
    if len(body) >= 0xFFFFFF:
        raise ValueError("封面图片体积过大（超过 16MB FLAC 标签上限），请换用更小的图片")
    return bytes(body)


def embed_mp3_bytes(raw: bytes, lyrics_text: str, title: str, artist: str, album: str, cover_bytes: bytes | None = None, cover_mime: str = "") -> bytes:
    preserved_frames = []
    audio = raw
    if raw[:3] == b"ID3" and len(raw) >= 10:
        ver = raw[3]
        flags = raw[5]
        tag_sz = _from_synchsafe(raw[6:10])
        has_footer = (flags & 0x10) != 0
        skip = 10 + tag_sz + (10 if has_footer else 0)
        audio = raw[skip:]
        if ver in (3, 4) and (flags & 0xC0) == 0:
            tag_data = raw[10:10 + tag_sz]
            pos = 0
            while pos + 10 <= len(tag_data):
                fid = tag_data[pos:pos + 4]
                if fid == b"\x00\x00\x00\x00": break
                fsz = _from_synchsafe(tag_data[pos + 4:pos + 8]) if ver == 4 else struct.unpack(">I", tag_data[pos + 4:pos + 8])[0]
                pos += 10
                if fsz <= 0 or pos + fsz > len(tag_data): break
                fbody = tag_data[pos:pos + fsz]
                pos += fsz
                if fid == b"APIC" and not cover_bytes:
                    preserved_frames.append(b"APIC" + struct.pack(">I", len(fbody)) + b"\x00\x00" + fbody)
    frames = []
    if title: frames.append(_make_id3_text("TIT2", title))
    if artist: frames.append(_make_id3_text("TPE1", artist))
    if album: frames.append(_make_id3_text("TALB", album))
    if lyrics_text: frames.append(_make_id3_uslt(lyrics_text, lang="zho"))
    if cover_bytes:
        frames.append(_make_id3_apic(cover_bytes, cover_mime))
    else:
        frames.extend(preserved_frames)
    blob = b"".join(frames)
    return b"ID3\x03\x00\x00" + _synchsafe(len(blob)) + blob + audio


def embed_flac_bytes(raw: bytes, lyrics_text: str, title: str, artist: str, album: str, cover_bytes: bytes | None = None, cover_mime: str = "") -> bytes:
    if raw[:4] != b"fLaC":
        raise ValueError("不是有效的 FLAC 音频文件")
    pos = 4
    blocks = []
    while True:
        hdr = raw[pos:pos + 4]
        if len(hdr) < 4:
            raise ValueError("FLAC 元数据块截断")
        is_last = (hdr[0] & 0x80) != 0
        btype = hdr[0] & 0x7f
        blen = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3]
        pos += 4
        body = raw[pos:pos + blen]
        pos += blen
        blocks.append((btype, body))
        if is_last: break
    audio_frames = raw[pos:]

    vendor = b"reference libFLAC"
    comments = []
    new_blocks = []
    found_vc = False
    for btype, body in blocks:
        if btype == 4 and not found_vc:
            found_vc = True
            p = 0
            vlen = struct.unpack("<I", body[p:p + 4])[0]
            p += 4
            vendor = body[p:p + vlen]
            p += vlen
            cnt = struct.unpack("<I", body[p:p + 4])[0]
            p += 4
            for _ in range(cnt):
                clen = struct.unpack("<I", body[p:p + 4])[0]
                p += 4
                cstr = body[p:p + clen].decode("utf-8", errors="ignore")
                p += clen
                k = cstr.split("=", 1)[0].upper() if "=" in cstr else ""
                if k in ("LYRICS", "UNSYNCEDLYRICS", "TITLE", "ARTIST", "ALBUM"):
                    continue
                comments.append(cstr)
        elif btype == 1:
            continue
        elif btype == 6 and cover_bytes:
            continue
        else:
            new_blocks.append((btype, body))

    if title: comments.append(f"TITLE={title}")
    if artist: comments.append(f"ARTIST={artist}")
    if album: comments.append(f"ALBUM={album}")
    if lyrics_text: comments.append(f"LYRICS={lyrics_text}")

    vc = bytearray()
    vc.extend(struct.pack("<I", len(vendor)))
    vc.extend(vendor)
    vc.extend(struct.pack("<I", len(comments)))
    for c in comments:
        cb = c.encode("utf-8")
        vc.extend(struct.pack("<I", len(cb)))
        vc.extend(cb)

    final_blocks = [new_blocks[0], (4, bytes(vc))] + new_blocks[1:]
    if cover_bytes:
        final_blocks.append((6, _make_flac_picture_block(cover_bytes, cover_mime)))
    out = bytearray(b"fLaC")
    for idx, (btype, body) in enumerate(final_blocks):
        is_last = 0x80 if idx == len(final_blocks) - 1 else 0
        blen = len(body)
        out.append(is_last | btype)
        out.extend(bytes([(blen >> 16) & 0xff, (blen >> 8) & 0xff, blen & 0xff]))
        out.extend(body)
    out.extend(audio_frames)
    return bytes(out)


def convert_audio_via_ffmpeg(raw: bytes, src_ext: str, target_ext: str) -> bytes:
    """Convert non-MP3/FLAC audio (e.g. .aac/.m4a/.wav/.ogg) to MP3 (320k) or FLAC using FFmpeg."""
    ff = find_ffmpeg()
    if not ff:
        raise ValueError(
            f".{src_ext} 格式需通过 FFmpeg 转为 {target_ext.upper()} 才能让网易云盘提取内嵌歌词，"
            f"但当前未检测到 FFmpeg。请安装 FFmpeg（winget install Gyan.FFmpeg）或先转为 MP3/FLAC 后重试"
        )

    with tempfile.TemporaryDirectory(prefix="lyricos_conv_") as td:
        in_path = os.path.join(td, f"source.{src_ext or 'bin'}")
        out_path = os.path.join(td, f"converted.{target_ext}")
        with open(in_path, "wb") as f:
            f.write(raw)

        if target_ext == "flac":
            cmd = [ff, "-y", "-hide_banner", "-loglevel", "error", "-i", in_path, "-map", "0:a:0", "-c:a", "flac", out_path]
        else:
            # Preserve embedded album cover (attached_pic) if present in containers like .m4a
            cmd = [
                ff, "-y", "-hide_banner", "-loglevel", "error", "-i", in_path,
                "-map", "0:a:0", "-map", "0:v:0?",
                "-c:a", "libmp3lame", "-b:a", "320k", "-c:v", "copy",
                "-id3v2_version", "3", out_path,
            ]

        kwargs = {"capture_output": True, "timeout": 180}
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        res = subprocess.run(cmd, **kwargs)
        if res.returncode != 0 or not os.path.isfile(out_path):
            # Retry audio-only if cover stream mapping failed on unusual container
            if target_ext == "mp3":
                cmd_fallback = [
                    ff, "-y", "-hide_banner", "-loglevel", "error", "-i", in_path,
                    "-vn", "-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3", out_path,
                ]
                res2 = subprocess.run(cmd_fallback, **kwargs)
                if res2.returncode == 0 and os.path.isfile(out_path):
                    return Path(out_path).read_bytes()
                err_txt = (res2.stderr or res.stderr).decode("utf-8", errors="ignore").strip()
            else:
                err_txt = res.stderr.decode("utf-8", errors="ignore").strip()
            raise RuntimeError(f"FFmpeg 转换 .{src_ext} -> .{target_ext} 失败: {err_txt or '未知错误'}")

        return Path(out_path).read_bytes()


def prepare_and_embed_audio(raw: bytes, ext: str, lyrics_text: str, title: str, artist: str, album: str, cover_bytes: bytes | None = None, cover_mime: str = "") -> tuple[bytes, str, bool]:
    """
    Prepare audio and embed rolling lyrics (and optional custom cover image) for NetEase Cloud Drive / local playback.
    - MP3 / FLAC: lossless direct in-memory tag embedding (zero re-encoding)
    - WAV / AIFF / APE / ALAC: lossless FFmpeg conversion to FLAC + Vorbis LYRICS (+ PICTURE)
    - AAC / M4A / OGG / OPUS / WMA: FFmpeg conversion to 320kbps MP3 + ID3v2.3 USLT (+ APIC)
    Returns: (embedded_bytes, output_ext, was_converted)
    """
    real_ext = detect_real_ext(raw, ext)
    if real_ext == "mp3":
        return embed_mp3_bytes(raw, lyrics_text, title, artist, album, cover_bytes, cover_mime), "mp3", False
    if real_ext == "flac":
        return embed_flac_bytes(raw, lyrics_text, title, artist, album, cover_bytes, cover_mime), "flac", False

    if real_ext in SUPPORTED_LOSSLESS_CONVERT_EXTS:
        flac_bytes = convert_audio_via_ffmpeg(raw, real_ext, "flac")
        return embed_flac_bytes(flac_bytes, lyrics_text, title, artist, album, cover_bytes, cover_mime), "flac", True

    if real_ext in SUPPORTED_LOSSY_CONVERT_EXTS or real_ext:
        mp3_bytes = convert_audio_via_ffmpeg(raw, real_ext, "mp3")
        return embed_mp3_bytes(mp3_bytes, lyrics_text, title, artist, album, cover_bytes, cover_mime), "mp3", True

    raise ValueError(f"不支持的音频格式（收到 .{ext}）")


def embed_lyrics_in_memory(raw: bytes, ext: str, lyrics_text: str, title: str, artist: str, album: str, cover_bytes: bytes | None = None, cover_mime: str = "") -> bytes:
    """Backward-compatible wrapper returning embedded audio bytes."""
    data, _, _ = prepare_and_embed_audio(raw, ext, lyrics_text, title, artist, album, cover_bytes, cover_mime)
    return data
