import argparse
import base64
import json
import mimetypes
import socket
import struct
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
WEB_DIR = ROOT_DIR / "web"
DATA_DIR = ROOT_DIR / "data"
VERSION_FILE = ROOT_DIR / "VERSION"
APP_VERSION = VERSION_FILE.read_text(encoding="utf-8").strip() if VERSION_FILE.exists() else "1.0.0"

from core.cloud_service import LyricOSService, shift_lrc_timestamps
from core.audio_embed import find_ffmpeg, prepare_and_embed_audio
from core.lrc_bilingual import merge_bilingual_lrc, strip_bilingual_lrc, translate_lrc_to_zh

SERVICE = LyricOSService(DATA_DIR)

class LyricOSHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        # Quiet clean logs (skip frequent polling noise)
        msg = format % args
        if "/api/tasks" in msg or "/api/auth/qr/poll" in msg:
            return
        sys.stdout.write(f"[LyricOS] {msg}\n")
        sys.stdout.flush()

    def handle(self):
        try:
            super().handle()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if status >= 500:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, data: bytes, ctype: str, download_name: str = None, status: int = 200, extra_headers: dict = None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if download_name:
            enc = urllib.parse.quote(download_name)
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{enc}")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _write_stream_chunks(self, data: bytes):
        mv = memoryview(data)
        chunk_size = 65536
        try:
            for i in range(0, len(mv), chunk_size):
                self.wfile.write(mv[i:i + chunk_size])
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            pass

    def _send_range_bytes(self, data: bytes, ctype: str, extra_headers: dict = None):
        total = len(data)
        range_hdr = self.headers.get("Range")
        parsed_range = None
        if range_hdr and range_hdr.startswith("bytes="):
            try:
                spec = range_hdr[6:].split(",")[0].strip()
                start_s, end_s = spec.split("-", 1)
                start = int(start_s) if start_s else 0
                end = int(end_s) if end_s else total - 1
                start = max(0, min(start, total - 1))
                end = max(start, min(end, total - 1))
                parsed_range = (start, end)
            except Exception:
                parsed_range = None

        if parsed_range is not None:
            start, end = parsed_range
            chunk = data[start:end + 1]
            self.send_response(206)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
            self.send_header("Content-Length", str(len(chunk)))
            self.send_header("Cache-Control", "no-store")
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self._write_stream_chunks(chunk)
            return

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(total))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self._write_stream_chunks(data)

    def _decode_cover_meta(self, meta: dict):
        b64 = (meta.get("coverBase64") or "").strip()
        mime = (meta.get("coverMime") or "").strip()
        if not b64:
            return None, ""
        if b64.startswith("data:") and "," in b64:
            hdr, b64 = b64.split(",", 1)
            if ";" in hdr:
                mime = hdr[5:].split(";", 1)[0]
        try:
            raw = base64.b64decode(b64)
            return (raw if len(raw) > 32 else None), mime
        except Exception:
            return None, ""

    def _read_framed_binary(self):
        clen = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(clen)
        if len(raw) < 4:
            raise ValueError("无效的二进制请求体")
        meta_len = struct.unpack(">I", raw[:4])[0]
        meta = json.loads(raw[4:4 + meta_len].decode("utf-8"))
        audio = raw[4 + meta_len:]
        return meta, audio

    def _read_json_body(self):
        clen = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(clen) if clen > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        try:
            if path == "/api/health":
                return self._send_json({"ok": True, "app": "LyricOS", "version": APP_VERSION, "ffmpeg": bool(find_ffmpeg())})

            if path == "/api/auth/session":
                return self._send_json(SERVICE.get_session())

            if path == "/api/auth/qr/poll":
                unikey = (qs.get("unikey") or [""])[0]
                return self._send_json(SERVICE.qr_poll(unikey))

            if path == "/api/cloud/cache":
                return self._send_json({"cache": SERVICE.get_cached_scan()})

            if path == "/api/lyric/get":
                sid = int((qs.get("id") or ["0"])[0])
                title_hint = (qs.get("title") or [""])[0]
                return self._send_json(SERVICE.get_track_lyric(sid, title_hint=title_hint))

            if path == "/api/audio/stream":
                sid = int((qs.get("id") or ["0"])[0])
                title_hint = (qs.get("title") or [""])[0]
                if not sid:
                    return self._send_json({"error": "缺少 songId"}, status=400)
                if not SERVICE.get_session().get("logged_in"):
                    return self._send_json({"error": "请先扫码登录网易云音乐以调取云盘音频"}, status=401)
                raw, ctype, _, resolved_sid = SERVICE.get_playable_audio_stream(sid, title_hint=title_hint)
                return self._send_range_bytes(raw, ctype, extra_headers={"X-Resolved-Song-Id": str(resolved_sid)})

            if path == "/api/search":
                q = (qs.get("q") or [""])[0]
                artist_mode = (qs.get("artist_mode") or ["0"])[0] in ("1", "true", "True")
                limit = min(20, max(1, int((qs.get("limit") or ["10"])[0])))
                return self._send_json({"items": SERVICE.search_catalog(q, artist_mode=artist_mode, limit=limit)})

            if path == "/api/tasks":
                return self._send_json({"tasks": SERVICE.list_tasks()})

            if path.startswith("/api/tasks/"):
                tid = path.split("/")[-1]
                t = SERVICE.get_task(tid)
                return self._send_json({"task": t}, status=200 if t else 404)

            if path == "/api/backups":
                return self._send_json({"backups": SERVICE.list_backups()})

            if path.startswith("/api/backups/download/"):
                name = urllib.parse.unquote(path[len("/api/backups/download/"):])
                if "/" in name or "\\" in name or ".." in name:
                    return self._send_json({"error": "非法文件名"}, status=400)
                fp = SERVICE.backups_dir / name
                if not fp.exists():
                    return self._send_json({"error": "文件不存在"}, status=404)
                return self._send_bytes(fp.read_bytes(), "application/json; charset=utf-8", download_name=name)

            # Static files from web/
            rel = "index.html" if path in ("/", "") else path.lstrip("/")
            if ".." in rel:
                return self._send_json({"error": "Forbidden"}, status=403)
            fp = WEB_DIR / rel
            if not fp.is_file():
                fp = WEB_DIR / "index.html"
            ctype, _ = mimetypes.guess_type(str(fp))
            if fp.suffix == ".js": ctype = "application/javascript; charset=utf-8"
            elif fp.suffix == ".css": ctype = "text/css; charset=utf-8"
            elif fp.suffix == ".html": ctype = "text/html; charset=utf-8"
            elif fp.suffix == ".svg": ctype = "image/svg+xml"
            elif fp.suffix == ".ico": ctype = "image/x-icon"
            return self._send_bytes(fp.read_bytes(), ctype or "application/octet-stream")
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            return
        except Exception as e:
            sys.stdout.write(f"[LyricOS] GET {path} ERROR: {e}\n")
            sys.stdout.flush()
            return self._send_json({"error": str(e)}, status=500)

    def _drain_body(self):
        clen = int(self.headers.get("Content-Length") or "0")
        if clen > 0:
            self.rfile.read(clen)

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            if path == "/api/auth/qr/init":
                self._drain_body()
                return self._send_json(SERVICE.qr_init())

            if path == "/api/auth/logout":
                self._drain_body()
                return self._send_json(SERVICE.logout())

            if path == "/api/cloud/scan":
                self._drain_body()
                tid = SERVICE.start_cloud_scan()
                return self._send_json({"taskId": tid})

            if path == "/api/cloud/match":
                body = self._read_json_body()
                res = SERVICE.match_single(int(body["cloudSongId"]), int(body["targetSongId"]))
                return self._send_json(res)

            if path == "/api/lrc/shift":
                body = self._read_json_body()
                shifted = shift_lrc_timestamps(body.get("lyric") or "", float(body.get("delta") or 0))
                return self._send_json({"lyric": shifted})

            if path == "/api/lrc/merge":
                body = self._read_json_body()
                merged = merge_bilingual_lrc(
                    body.get("lyric") or "",
                    body.get("tlyric") or "",
                    mode=body.get("mode") or "inline",
                )
                return self._send_json({"lyric": merged})

            if path == "/api/lrc/strip":
                body = self._read_json_body()
                return self._send_json({"lyric": strip_bilingual_lrc(body.get("lyric") or "")})

            if path == "/api/lrc/translate":
                body = self._read_json_body()
                res = translate_lrc_to_zh(
                    body.get("lyric") or "",
                    mode=body.get("mode") or "inline",
                )
                return self._send_json(res)

            if path == "/api/studio/inspect":
                meta, raw = self._read_framed_binary()
                fname = meta.get("filename") or "audio.mp3"
                return self._send_json(SERVICE.inspect_uploaded_audio(raw, fname))

            if path == "/api/studio/export":
                meta, raw = self._read_framed_binary()
                fname = meta.get("filename") or "audio.mp3"
                ext = Path(fname).suffix.lower().lstrip(".")
                cloud_sid = meta.get("cloudSongId")
                if not raw and cloud_sid:
                    if not SERVICE.get_session().get("logged_in"):
                        return self._send_json({"error": "请先扫码登录网易云音乐"}, status=401)
                    raw, pulled_ext = SERVICE.download_cloud_audio(SERVICE._new_client(), int(cloud_sid))
                    ext = pulled_ext or ext or "mp3"
                if not raw:
                    return self._send_json({"error": "请先拖入本地音频文件，或绑定云盘原音源"}, status=400)
                cover_bytes, cover_mime = self._decode_cover_meta(meta)
                out_bytes, out_ext, converted = prepare_and_embed_audio(
                    raw, ext,
                    meta.get("lyrics") or "",
                    meta.get("title") or "",
                    meta.get("artist") or "",
                    meta.get("album") or "",
                    cover_bytes=cover_bytes,
                    cover_mime=cover_mime,
                )
                out_name = f"{meta.get('title') or Path(fname).stem}.{out_ext}"
                ctype = "audio/flac" if out_ext == "flac" else "audio/mpeg"
                return self._send_bytes(
                    out_bytes, ctype, download_name=out_name,
                    extra_headers={
                        "X-Output-Ext": out_ext,
                        "X-Converted": "1" if converted else "0",
                        "X-Has-Cover": "1" if cover_bytes else "0",
                    },
                )

            if path == "/api/studio/upload":
                meta, raw = self._read_framed_binary()
                if not SERVICE.get_session().get("logged_in"):
                    return self._send_json({"error": "登录状态已失效，请重新扫码登录网易云音乐"}, status=401)
                fname = meta.get("filename") or "audio.mp3"
                cover_bytes, cover_mime = self._decode_cover_meta(meta)
                tid = SERVICE.start_studio_upload(
                    raw_bytes=raw,
                    filename=fname,
                    title=meta.get("title") or "",
                    artist=meta.get("artist") or "",
                    album=meta.get("album") or "",
                    lyrics=meta.get("lyrics") or "",
                    replace_old_sid=meta.get("replaceOldSid"),
                    sync_playlists=bool(meta.get("syncPlaylists", True)),
                    delete_old=bool(meta.get("deleteOld", False)),
                    cloud_source_sid=meta.get("cloudSongId") or meta.get("replaceOldSid"),
                    cover_bytes=cover_bytes,
                    cover_mime=cover_mime,
                )
                return self._send_json({"taskId": tid})

            if path == "/api/batch/embed":
                body = self._read_json_body()
                if not SERVICE.get_session().get("logged_in"):
                    return self._send_json({"error": "登录状态已失效，请重新扫码登录网易云音乐"}, status=401)
                tid = SERVICE.start_batch_embed_reupload(
                    items=body.get("items") or [],
                    local_dir=body.get("localDir") or "",
                    sync_playlists=bool(body.get("syncPlaylists", True)),
                    delete_old=bool(body.get("deleteOld", True)),
                )
                return self._send_json({"taskId": tid})

            if path == "/api/batch/match_lyric":
                body = self._read_json_body()
                res = SERVICE.auto_match_lyric_for_track(
                    title=body.get("title") or "",
                    artist=body.get("artist") or "",
                    album=body.get("album") or "",
                    filename=body.get("filename") or "",
                    prefer_bilingual=bool(body.get("preferBilingual", True)),
                    bilingual_mode=body.get("bilingualMode") or "inline",
                    force_artist_mode=bool(body.get("forceArtistMode", False)),
                )
                return self._send_json(res)

            if path == "/api/batch/local/create":
                self._drain_body()
                if not SERVICE.get_session().get("logged_in"):
                    return self._send_json({"error": "登录状态已失效，请重新扫码登录网易云音乐"}, status=401)
                return self._send_json({"batchId": SERVICE.create_local_batch()})

            if path == "/api/batch/local/add_item":
                meta, raw = self._read_framed_binary()
                if not SERVICE.get_session().get("logged_in"):
                    return self._send_json({"error": "登录状态已失效，请重新扫码登录网易云音乐"}, status=401)
                res = SERVICE.add_local_batch_item(
                    batch_id=meta.get("batchId") or "",
                    index=int(meta.get("index") or 0),
                    raw_bytes=raw,
                    meta=meta,
                )
                return self._send_json(res)

            if path == "/api/batch/local/start":
                body = self._read_json_body()
                if not SERVICE.get_session().get("logged_in"):
                    return self._send_json({"error": "登录状态已失效，请重新扫码登录网易云音乐"}, status=401)
                tid = SERVICE.start_local_batch_upload(
                    batch_id=body.get("batchId") or "",
                    skip_without_lyrics=bool(body.get("skipWithoutLyrics", False)),
                )
                return self._send_json({"taskId": tid})

            if path == "/api/batch/local/cancel":
                body = self._read_json_body()
                SERVICE.cancel_local_batch(body.get("batchId") or "")
                return self._send_json({"ok": True})

            return self._send_json({"error": "Not found"}, status=404)
        except Exception as e:
            sys.stdout.write(f"[LyricOS] POST {path} ERROR: {e}\n")
            sys.stdout.flush()
            return self._send_json({"error": str(e)}, status=500)


def pick_port(preferred: int = 8765) -> int:
    for p in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    return preferred

def main():
    parser = argparse.ArgumentParser(description="LyricOS Local Web App")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()

    port = pick_port(args.port)
    url = f"http://127.0.0.1:{port}"
    server = ThreadingHTTPServer(("127.0.0.1", port), LyricOSHandler)
    print(f"==========================================")
    print(f"  LyricOS 本地浏览器服务已启动")
    print(f"  访问地址: {url}")
    print(f"  关闭此窗口即可停止服务")
    print(f"==========================================", flush=True)

    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭 LyricOS...", flush=True)
        server.shutdown()

if __name__ == "__main__":
    main()
