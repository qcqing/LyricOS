from __future__ import annotations

from collections import OrderedDict
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import threading
import time
import unicodedata
import uuid
import requests
from pathlib import Path

from .ncm_eapi import NeteaseEAPI
from .qr_gen import qr_data_url
from .audio_embed import (
    ALL_SUPPORTED_AUDIO_EXTS,
    convert_audio_via_ffmpeg,
    detect_real_ext,
    find_ffmpeg,
    prepare_and_embed_audio,
    read_audio_metadata,
)
from .lrc_bilingual import (
    has_valid_translation,
    merge_bilingual_lrc,
)

INSTRUMENTAL_RE = re.compile(r"\(伴奏\)|钢琴演奏版|出金BGM|メインテーマ|Main Title|纯音乐|Instrumental|Off Vocal|单词", re.I)

def _norm(s: str) -> str:
    if not s:
        return ""
    s = unicodedata.normalize("NFKC", s).lower()
    return re.sub(r"[\s\-_·•・~～!！?？,，.。'\"`‘’“”()（）\[\]【】《》/\\&+：:]", "", s)

def has_real_lyrics(lrc_text: str):
    if not lrc_text:
        return False, 0, "无歌词"
    s = lrc_text.strip()
    if not s:
        return False, 0, "无歌词"
    if "纯音乐，请欣赏" in s or "纯音乐,请欣赏" in s:
        return False, 0, "纯音乐"
    ts = re.findall(r"\[\d{2}:\d{2}", s)
    if len(ts) >= 3:
        return True, len(ts), f"{len(ts)} 行滚动歌词"
    lines = [ln.strip() for ln in s.splitlines() if ln.strip() and not ln.strip().startswith(("作词", "作曲", "编曲", "制作人"))]
    if len(lines) >= 4:
        return True, len(lines), f"{len(lines)} 行纯文本歌词"
    return False, 0, "无有效歌词"

def shift_lrc_timestamps(lrc_text: str, delta_seconds: float) -> str:
    def _repl(m):
        mm = int(m.group(1))
        ss = int(m.group(2))
        frac = m.group(3) or "00"
        ms = int(frac.ljust(3, "0")[:3])
        total_ms = max(0, int(round((mm * 60 + ss) * 1000 + ms + delta_seconds * 1000)))
        n_mm = total_ms // 60000
        n_ss = (total_ms % 60000) // 1000
        n_cs = (total_ms % 1000) // 10
        return f"[{n_mm:02d}:{n_ss:02d}.{n_cs:02d}]"
    return re.sub(r"\[(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]", _repl, lrc_text)

def nos_upload_chunked(audio_bytes: bytes, bucket: str, obj_key: str, nos_token: str, ctype: str, progress_cb=None, chunk_size: int = 4 * 1024 * 1024):
    size = len(audio_bytes)
    offset = 0
    ctx = None
    host = "http://45.127.129.8"
    while offset < size:
        end = min(offset + chunk_size, size)
        chunk = audio_bytes[offset:end]
        complete = "true" if end >= size else "false"
        url = f"{host}/{bucket}/{obj_key}?offset={offset}&complete={complete}&version=1.0"
        if ctx:
            url += f"&context={ctx}"
        c_md5 = hashlib.md5(chunk).hexdigest()
        last_err = None
        for attempt in range(1, 5):
            try:
                resp = requests.post(
                    url,
                    data=chunk,
                    headers={
                        "x-nos-token": nos_token,
                        "Content-MD5": c_md5,
                        "Content-Type": ctype,
                        "Content-Length": str(len(chunk)),
                        "Connection": "close",
                    },
                    timeout=(15, 90),
                )
                if resp.status_code != 200:
                    raise RuntimeError(f"NOS 分片上传失败 HTTP {resp.status_code}")
                j = resp.json()
                ctx = j.get("context") or ctx
                offset = j.get("offset", end)
                if progress_cb:
                    progress_cb(min(offset, size), size)
                last_err = None
                break
            except Exception as e:
                last_err = e
                time.sleep(1.8 * attempt)
        if last_err is not None:
            raise last_err


class LyricOSService:
    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir = self.data_dir / "backups"
        self.backups_dir.mkdir(parents=True, exist_ok=True)
        self.staging_dir = self.data_dir / "_staging"
        self.staging_dir.mkdir(parents=True, exist_ok=True)
        self._cleanup_stale_staging()
        self.cookie_file = str(self.data_dir / "session.json")
        self.scan_cache_file = self.data_dir / "last_scan.json"
        self.lock = threading.Lock()
        self.qr_sessions = {}  # unikey -> NeteaseEAPI instance
        self.tasks = {}        # task_id -> task state dict
        self.audio_cache = OrderedDict()  # song_id -> (bytes, content_type, ext)
        self.lyric_cache = OrderedDict()  # song_id -> lyric response dict
        self._audio_inflight = {}         # song_id -> threading.Event (dedup concurrent downloads)
        self.replaced_id_map = {}         # old_song_id -> latest_new_song_id
        self.user_info = None
        self._last_session_try = 0.0
        self._load_existing_session()

    def _new_client(self) -> NeteaseEAPI:
        return NeteaseEAPI(cookie_file=self.cookie_file)

    def _load_existing_session(self):
        self._last_session_try = time.time()
        if os.path.exists(self.cookie_file):
            try:
                cli = self._new_client()
                acc = cli.eapi_request("/api/nuser/account/get", {}, timeout=15, retries=2)
                profile = acc.get("profile") or {}
                if profile.get("userId"):
                    self.user_info = {
                        "logged_in": True,
                        "uid": profile["userId"],
                        "nickname": profile.get("nickname", ""),
                        "avatarUrl": profile.get("avatarUrl", ""),
                    }
                    return
            except Exception as e:
                print(f"[LyricOS] 恢复本地登录态暂未成功（稍后将自动重试）: {e}", flush=True)
                self.user_info = None

    def get_session(self):
        if self.user_info and self.user_info.get("logged_in"):
            return self.user_info
        # Self-heal: if session.json exists on disk (e.g. transient startup network hiccup), retry restoring it
        if os.path.exists(self.cookie_file) and (time.time() - self._last_session_try) >= 3.0:
            with self.lock:
                if not (self.user_info and self.user_info.get("logged_in")) and (time.time() - self._last_session_try) >= 3.0:
                    self._load_existing_session()
            if self.user_info and self.user_info.get("logged_in"):
                return self.user_info
        return {"logged_in": False, "uid": None, "nickname": "", "avatarUrl": ""}

    def logout(self):
        cli = self._new_client()
        cli.clear_cookies()
        self.user_info = None
        return {"ok": True}

    def qr_init(self):
        cli = NeteaseEAPI(cookie_file=self.cookie_file)
        res = cli.eapi_request("/api/login/qrcode/unikey", {"type": 1}, timeout=15)
        if res.get("code") != 200 or not res.get("unikey"):
            raise RuntimeError(f"获取二维码失败: {res}")
        unikey = res["unikey"]
        url = f"https://music.163.com/login?codekey={unikey}"
        with self.lock:
            self.qr_sessions[unikey] = cli
        return {"unikey": unikey, "qr_data_url": qr_data_url(url, scale=8, border=3)}

    def qr_poll(self, unikey: str):
        with self.lock:
            cli = self.qr_sessions.get(unikey)
        if not cli:
            return {"code": 800, "message": "二维码已失效，请刷新"}
        res = cli.eapi_request("/api/login/qrcode/client/login", {"type": 1, "key": unikey}, timeout=15, retries=1)
        code = res.get("code")
        if code == 803:
            cli.save_cookies()
            acc = cli.eapi_request("/api/nuser/account/get", {}, timeout=15)
            profile = acc.get("profile") or {}
            self.user_info = {
                "logged_in": True,
                "uid": profile.get("userId") or (acc.get("account") or {}).get("id"),
                "nickname": profile.get("nickname", "网易云用户"),
                "avatarUrl": profile.get("avatarUrl", ""),
            }
            with self.lock:
                self.qr_sessions.pop(unikey, None)
            return {"code": 803, "message": "登录成功", "user": self.user_info}
        if code == 800:
            with self.lock:
                self.qr_sessions.pop(unikey, None)
        return {"code": code, "message": res.get("message", "")}

    # --- Task management ---
    def _create_task(self, kind: str, title: str, total: int = 0) -> str:
        tid = uuid.uuid4().hex[:10]
        with self.lock:
            self.tasks[tid] = {
                "id": tid,
                "kind": kind,
                "title": title,
                "status": "running",
                "done": 0,
                "total": total,
                "message": "正在初始化...",
                "logs": [],
                "result": None,
                "created_at": time.time(),
                "updated_at": time.time(),
            }
        return tid

    def _update_task(self, tid: str, **kwargs):
        with self.lock:
            t = self.tasks.get(tid)
            if not t:
                return
            log_line = kwargs.pop("log", None)
            t.update(kwargs)
            t["updated_at"] = time.time()
            if log_line:
                ts = time.strftime("%H:%M:%S")
                t["logs"].append(f"[{ts}] {log_line}")
                if len(t["logs"]) > 200:
                    t["logs"] = t["logs"][-200:]

    def get_task(self, tid: str):
        with self.lock:
            t = self.tasks.get(tid)
            return dict(t) if t else None

    def list_tasks(self):
        with self.lock:
            items = sorted(self.tasks.values(), key=lambda x: x["created_at"], reverse=True)[:15]
            return [dict(x) for x in items]

    def get_cached_scan(self):
        if self.scan_cache_file.exists():
            try:
                return json.loads(self.scan_cache_file.read_text(encoding="utf-8"))
            except Exception:
                return None
        return None

    def _save_scan_cache(self, data: dict):
        tmp = self.scan_cache_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.scan_cache_file)

    # --- Full Cloud Drive Scan ---
    def start_cloud_scan(self):
        if not self.get_session().get("logged_in"):
            raise RuntimeError("请先扫码登录网易云音乐")
        tid = self._create_task("scan", "云盘全量歌词体检")
        threading.Thread(target=self._run_cloud_scan, args=(tid,), daemon=True).start()
        return tid

    def _run_cloud_scan(self, tid: str):
        try:
            cli = self._new_client()
            uid = self.user_info["uid"]
            all_raw = []
            offset = 0
            while True:
                res = cli.eapi_request("/api/v1/cloud/get", {"limit": 200, "offset": offset})
                if res.get("code") != 200:
                    raise RuntimeError(f"拉取云盘列表失败: {res}")
                batch = res.get("data") or []
                all_raw.extend(batch)
                total = res.get("count", len(all_raw))
                self._update_task(tid, total=total, message=f"正在拉取云盘目录 ({len(all_raw)}/{total})...")
                if not res.get("hasMore") or not batch:
                    break
                offset += len(batch)

            total = len(all_raw)
            self._update_task(tid, total=total, done=0, message=f"共 {total} 首，开始并发检测官方与云盘私有歌词...", log=f"获取到 {total} 首云盘歌曲")
            results = [None] * total
            done_lock = threading.Lock()
            done_cnt = [0]

            def check_one(idx_item):
                idx, item = idx_item
                wcli = self._new_client()
                sid = item.get("songId")
                sname = item.get("songName") or ""
                artist = item.get("artist") or ""
                album = item.get("album") or ""
                fname = item.get("fileName") or ""
                simple = item.get("simpleSong") or {}
                al = simple.get("al") or {}
                pic_url = al.get("picUrl") or ""
                ar_list = simple.get("ar") or []
                display_artist = artist or "/".join(a.get("name", "") for a in ar_list if a.get("name")) or "未知歌手"
                display_album = album or al.get("name") or "未知专辑"
                match_type = item.get("matchType") or "unmatched"

                std_lrc = ""
                try:
                    lr = wcli.eapi_request("/api/song/lyric", {"id": sid, "lv": -1, "tv": -1, "rv": -1}, timeout=20, retries=2)
                    std_lrc = (lr.get("lrc") or {}).get("lyric") or ""
                except Exception:
                    pass
                std_ok, std_lines, std_info = has_real_lyrics(std_lrc)

                status = "missing"
                lyric_lines = 0
                lyric_info = std_info
                if std_ok:
                    status = "official"
                    lyric_lines = std_lines
                else:
                    cl_lrc = ""
                    try:
                        clr = wcli.eapi_request("/api/cloud/lyric/get", {"userId": uid, "songId": sid, "lv": 0, "kv": 0, "tv": 0}, timeout=20, retries=2)
                        lv = clr.get("lrc")
                        if isinstance(lv, dict):
                            lv = lv.get("lyric") or ""
                        cl_lrc = lv or ""
                    except Exception:
                        pass
                    cl_ok, cl_lines, cl_info = has_real_lyrics(cl_lrc)
                    if cl_ok:
                        status = "cloud_private"
                        lyric_lines = cl_lines
                        lyric_info = f"云盘私有 · {cl_info}"
                    elif std_info == "纯音乐" or INSTRUMENTAL_RE.search(f"{sname} {fname}"):
                        status = "instrumental"
                        lyric_info = "纯音乐/BGM"

                results[idx] = {
                    "songId": sid,
                    "songName": sname or Path(fname).stem,
                    "artist": display_artist,
                    "album": display_album,
                    "fileName": fname,
                    "fileSize": item.get("fileSize", 0),
                    "bitrate": item.get("bitrate", 0),
                    "addTime": item.get("addTime", 0),
                    "matchType": match_type,
                    "picUrl": pic_url,
                    "status": status,
                    "lyricLines": lyric_lines,
                    "lyricInfo": lyric_info,
                }
                with done_lock:
                    done_cnt[0] += 1
                    c = done_cnt[0]
                if c % 15 == 0 or c == total:
                    self._update_task(tid, done=c, message=f"正在检测歌词状态 ({c}/{total})...")

            with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
                list(ex.map(check_one, enumerate(all_raw)))

            counts = {"official": 0, "cloud_private": 0, "missing": 0, "instrumental": 0}
            for r in results:
                counts[r["status"]] = counts.get(r["status"], 0) + 1
            vocal_total = max(1, total - counts["instrumental"])
            coverage = round((counts["official"] + counts["cloud_private"]) * 100.0 / vocal_total, 1)

            payload = {
                "uid": uid,
                "nickname": self.user_info["nickname"],
                "scanned_at": time.time(),
                "total": total,
                "counts": counts,
                "coverage": min(100.0, coverage),
                "songs": results,
            }
            self._save_scan_cache(payload)
            self._update_task(
                tid,
                status="done",
                done=total,
                message=f"体检完成：共 {total} 首，已有歌词 {counts['official']+counts['cloud_private']} 首，待修复 {counts['missing']} 首",
                log=f"体检完成：官方词 {counts['official']} / 云盘私有词 {counts['cloud_private']} / 缺失 {counts['missing']} / 纯音乐 {counts['instrumental']}",
                result={"counts": counts, "total": total, "coverage": payload["coverage"]},
            )
        except Exception as e:
            self._update_task(tid, status="error", message=f"体检失败: {e}", log=f"错误: {e}")

    # --- Lyric Preview & Catalog Search ---
    def _resolve_stale_cloud_id(self, cli: NeteaseEAPI, stale_sid: int, title_hint: str = "") -> int | None:
        """If a cached cloud songId returned 404 (e.g. replaced by a newer upload), locate the latest live songId by title and auto-patch cache."""
        if not self.get_session().get("logged_in"):
            return None
        title = (title_hint or "").strip()
        cache = self.get_cached_scan()
        if not title and cache:
            hit_c = next((s for s in (cache.get("songs") or []) if int(s.get("songId") or 0) == int(stale_sid)), None)
            if hit_c:
                title = (hit_c.get("songName") or "").strip()
        if not title:
            return None
        norm_t = _norm(title)
        if not norm_t:
            return None

        live_item = None
        for offset in (0, 50, 100):
            try:
                res = cli.eapi_request("/api/v1/cloud/get", {"limit": 50, "offset": offset}, timeout=15, retries=1)
                batch = res.get("data") or []
            except Exception:
                break
            for it in batch:
                if _norm(it.get("songName") or "") == norm_t and it.get("songId"):
                    live_item = it
                    break
            if live_item or not res.get("hasMore") or not batch:
                break

        if not live_item:
            return None
        new_sid = int(live_item["songId"])
        if new_sid == int(stale_sid):
            return None

        with self.lock:
            self.replaced_id_map[int(stale_sid)] = new_sid
        # Auto-heal local scan cache so subsequent clicks use the fresh songId directly
        if cache:
            changed = False
            for s in (cache.get("songs") or []):
                if int(s.get("songId") or 0) == int(stale_sid):
                    s["songId"] = new_sid
                    if live_item.get("fileName"):
                        s["fileName"] = live_item["fileName"]
                    changed = True
            if changed:
                try:
                    self._save_scan_cache(cache)
                except Exception:
                    pass
        print(f"[LyricOS] 自动修复过期云盘 songId: {stale_sid} -> {new_sid} ({title})", flush=True)
        return new_sid

    def get_track_lyric(self, song_id: int, title_hint: str = ""):
        sid = self.resolve_latest_song_id(int(song_id))
        with self.lock:
            cached = self.lyric_cache.get(sid)
            if cached is not None:
                self.lyric_cache.move_to_end(sid)
                return dict(cached)

        cli = self._new_client()

        def _query(target_sid: int):
            lr = cli.eapi_request("/api/song/lyric", {"id": target_sid, "lv": -1, "tv": -1, "rv": -1}, timeout=20)
            std = (lr.get("lrc") or {}).get("lyric") or ""
            tlyric = (lr.get("tlyric") or {}).get("lyric") or ""
            ok, lines, info = has_real_lyrics(std)
            if ok:
                has_tr = has_valid_translation(tlyric)
                bilingual = merge_bilingual_lrc(std, tlyric, mode="interleave") if has_tr else std
                return {
                    "source": "official",
                    "lyric": std,
                    "tlyric": tlyric if has_tr else "",
                    "bilingualLyric": bilingual,
                    "hasTranslation": has_tr,
                    "lines": lines,
                    "info": f"{info}（含官方中文译文）" if has_tr else info,
                    "resolvedSongId": target_sid,
                }
            if self.get_session().get("logged_in"):
                uid = self.user_info["uid"]
                try:
                    clr = cli.eapi_request("/api/cloud/lyric/get", {"userId": uid, "songId": target_sid, "lv": 0, "kv": 0, "tv": 0}, timeout=20)
                    cl = clr.get("lrc")
                    if isinstance(cl, dict):
                        cl = cl.get("lyric") or ""
                    cok, clines, cinfo = has_real_lyrics(cl or "")
                    if cok:
                        return {
                            "source": "cloud_private",
                            "lyric": cl,
                            "tlyric": "",
                            "lines": clines,
                            "info": f"云盘私有 · {cinfo}",
                            "resolvedSongId": target_sid,
                        }
                except Exception:
                    pass
            return {"source": "none", "lyric": std, "tlyric": tlyric, "lines": 0, "info": info, "resolvedSongId": target_sid}

        res = _query(sid)
        if res["source"] == "none":
            live_sid = self._resolve_stale_cloud_id(cli, sid, title_hint=title_hint)
            if live_sid and live_sid != sid:
                res = _query(live_sid)
        if res.get("source") != "none":
            cache_sid = int(res.get("resolvedSongId") or sid)
            with self.lock:
                self.lyric_cache[cache_sid] = dict(res)
                self.lyric_cache.move_to_end(cache_sid)
                while len(self.lyric_cache) > 40:
                    self.lyric_cache.popitem(last=False)
        return res

    def search_catalog(self, query: str, artist_mode: bool = False, limit: int = 10):
        query = (query or "").strip()
        if not query:
            return []
        cli = self._new_client()

        # Support direct NetEase Song ID or URL paste
        m_id = re.search(r"(?:song\?id=|^)(\d{5,12})$", query)
        if m_id:
            sid = int(m_id.group(1))
            det = cli.eapi_request("/api/v3/song/detail", {"c": json.dumps([{"id": sid}])}, timeout=20)
            songs = det.get("songs") or []
            return self._enrich_search_songs(cli, songs)

        if artist_mode:
            # Query format: "歌手名 歌名" (e.g. "周杰伦 晴天") -> pulls artist official albums to bypass search delisting!
            parts = query.split(None, 1)
            artist_kw = parts[0]
            song_kw = parts[1] if len(parts) > 1 else ""
            ar_res = cli.eapi_request("/api/cloudsearch/pc", {"s": artist_kw, "type": 100, "limit": 3, "offset": 0}, timeout=20)
            artists = (ar_res.get("result") or {}).get("artists") or []
            if not artists and "周杰伦" in artist_kw:
                artists = [{"id": 6452, "name": "周杰伦"}]
            if not artists:
                return []
            aid = artists[0]["id"]
            albs = []
            off = 0
            while off < 100:
                ares = cli.eapi_request(f"/api/artist/albums/{aid}", {"limit": 50, "offset": off}, timeout=20)
                b = ares.get("hotAlbums") or []
                albs.extend(b)
                if not ares.get("more") or not b:
                    break
                off += len(b)
            matched_songs = []
            ns = _norm(song_kw)
            # Prioritize studio albums over live/compilation albums
            albs_sorted = sorted(
                albs,
                key=lambda a: (1 if re.search(r"live|演唱会|精选|伴奏", a.get("name", ""), re.I) else 0),
            )
            for alb in albs_sorted[:45]:
                try:
                    ad = cli.eapi_request(f"/api/v1/album/{alb['id']}", {}, timeout=15, retries=1)
                    for s in (ad.get("songs") or []):
                        if not ns or ns in _norm(s.get("name", "")) or _norm(s.get("name", "")) in ns:
                            matched_songs.append(s)
                            if len(matched_songs) >= limit:
                                break
                except Exception:
                    continue
                if len(matched_songs) >= limit:
                    break
            return self._enrich_search_songs(cli, matched_songs[:limit])

        res = cli.eapi_request("/api/cloudsearch/pc", {"s": query, "type": 1, "limit": limit, "offset": 0}, timeout=20)
        songs = (res.get("result") or {}).get("songs") or []
        return self._enrich_search_songs(cli, songs)

    def _enrich_search_songs(self, cli: NeteaseEAPI, songs: list):
        out = []
        def fetch_one(s):
            wcli = self._new_client()
            sid = s["id"]
            lrc = ""
            tlrc = ""
            try:
                lr = wcli.eapi_request("/api/song/lyric", {"id": sid, "lv": -1, "tv": -1, "rv": -1}, timeout=20, retries=2)
                lrc = (lr.get("lrc") or {}).get("lyric") or ""
                tlrc = (lr.get("tlyric") or {}).get("lyric") or ""
            except Exception:
                pass
            ok, lines, info = has_real_lyrics(lrc)
            has_tr = ok and has_valid_translation(tlrc)
            al = s.get("al") or {}
            return {
                "id": sid,
                "name": s.get("name", ""),
                "artist": "/".join(a.get("name", "") for a in (s.get("ar") or []) if a.get("name")),
                "album": al.get("name", ""),
                "picUrl": al.get("picUrl", ""),
                "durationSec": int((s.get("dt") or 0) // 1000),
                "hasLyrics": ok,
                "hasTranslation": has_tr,
                "lyricLines": lines,
                "lyricInfo": info,
                "lyric": lrc if ok else "",
                "tlyric": tlrc if has_tr else "",
            }
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
            out = list(ex.map(fetch_one, songs))
        return out

    # --- Cloud Match ---
    def match_single(self, cloud_song_id: int, target_song_id: int):
        if not self.get_session().get("logged_in"):
            raise RuntimeError("请先扫码登录")
        cli = self._new_client()
        uid = self.user_info["uid"]
        res = cli.eapi_request("/api/cloud/user/song/match", {
            "userId": uid,
            "songId": int(cloud_song_id),
            "adjustSongId": int(target_song_id),
        })
        if res.get("code") == 200 and res.get("data"):
            # Refresh cached scan item if present
            self._patch_scan_cache_after_match(int(cloud_song_id), int(target_song_id), res.get("matchData") or {})
            return {"ok": True, "message": "匹配成功，官方歌词与封面已全端同步", "newSongId": int(target_song_id)}
        msg = res.get("message") or "匹配失败"
        blocked = "不支持匹配" in str(msg)
        return {"ok": False, "copyright_blocked": blocked, "message": msg}

    def _patch_scan_cache_after_match(self, old_sid: int, new_sid: int, match_data: dict):
        cache = self.get_cached_scan()
        if not cache:
            return
        ss = match_data.get("simpleSong") or {}
        al = ss.get("al") or {}
        ar = "/".join(a.get("name", "") for a in (ss.get("ar") or []) if a.get("name"))
        for s in cache.get("songs", []):
            if s["songId"] == old_sid:
                s["songId"] = new_sid
                if ss.get("name"): s["songName"] = ss["name"]
                if ar: s["artist"] = ar
                if al.get("name"): s["album"] = al["name"]
                if al.get("picUrl"): s["picUrl"] = al["picUrl"]
                s["matchType"] = "matched"
                s["status"] = "official"
                s["lyricInfo"] = "已匹配官方曲库"
                break
        counts = {"official": 0, "cloud_private": 0, "missing": 0, "instrumental": 0}
        for s in cache.get("songs", []):
            counts[s["status"]] = counts.get(s["status"], 0) + 1
        cache["counts"] = counts
        vocal_total = max(1, len(cache["songs"]) - counts["instrumental"])
        cache["coverage"] = min(100.0, round((counts["official"] + counts["cloud_private"]) * 100.0 / vocal_total, 1))
        self._save_scan_cache(cache)

    def _patch_scan_cache_after_embed(self, deleted_old_sid, new_sid: int, title: str, artist: str, album: str, filename: str, lyric_lines: int):
        cache = self.get_cached_scan()
        if not cache:
            return
        songs = cache.get("songs", [])
        if deleted_old_sid:
            songs = [s for s in songs if s.get("songId") != int(deleted_old_sid)]
        # Update existing or insert newly published track at top
        existing = next((s for s in songs if s.get("songId") == int(new_sid)), None)
        entry = {
            "songId": int(new_sid),
            "songName": title or Path(filename).stem,
            "artist": artist or "未知歌手",
            "album": album or "未知专辑",
            "fileName": filename,
            "fileSize": 0,
            "picUrl": existing.get("picUrl", "") if existing else "",
            "matchType": "unmatched",
            "status": "cloud_private",
            "lyricLines": lyric_lines,
            "lyricInfo": f"{lyric_lines} 行滚动歌词" if lyric_lines else "已内嵌滚动歌词",
        }
        if existing:
            existing.update(entry)
        else:
            songs.insert(0, entry)
        cache["songs"] = songs
        counts = {"official": 0, "cloud_private": 0, "missing": 0, "instrumental": 0}
        for s in songs:
            counts[s["status"]] = counts.get(s["status"], 0) + 1
        cache["total"] = len(songs)
        cache["counts"] = counts
        vocal_total = max(1, len(songs) - counts["instrumental"])
        cache["coverage"] = min(100.0, round((counts["official"] + counts["cloud_private"]) * 100.0 / vocal_total, 1))
        self._save_scan_cache(cache)

    def resolve_latest_song_id(self, song_id: int) -> int:
        """Follow in-memory replacement chain old_sid -> new_sid so consecutive re-uploads never hit a deleted ID."""
        sid = int(song_id)
        seen = set()
        with self.lock:
            while sid in self.replaced_id_map and sid not in seen:
                seen.add(sid)
                sid = self.replaced_id_map[sid]
        return sid

    def download_cloud_audio(self, cli: NeteaseEAPI, song_id: int) -> tuple[bytes, str]:
        """Download the user's own cloud audio stream directly from NetEase Cloud Drive with multi-level fallback."""
        sid = self.resolve_latest_song_id(int(song_id))
        d0 = {}
        for lvl, enc in (("lossless", "flac"), ("exhigh", "mp3"), ("standard", "mp3")):
            u = cli.eapi_request("/api/song/enhance/player/url/v1", {
                "ids": json.dumps([sid]), "level": lvl, "encodeType": enc,
            })
            d0 = (u.get("data") or [{}])[0]
            if d0.get("url"):
                break
        if not d0.get("url"):
            code = d0.get("code")
            if code == 404:
                raise RuntimeError(f"云盘歌曲 songId={sid} 已不存在（可能刚被替换清理），请刷新「云盘体检」后重新选择最新曲目")
            raise RuntimeError(f"无法拉取云盘原音源（songId={sid}, code={code}，请确认登录状态或改用本地文件）")
        ext = (d0.get("type") or "mp3").lower().lstrip(".")
        dl_url = d0["url"].replace("http://", "https://")
        rr = requests.get(
            dl_url,
            headers={"User-Agent": "NeteaseMusicDesktop/3.1.41.205564", "Referer": "https://music.163.com/"},
            timeout=(15, 120),
        )
        rr.raise_for_status()
        return rr.content, ext

    def _put_audio_cache(self, sid: int, item: tuple[bytes, str, str]):
        with self.lock:
            self.audio_cache[sid] = item
            self.audio_cache.move_to_end(sid)
            max_bytes = 120 * 1024 * 1024
            while len(self.audio_cache) > 4 or (len(self.audio_cache) > 1 and sum(len(v[0]) for v in self.audio_cache.values()) > max_bytes):
                self.audio_cache.popitem(last=False)

    def _fetch_stream_url(self, cli: NeteaseEAPI, sid: int) -> dict:
        d0 = {}
        for lvl, enc in (("exhigh", "mp3"), ("standard", "mp3"), ("lossless", "flac")):
            u = cli.eapi_request("/api/song/enhance/player/url/v1", {
                "ids": json.dumps([sid]), "level": lvl, "encodeType": enc,
            })
            d0 = (u.get("data") or [{}])[0]
            if d0.get("url"):
                return d0
        return d0

    def get_playable_audio_stream(self, song_id: int, title_hint: str = "") -> tuple[bytes, str, str, int]:
        """
        Fetch & LRU-cache a browser-seekable audio stream for a NetEase cloud/catalog songId.
        Deduplicates concurrent requests for the same songId, auto-heals stale replaced cloud IDs on 404,
        and transcodes raw ADTS .aac / .wma / .ape streams to seekable MP3 via FFmpeg if available.
        """
        sid = self.resolve_latest_song_id(int(song_id))

        # Per-song in-flight deduplication so <audio> probes + waveform fetch never download the same track twice
        wait_ev = None
        my_ev = None
        while True:
            sid = self.resolve_latest_song_id(sid)
            with self.lock:
                cached = self.audio_cache.get(sid)
                if cached is not None:
                    self.audio_cache.move_to_end(sid)
                    return cached[0], cached[1], cached[2], sid
                wait_ev = self._audio_inflight.get(sid)
                if wait_ev is None:
                    my_ev = threading.Event()
                    self._audio_inflight[sid] = my_ev
                    break
            wait_ev.wait(timeout=125)
            # Re-check cache after in-flight fetch finishes (if it failed, loop will retry once)
            sid2 = self.resolve_latest_song_id(sid)
            with self.lock:
                cached2 = self.audio_cache.get(sid2)
                if cached2 is not None:
                    self.audio_cache.move_to_end(sid2)
                    return cached2[0], cached2[1], cached2[2], sid2
            # Previous in-flight attempt failed without caching; fall through to retry once or raise
            with self.lock:
                if self._audio_inflight.get(sid2) is None:
                    my_ev = threading.Event()
                    self._audio_inflight[sid2] = my_ev
                    sid = sid2
                    break

        orig_inflight_sid = sid
        try:
            cli = self._new_client()
            resolved_sid = sid
            d0 = self._fetch_stream_url(cli, resolved_sid)
            if not d0.get("url"):
                # Auto-heal stale cached songId (e.g. track was replaced/re-uploaded on Cloud Drive)
                live_sid = self._resolve_stale_cloud_id(cli, resolved_sid, title_hint=title_hint)
                if live_sid and live_sid != resolved_sid:
                    with self.lock:
                        cached_live = self.audio_cache.get(live_sid)
                        if cached_live is not None:
                            self.audio_cache.move_to_end(live_sid)
                            return cached_live[0], cached_live[1], cached_live[2], live_sid
                    resolved_sid = live_sid
                    d0 = self._fetch_stream_url(cli, resolved_sid)

            if not d0.get("url"):
                raise RuntimeError("无法获取该歌曲的网易云音频流（可能受版权限制或已被删除，建议刷新云盘体检或上传本地音频）")

            ext = (d0.get("type") or "mp3").lower().lstrip(".")
            dl_url = d0["url"].replace("http://", "https://")
            rr = requests.get(
                dl_url,
                headers={"User-Agent": "NeteaseMusicDesktop/3.1.41.205564", "Referer": "https://music.163.com/"},
                timeout=(15, 120),
            )
            rr.raise_for_status()
            raw = rr.content
            real_ext = detect_real_ext(raw, ext)

            # Ensure browser <audio> can cleanly seek (raw ADTS .aac / .wma / .ape cannot seek reliably)
            if real_ext not in ("mp3", "flac", "m4a", "mp4", "wav", "ogg", "opus", "webm") and find_ffmpeg():
                raw = convert_audio_via_ffmpeg(raw, real_ext, "mp3")
                real_ext = "mp3"

            ctype_map = {
                "mp3": "audio/mpeg",
                "flac": "audio/flac",
                "m4a": "audio/mp4",
                "mp4": "audio/mp4",
                "wav": "audio/wav",
                "ogg": "audio/ogg",
                "opus": "audio/ogg",
                "webm": "audio/webm",
                "aac": "audio/aac",
            }
            ctype = ctype_map.get(real_ext, "audio/mpeg")
            item = (raw, ctype, real_ext)
            self._put_audio_cache(resolved_sid, item)
            return raw, ctype, real_ext, resolved_sid
        finally:
            with self.lock:
                if self._audio_inflight.get(orig_inflight_sid) is my_ev:
                    self._audio_inflight.pop(orig_inflight_sid, None)
            if my_ev is not None:
                my_ev.set()

    # --- Studio: Embed & Direct Upload (with optional cloud pull, playlist migration & old cleanup) ---
    def inspect_uploaded_audio(self, raw_bytes: bytes, filename: str):
        ext = Path(filename).suffix.lower().lstrip(".")
        meta = read_audio_metadata(raw_bytes, ext)
        stem = Path(filename).stem
        guess_title, guess_artist = meta["title"], meta["artist"]
        if not guess_title:
            if " - " in stem:
                p0, p1 = stem.split(" - ", 1)
                guess_title, guess_artist = p0.strip(), p1.strip()
            else:
                guess_title = stem
        return {
            "filename": filename,
            "ext": ext,
            "size": len(raw_bytes),
            "title": guess_title,
            "artist": guess_artist,
            "album": meta["album"],
            "lyrics": meta["lyrics"],
            "hasCover": meta["has_cover"],
        }

    def start_studio_upload(self, raw_bytes: bytes, filename: str, title: str, artist: str, album: str, lyrics: str, replace_old_sid=None, sync_playlists: bool = True, delete_old: bool = False, cloud_source_sid=None, cover_bytes: bytes | None = None, cover_mime: str = ""):
        if not self.get_session().get("logged_in"):
            raise RuntimeError("请先扫码登录网易云音乐")
        if not raw_bytes and not (cloud_source_sid or replace_old_sid):
            raise RuntimeError("请先拖入本地音频文件，或从云盘列表选择歌曲「内嵌替换」")
        tid = self._create_task("studio_upload", f"内嵌歌词直传：{title or filename}", total=100)
        threading.Thread(
            target=self._run_studio_upload,
            args=(tid, raw_bytes, filename, title, artist, album, lyrics, replace_old_sid, sync_playlists, delete_old, cloud_source_sid, cover_bytes, cover_mime),
            daemon=True,
        ).start()
        return tid

    def _run_studio_upload(self, tid: str, raw_bytes: bytes, filename: str, title: str, artist: str, album: str, lyrics: str, replace_old_sid, sync_playlists: bool, delete_old: bool, cloud_source_sid=None, cover_bytes: bytes | None = None, cover_mime: str = ""):
        try:
            cli = self._new_client()
            uid = self.user_info["uid"]
            ext = Path(filename).suffix.lower().lstrip(".")

            if replace_old_sid:
                resolved_old = self.resolve_latest_song_id(int(replace_old_sid))
                if resolved_old != int(replace_old_sid):
                    self._update_task(tid, log=f"检测到旧 songId={replace_old_sid} 已被替换，自动切换到最新 songId={resolved_old}")
                    replace_old_sid = resolved_old
            if cloud_source_sid:
                cloud_source_sid = self.resolve_latest_song_id(int(cloud_source_sid))

            if not raw_bytes:
                src_sid = int(cloud_source_sid or replace_old_sid)
                self._update_task(tid, done=4, message="正在从你的网易云盘自动拉取原音源...", log=f"云盘直拉模式：拉取 songId={src_sid} 原音频")
                try:
                    raw_bytes, pulled_ext = self.download_cloud_audio(cli, src_sid)
                except Exception as pull_err:
                    # Fallback: if stale songId returned 404, try matching latest cloud song by title
                    if "已不存在" in str(pull_err) and title:
                        latest_list = (cli.eapi_request("/api/v1/cloud/get", {"limit": 30, "offset": 0}).get("data") or [])
                        norm_t = _norm(title)
                        hit = next((it for it in latest_list if _norm(it.get("songName") or "") == norm_t), None)
                        if hit and hit.get("songId"):
                            new_src = int(hit["songId"])
                            self._update_task(tid, log=f"旧 ID 已失效，自动定位到云盘最新同名曲目 songId={new_src}")
                            raw_bytes, pulled_ext = self.download_cloud_audio(cli, new_src)
                            if replace_old_sid:
                                replace_old_sid = new_src
                        else:
                            raise
                    else:
                        raise
                ext = pulled_ext or ext or "mp3"
                self._update_task(tid, done=8, message="已拉回云盘原音源，正在内嵌歌词...", log=f"已拉回云盘原音频（.{ext}，{len(raw_bytes)/1024/1024:.1f} MB）")
            else:
                self._update_task(tid, done=8, message="正在处理音频并内嵌歌词与标签...", log=f"源文件 {filename} ({len(raw_bytes)/1024/1024:.1f} MB)")

            lrc_clean = (lyrics or "").strip()
            if lrc_clean and not lrc_clean.endswith("\n"):
                lrc_clean += "\n"
            embedded, out_ext, converted = prepare_and_embed_audio(
                raw_bytes, ext, lrc_clean, title, artist, album,
                cover_bytes=cover_bytes, cover_mime=cover_mime,
            )
            if cover_bytes:
                self._update_task(tid, log=f"已无损嵌入自定义封面图（{len(cover_bytes)/1024:.1f} KB）")
            if converted:
                self._update_task(tid, done=12, message=f"已自动转换 .{ext} → .{out_ext.upper()} 并内嵌歌词", log=f"已通过 FFmpeg 将 .{ext} 自动转为 .{out_ext.upper()}（{len(embedded)/1024/1024:.1f} MB）并内嵌滚动歌词")
            md5 = hashlib.md5(embedded).hexdigest()
            size = len(embedded)
            bitrate_chk = "999000" if out_ext == "flac" else "320000"
            bitrate_info = "999" if out_ext == "flac" else "320"
            ctype = "audio/flac" if out_ext == "flac" else "audio/mpeg"
            safe_stem = re.sub(r'[\\/:*?"<>|]', "_", f"{title} - {artist}" if artist else title).strip() or Path(filename).stem
            upload_fname = f"{safe_stem}.{out_ext}"

            self._update_task(tid, done=15, message="检查网易云盘秒传状态...", log=f"内嵌完成 MD5={md5[:10]}...")
            chk = cli.eapi_request("/api/cloud/upload/check", {
                "bitrate": bitrate_chk, "ext": "", "length": size, "md5": md5, "songId": "0", "version": 1,
            })
            if chk.get("code") != 200:
                raise RuntimeError(f"云盘校验失败: {chk}")
            chk_sid = chk.get("songId")

            tok = cli.eapi_request("/api/nos/token/alloc", {
                "bucket": "jd-musicrep-privatecloud-audio-public",
                "ext": out_ext, "filename": safe_stem, "local": False, "nos_product": 3, "type": "audio", "md5": md5,
            })
            rt = tok.get("result") or {}
            bucket = rt.get("bucket") or "jd-musicrep-privatecloud-audio-public"
            obj_key = rt.get("objectKey", "").replace("/", "%2F")

            if chk.get("needUpload"):
                self._update_task(tid, done=20, message="正在分片直传至网易云盘...", log="开始 4MB 分片上传至 NOS")
                def on_prog(sent, tot):
                    pct = 20 + int((sent / max(1, tot)) * 50)
                    self._update_task(tid, done=pct, message=f"正在上传音频 ({sent/1024/1024:.1f} / {tot/1024/1024:.1f} MB)...")
                nos_upload_chunked(embedded, bucket, obj_key, rt["token"], ctype, progress_cb=on_prog)
                self._update_task(tid, done=72, message="音频上传完成，正在注册云盘信息...", log="NOS 分片上传完成")
            else:
                self._update_task(tid, done=72, message="触发云端秒传，正在发布...", log="命中秒传，跳过文件传输")

            cli2 = self._new_client()
            info = cli2.eapi_request("/api/upload/cloud/info/v2", {
                "md5": md5, "songid": str(chk_sid), "filename": upload_fname,
                "song": title or safe_stem, "album": album or "", "artist": artist or "",
                "bitrate": bitrate_info, "resourceId": str(rt.get("resourceId")),
            }, timeout=60)
            new_sid = info.get("songId")
            if info.get("code") != 200 or not new_sid:
                raise RuntimeError(f"云盘元数据注册失败: {info}")

            pub = cli2.eapi_request("/api/cloud/pub/v2", {"songid": str(new_sid)}, timeout=60)
            if pub.get("code") != 200:
                raise RuntimeError(f"云盘发布失败: {pub}")
            final_sid = int((pub.get("privateCloud") or {}).get("songId") or new_sid)
            self._update_task(tid, done=80, message="已发布至云盘，等待网易云服务端提取内嵌歌词...", log=f"发布成功 new_songId={final_sid}")

            # Verify cloud lyric extraction (up to 45s)
            lyric_ok = False
            lyric_lines = 0
            if lrc_clean:
                for step_i, wait_s in enumerate((5, 8, 12, 15), 1):
                    time.sleep(wait_s)
                    clr = cli2.eapi_request("/api/cloud/lyric/get", {"userId": uid, "songId": final_sid, "lv": 0, "kv": 0, "tv": 0})
                    gl = clr.get("lrc")
                    if isinstance(gl, dict): gl = gl.get("lyric") or ""
                    ok, lcnt, _ = has_real_lyrics(gl or "")
                    self._update_task(tid, done=80 + step_i * 4, message=f"核验云端滚动歌词中 ({step_i}/4)...")
                    if ok:
                        lyric_ok = True
                        lyric_lines = lcnt
                        self._update_task(tid, log=f"云端歌词核验成功：{lcnt} 行滚动歌词已同步全设备！")
                        break
            else:
                lyric_ok = True

            migrated_playlists = []
            deleted_old = False
            if replace_old_sid and lyric_ok:
                old_id = int(replace_old_sid)
                if sync_playlists:
                    migrated_playlists = self._migrate_single_id_in_playlists(cli2, uid, old_id, final_sid, tid)
                if delete_old and old_id != final_sid:
                    rdel = cli2.eapi_request("/api/cloud/del", {"songIds": json.dumps([old_id])})
                    deleted_old = old_id in (rdel.get("succIds") or [])
                    self._update_task(tid, log=f"清理旧无歌词副本 {old_id}: {'成功' if deleted_old else '跳过'}")
                if old_id != final_sid:
                    with self.lock:
                        self.replaced_id_map[old_id] = final_sid
                        self.audio_cache.pop(old_id, None)
                        self.lyric_cache.pop(old_id, None)
                with self.lock:
                    self.lyric_cache.pop(final_sid, None)

            if lyric_ok:
                self._patch_scan_cache_after_embed(
                    int(replace_old_sid) if (replace_old_sid and deleted_old) else None,
                    final_sid, title, artist, album, upload_fname, lyric_lines,
                )

            self._update_task(
                tid,
                status="done",
                done=100,
                message=f"上传完成！{'已云端实证 ' + str(lyric_lines) + ' 行滚动歌词' if lyric_ok else '已上传（云端歌词异步解析中，可稍后刷新查看）'}",
                result={
                    "newSongId": final_sid,
                    "replacedOldSid": int(replace_old_sid) if replace_old_sid else None,
                    "uploadFilename": upload_fname,
                    "lyricOk": lyric_ok,
                    "lyricLines": lyric_lines,
                    "migratedPlaylists": migrated_playlists,
                    "deletedOld": deleted_old,
                },
            )
        except Exception as e:
            self._update_task(tid, status="error", message=f"上传失败: {e}", log=f"错误: {e}")

    def _migrate_single_id_in_playlists(self, cli: NeteaseEAPI, uid: int, old_sid: int, new_sid: int, tid: str):
        migrated = []
        pls = cli.eapi_request("/api/user/playlist", {"uid": uid, "limit": 100, "offset": 0}).get("playlist") or []
        for pl in pls:
            if pl.get("userId") != uid:
                continue
            pid = pl["id"]
            det = cli.eapi_request("/api/v6/playlist/detail", {"id": pid, "n": 0, "s": 0})
            tids = [t["id"] for t in ((det.get("playlist") or {}).get("trackIds") or [])]
            if old_sid in tids:
                # Backup before editing
                bfile = self.backups_dir / f"playlist_{pid}_{int(time.time())}.json"
                bfile.write_text(json.dumps({"id": pid, "name": pl.get("name"), "trackIds": tids}, ensure_ascii=False, indent=2), encoding="utf-8")
                cli.eapi_request("/api/playlist/manipulate/tracks", {"op": "add", "pid": pid, "trackIds": json.dumps([new_sid]), "imme": "true"})
                det2 = cli.eapi_request("/api/v6/playlist/detail", {"id": pid, "n": 0, "s": 0})
                after_set = {t["id"] for t in ((det2.get("playlist") or {}).get("trackIds") or [])}
                if new_sid in after_set:
                    cli.eapi_request("/api/playlist/manipulate/tracks", {"op": "del", "pid": pid, "trackIds": json.dumps([old_sid]), "imme": "true"})
                    migrated.append(pl.get("name"))
                    self._update_task(tid, log=f"已同步更新歌单「{pl.get('name')}」")
        return migrated

    # --- Batch Re-upload from Cloud or Local Folder for Copyright-Blocked Tracks ---
    def start_batch_embed_reupload(self, items: list, local_dir: str = "", sync_playlists: bool = True, delete_old: bool = True):
        if not self.get_session().get("logged_in"):
            raise RuntimeError("请先扫码登录")
        tid = self._create_task("batch_embed", f"批量内嵌歌词重传 ({len(items)} 首)", total=len(items))
        threading.Thread(
            target=self._run_batch_embed,
            args=(tid, items, local_dir, sync_playlists, delete_old),
            daemon=True,
        ).start()
        return tid

    def _run_batch_embed(self, tid: str, items: list, local_dir: str, sync_playlists: bool, delete_old: bool):
        try:
            uid = self.user_info["uid"]
            local_map = {}
            local_stem_map = {}
            ext_rank = {"flac": 0, "wav": 1, "mp3": 2, "m4a": 3, "aac": 4, "ogg": 5, "opus": 6, "wma": 7}
            if local_dir and os.path.isdir(local_dir):
                for f in Path(local_dir).rglob("*"):
                    fext = f.suffix.lower().lstrip(".")
                    if f.is_file() and fext in ALL_SUPPORTED_AUDIO_EXTS:
                        local_map[f.name.lower()] = f
                        sk = _norm(f.stem)
                        if sk:
                            prev = local_stem_map.get(sk)
                            if not prev or ext_rank.get(fext, 99) < ext_rank.get(prev.suffix.lower().lstrip("."), 99):
                                local_stem_map[sk] = f
                self._update_task(tid, log=f"扫描本地目录，索引 {len(local_map)} 个音频文件")

            # Backup all playlists referencing any old_sid
            old_ids = {int(x["oldSongId"]) for x in items}
            cli0 = self._new_client()
            affected_playlists = {}
            if sync_playlists:
                pls = cli0.eapi_request("/api/user/playlist", {"uid": uid, "limit": 100, "offset": 0}).get("playlist") or []
                for pl in pls:
                    if pl.get("userId") != uid: continue
                    pid = pl["id"]
                    det = cli0.eapi_request("/api/v6/playlist/detail", {"id": pid, "n": 0, "s": 0})
                    tids = [t["id"] for t in ((det.get("playlist") or {}).get("trackIds") or [])]
                    if any(oid in old_ids for oid in tids):
                        affected_playlists[pid] = {"name": pl.get("name"), "trackIds": tids}
                if affected_playlists:
                    bf = self.backups_dir / f"batch_backup_{int(time.time())}.json"
                    bf.write_text(json.dumps(affected_playlists, ensure_ascii=False, indent=2), encoding="utf-8")
                    self._update_task(tid, log=f"已自动备份 {len(affected_playlists)} 个关联歌单至 {bf.name}")

            uploaded = {}
            failures = []
            up_lock = threading.Lock()
            done_cnt = [0]

            def work(x):
                wcli = self._new_client()
                old_sid = int(x["oldSongId"])
                target_id = int(x["targetId"])
                tname = x.get("targetName") or x.get("songName") or ""
                tartist = x.get("targetArtist") or x.get("artist") or ""
                talbum = x.get("targetAlbum") or x.get("album") or ""
                fname = x.get("fileName") or f"{tname}.flac"

                try:
                    # 1. Fetch lyrics
                    lrc = (x.get("customLyric") or "").strip()
                    if not lrc:
                        lr = wcli.eapi_request("/api/song/lyric", {"id": target_id, "lv": -1, "tv": -1, "rv": -1})
                        lrc = ((lr.get("lrc") or {}).get("lyric") or "").strip()
                        tlrc = ((lr.get("tlyric") or {}).get("lyric") or "").strip()
                        if lrc and has_valid_translation(tlrc):
                            lrc = merge_bilingual_lrc(lrc, tlrc, mode="inline").strip()
                    if len(lrc) < 20:
                        raise RuntimeError("目标曲目无有效歌词")

                    # 2. Get audio bytes (local file by exact name or stem first, else download from user's cloud drive)
                    src_p = local_map.get(fname.lower()) or local_stem_map.get(_norm(Path(fname).stem)) or local_stem_map.get(_norm(tname))
                    if src_p and src_p.exists():
                        raw_bytes = src_p.read_bytes()
                        ext = src_p.suffix.lower().lstrip(".")
                    else:
                        raw_bytes, ext = self.download_cloud_audio(wcli, old_sid)

                    embedded, out_ext, converted = prepare_and_embed_audio(raw_bytes, ext, lrc + "\n", tname, tartist, talbum)
                    if converted:
                        self._update_task(tid, log=f"自动转码 {tname}：.{ext} -> .{out_ext.upper()} 并内嵌歌词")
                    md5 = hashlib.md5(embedded).hexdigest()
                    size = len(embedded)
                    chk = wcli.eapi_request("/api/cloud/upload/check", {
                        "bitrate": "999000" if out_ext == "flac" else "320000", "ext": "", "length": size, "md5": md5, "songId": "0", "version": 1,
                    })
                    tok = wcli.eapi_request("/api/nos/token/alloc", {
                        "bucket": "jd-musicrep-privatecloud-audio-public", "ext": out_ext,
                        "filename": Path(fname).stem, "local": False, "nos_product": 3, "type": "audio", "md5": md5,
                    })
                    rt = tok["result"]
                    if chk.get("needUpload"):
                        nos_upload_chunked(embedded, rt["bucket"], rt["objectKey"].replace("/", "%2F"), rt["token"], "audio/flac" if out_ext == "flac" else "audio/mpeg")
                    del embedded

                    wcli2 = self._new_client()
                    info = wcli2.eapi_request("/api/upload/cloud/info/v2", {
                        "md5": md5, "songid": str(chk["songId"]), "filename": f"{Path(fname).stem}.{out_ext}",
                        "song": tname, "album": talbum, "artist": tartist,
                        "bitrate": "999" if out_ext == "flac" else "320", "resourceId": str(rt["resourceId"]),
                    }, timeout=60)
                    pub = wcli2.eapi_request("/api/cloud/pub/v2", {"songid": str(info["songId"])}, timeout=60)
                    new_sid = int((pub.get("privateCloud") or {}).get("songId") or info["songId"])
                    with up_lock:
                        uploaded[old_sid] = {"new_sid": new_sid, "name": tname, "lyric_ok": False}
                        done_cnt[0] += 1
                    self._update_task(tid, done=done_cnt[0], message=f"已上传 {done_cnt[0]}/{len(items)}：{tname}", log=f"上传成功 {tname} ({old_sid}->{new_sid})")
                except Exception as e:
                    with up_lock:
                        failures.append(f"{tname}: {e}")
                        done_cnt[0] += 1
                    self._update_task(tid, done=done_cnt[0], log=f"失败 {tname}: {e}")

            with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
                list(ex.map(work, items))

            # Verify lyrics in 2 rounds (skip waiting if nothing uploaded)
            if uploaded:
                self._update_task(tid, message="等待 18 秒后核验全部云端滚动歌词...")
                time.sleep(18)
                for rnd in (1, 2):
                    for oid, rec in uploaded.items():
                        if rec["lyric_ok"]: continue
                        clr = cli0.eapi_request("/api/cloud/lyric/get", {"userId": uid, "songId": rec["new_sid"], "lv": 0, "kv": 0, "tv": 0})
                        gl = clr.get("lrc")
                        if isinstance(gl, dict): gl = gl.get("lyric") or ""
                        ok, lcnt, _ = has_real_lyrics(gl or "")
                        if ok:
                            rec["lyric_ok"] = True
                            rec["lyric_lines"] = lcnt
                    rem = sum(1 for r in uploaded.values() if not r["lyric_ok"])
                    if rem == 0: break
                    if rnd == 1: time.sleep(20)

            verified = {oid: r["new_sid"] for oid, r in uploaded.items() if r["lyric_ok"]}
            safe_del = set(verified.keys())
            if sync_playlists and verified:
                for pid, binfo in affected_playlists.items():
                    pairs = [(oid, verified[oid]) for oid in binfo["trackIds"] if oid in verified]
                    if not pairs: continue
                    add_ids = [nid for _, nid in pairs]
                    for i in range(0, len(add_ids), 20):
                        cli0.eapi_request("/api/playlist/manipulate/tracks", {"op": "add", "pid": pid, "trackIds": json.dumps(add_ids[i:i+20]), "imme": "true"})
                        time.sleep(0.4)
                    det2 = cli0.eapi_request("/api/v6/playlist/detail", {"id": pid, "n": 0, "s": 0})
                    after_set = {t["id"] for t in ((det2.get("playlist") or {}).get("trackIds") or [])}
                    del_pl = []
                    for oid, nid in pairs:
                        if nid in after_set:
                            if oid in after_set: del_pl.append(oid)
                        else:
                            safe_del.discard(oid)
                    for i in range(0, len(del_pl), 20):
                        cli0.eapi_request("/api/playlist/manipulate/tracks", {"op": "del", "pid": pid, "trackIds": json.dumps(del_pl[i:i+20]), "imme": "true"})
                        time.sleep(0.4)
                    self._update_task(tid, log=f"歌单「{binfo['name']}」已迁移 {len(del_pl)} 首")

            deleted_cnt = 0
            if delete_old and safe_del:
                dlist = sorted(safe_del)
                for i in range(0, len(dlist), 20):
                    rdel = cli0.eapi_request("/api/cloud/del", {"songIds": json.dumps(dlist[i:i+20])})
                    deleted_cnt += len(rdel.get("succIds") or [])
                    time.sleep(0.4)
                self._update_task(tid, log=f"已清理 {deleted_cnt} 个旧无歌词云盘副本")

            if len(items) > 0 and len(verified) == 0:
                first_err = failures[0] if failures else "云端暂未提取到滚动歌词"
                final_status = "error"
                final_msg = f"批量失败：0/{len(items)} 首成功（{first_err}）"
            elif len(verified) < len(items):
                final_status = "partial"
                final_msg = f"部分完成：{len(verified)}/{len(items)} 首云端歌词验证通过，失败 {len(items) - len(verified)} 首，已清理旧副本 {deleted_cnt} 首"
            else:
                final_status = "done"
                final_msg = f"批量完成：{len(verified)}/{len(items)} 首云端歌词验证通过，已清理旧副本 {deleted_cnt} 首"

            self._update_task(
                tid, status=final_status, done=len(items),
                message=final_msg,
                result={"verified": len(verified), "total": len(items), "deletedOld": deleted_cnt, "failed": len(failures)},
            )
        except Exception as e:
            self._update_task(tid, status="error", message=f"批量任务异常: {e}", log=f"错误: {e}")

    # --- Local Bulk Import: Auto Lyric Matching & 3-Worker Direct Cloud Upload ---
    def _cleanup_stale_staging(self, max_age_sec: int = 86400):
        now = time.time()
        try:
            for d in self.staging_dir.iterdir():
                if d.is_dir() and (now - d.stat().st_mtime) > max_age_sec:
                    shutil.rmtree(d, ignore_errors=True)
        except Exception:
            pass

    def auto_match_lyric_for_track(
        self,
        title: str,
        artist: str = "",
        album: str = "",
        filename: str = "",
        prefer_bilingual: bool = True,
        bilingual_mode: str = "inline",
        force_artist_mode: bool = False,
    ) -> dict:
        t = (title or "").strip()
        a = (artist or "").strip()
        stem = Path(filename).stem if filename else ""
        if not t and stem:
            if " - " in stem:
                p0, p1 = [x.strip() for x in stem.split(" - ", 1)]
                t = p0
                if not a:
                    a = p1
            else:
                t = stem

        norm_t = _norm(t)
        norm_a = _norm(a)
        wants_variant = bool(re.search(r"live|现场|演唱会|remix|dj|翻唱|伴奏|纯音乐", t, re.I))

        def score_cand(c: dict) -> int:
            if not c.get("hasLyrics"):
                return -999
            ct = _norm(c.get("name") or "")
            ca = _norm(c.get("artist") or "")
            sc = 0
            if norm_t and ct == norm_t:
                sc += 110
            elif norm_t and (norm_t in ct or ct in norm_t):
                sc += 55
            if norm_a and ca:
                if norm_a == ca or norm_a in ca or ca in norm_a:
                    sc += 60
                else:
                    # Check any slash-separated artist token overlap
                    a_toks = [x for x in re.split(r"[/,&、\s]+", a.lower()) if len(x) >= 2]
                    if any(tok in (c.get("artist") or "").lower() for tok in a_toks):
                        sc += 45
            if not wants_variant and re.search(r"live|现场|演唱会|remix|dj|翻唱|伴奏|钢琴版|cover", c.get("name") or "", re.I):
                sc -= 26
            sc += min(12, int(c.get("lyricLines") or 0) // 8)
            if c.get("hasTranslation"):
                sc += 6
            return sc

        def pick_best(cands: list) -> tuple[dict | None, int]:
            best, best_sc = None, -999
            for c in cands:
                s = score_cand(c)
                if s > best_sc:
                    best, best_sc = c, s
            return best, best_sc

        used_artist_mode = False
        is_hidden_artist = bool(re.search(r"周杰伦|jay\s*chou", f"{a} {t} {filename}", re.I))
        best_cand = None
        best_score = -999

        if force_artist_mode or is_hidden_artist:
            used_artist_mode = True
            q_ar = f"{a or '周杰伦'} {t}".strip()
            best_cand, best_score = pick_best(self.search_catalog(q_ar, artist_mode=True, limit=8))

        if best_cand is None or best_score < 50:
            q_std = f"{t} {a}".strip() or stem
            if q_std:
                c1, s1 = pick_best(self.search_catalog(q_std, artist_mode=False, limit=8))
                if c1 and s1 > best_score:
                    best_cand, best_score = c1, s1
                    used_artist_mode = False

        # Fallback: try artist full-album mode if standard search missed a copyright-restricted artist
        if (best_cand is None or best_score < 60) and a and not used_artist_mode:
            q_ar = f"{a.split('/')[0].strip()} {t}".strip()
            c2, s2 = pick_best(self.search_catalog(q_ar, artist_mode=True, limit=8))
            if c2 and s2 > best_score:
                best_cand, best_score = c2, s2
                used_artist_mode = True

        # Last fallback: title-only search (handles swapped "Artist - Title" tags)
        if (best_cand is None or best_score < 40) and t and a:
            c3, s3 = pick_best(self.search_catalog(t, artist_mode=False, limit=6))
            if c3 and s3 > best_score:
                best_cand, best_score = c3, s3
                used_artist_mode = False

        if not best_cand or not best_cand.get("hasLyrics"):
            return {
                "matched": False,
                "source": "none",
                "lyric": "",
                "origLyric": "",
                "tlyric": "",
                "hasTranslation": False,
                "lyricLines": 0,
                "matchId": None,
                "matchTitle": "",
                "matchArtist": "",
                "matchAlbum": "",
                "usedArtistMode": used_artist_mode,
            }

        orig_lrc = best_cand.get("lyric") or ""
        tlyric = best_cand.get("tlyric") or ""
        has_tr = bool(best_cand.get("hasTranslation") and tlyric)
        final_lrc = orig_lrc
        source = "online"
        if prefer_bilingual and has_tr:
            try:
                final_lrc = merge_bilingual_lrc(orig_lrc, tlyric, mode=bilingual_mode or "inline")
                source = "online_bilingual"
            except Exception:
                final_lrc = orig_lrc

        _, line_cnt, _ = has_real_lyrics(final_lrc)
        return {
            "matched": True,
            "source": source,
            "lyric": final_lrc,
            "origLyric": orig_lrc,
            "tlyric": tlyric,
            "hasTranslation": has_tr,
            "lyricLines": line_cnt or int(best_cand.get("lyricLines") or 0),
            "matchId": best_cand.get("id"),
            "matchTitle": best_cand.get("name") or "",
            "matchArtist": best_cand.get("artist") or "",
            "matchAlbum": best_cand.get("album") or "",
            "usedArtistMode": used_artist_mode,
        }

    def create_local_batch(self) -> str:
        self._cleanup_stale_staging()
        bid = uuid.uuid4().hex[:12]
        bdir = self.staging_dir / bid
        bdir.mkdir(parents=True, exist_ok=True)
        return bid

    def cancel_local_batch(self, batch_id: str):
        if not batch_id or not re.fullmatch(r"[0-9a-f]{8,24}", str(batch_id)):
            return
        bdir = self.staging_dir / str(batch_id)
        if bdir.exists():
            shutil.rmtree(bdir, ignore_errors=True)

    def add_local_batch_item(self, batch_id: str, index: int, raw_bytes: bytes, meta: dict) -> dict:
        if not batch_id or not re.fullmatch(r"[0-9a-f]{8,24}", str(batch_id)):
            raise ValueError("无效的批次 ID")
        bdir = self.staging_dir / str(batch_id)
        if not bdir.is_dir():
            raise ValueError("批量暂存目录不存在或已过期")
        if not raw_bytes:
            raise ValueError("音频文件内容为空")
        idx = int(index)
        bin_path = bdir / f"{idx:04d}.bin"
        meta_path = bdir / f"{idx:04d}.json"
        bin_path.write_bytes(raw_bytes)
        clean_meta = {
            "index": idx,
            "filename": meta.get("filename") or f"track_{idx}.mp3",
            "title": (meta.get("title") or "").strip(),
            "artist": (meta.get("artist") or "").strip(),
            "album": (meta.get("album") or "").strip(),
            "lyrics": meta.get("lyrics") or "",
        }
        meta_path.write_text(json.dumps(clean_meta, ensure_ascii=False), encoding="utf-8")
        return {"ok": True, "index": idx, "size": len(raw_bytes)}

    def start_local_batch_upload(self, batch_id: str, skip_without_lyrics: bool = False) -> str:
        if not self.get_session().get("logged_in"):
            raise RuntimeError("请先扫码登录网易云音乐")
        if not batch_id or not re.fullmatch(r"[0-9a-f]{8,24}", str(batch_id)):
            raise ValueError("无效的批次 ID")
        bdir = self.staging_dir / str(batch_id)
        if not bdir.is_dir():
            raise ValueError("批量暂存目录不存在或已过期")
        meta_files = sorted(bdir.glob("*.json"))
        if not meta_files:
            shutil.rmtree(bdir, ignore_errors=True)
            raise ValueError("批次中没有待上传的音频文件")
        tid = self._create_task("local_batch_upload", f"本地批量内嵌直传 ({len(meta_files)} 首)", total=len(meta_files))
        threading.Thread(
            target=self._run_local_batch_upload,
            args=(tid, bdir, meta_files, bool(skip_without_lyrics)),
            daemon=True,
        ).start()
        return tid

    def _run_local_batch_upload(self, tid: str, bdir: Path, meta_files: list[Path], skip_without_lyrics: bool):
        try:
            uid = self.user_info["uid"]
            cli0 = self._new_client()
            total_n = len(meta_files)
            self._update_task(tid, message=f"准备并发处理 {total_n} 首本地新歌...", log=f"共接收 {total_n} 首本地音频，开始 3 路并发无损内嵌并直传")

            uploaded = []
            skipped = []
            failures = []
            up_lock = threading.Lock()
            done_cnt = [0]

            def work(mp: Path):
                m = json.loads(mp.read_text(encoding="utf-8"))
                bp = mp.with_suffix(".bin")
                fname = m.get("filename") or "audio.mp3"
                title = m.get("title") or Path(fname).stem
                artist = m.get("artist") or ""
                album = m.get("album") or ""
                lrc_clean = (m.get("lyrics") or "").strip()
                if lrc_clean and not lrc_clean.endswith("\n"):
                    lrc_clean += "\n"

                try:
                    raw_bytes = bp.read_bytes()
                    try:
                        bp.unlink()
                    except Exception:
                        pass

                    if skip_without_lyrics and not lrc_clean:
                        with up_lock:
                            skipped.append(title)
                            done_cnt[0] += 1
                        self._update_task(tid, done=done_cnt[0], log=f"跳过 {title}（无歌词且已勾选跳过）")
                        return

                    ext = Path(fname).suffix.lower().lstrip(".")
                    embedded, out_ext, converted = prepare_and_embed_audio(raw_bytes, ext, lrc_clean, title, artist, album)
                    del raw_bytes
                    if converted:
                        self._update_task(tid, log=f"自动转码 {title}：.{ext} -> .{out_ext.upper()}")

                    md5 = hashlib.md5(embedded).hexdigest()
                    size = len(embedded)
                    bitrate_chk = "999000" if out_ext == "flac" else "320000"
                    bitrate_info = "999" if out_ext == "flac" else "320"
                    ctype = "audio/flac" if out_ext == "flac" else "audio/mpeg"
                    safe_stem = re.sub(r'[\\/:*?"<>|]', "_", f"{title} - {artist}" if artist else title).strip() or Path(fname).stem
                    upload_fname = f"{safe_stem}.{out_ext}"

                    wcli = self._new_client()
                    chk = wcli.eapi_request("/api/cloud/upload/check", {
                        "bitrate": bitrate_chk, "ext": "", "length": size, "md5": md5, "songId": "0", "version": 1,
                    })
                    if chk.get("code") != 200:
                        raise RuntimeError(f"云盘校验失败: {chk}")
                    tok = wcli.eapi_request("/api/nos/token/alloc", {
                        "bucket": "jd-musicrep-privatecloud-audio-public", "ext": out_ext,
                        "filename": safe_stem, "local": False, "nos_product": 3, "type": "audio", "md5": md5,
                    })
                    rt = tok["result"]
                    if chk.get("needUpload"):
                        nos_upload_chunked(embedded, rt["bucket"], rt["objectKey"].replace("/", "%2F"), rt["token"], ctype)
                    del embedded

                    wcli2 = self._new_client()
                    info = wcli2.eapi_request("/api/upload/cloud/info/v2", {
                        "md5": md5, "songid": str(chk["songId"]), "filename": upload_fname,
                        "song": title, "album": album, "artist": artist,
                        "bitrate": bitrate_info, "resourceId": str(rt["resourceId"]),
                    }, timeout=60)
                    new_sid = info.get("songId")
                    if info.get("code") != 200 or not new_sid:
                        raise RuntimeError(f"云盘注册失败: {info}")
                    pub = wcli2.eapi_request("/api/cloud/pub/v2", {"songid": str(new_sid)}, timeout=60)
                    if pub.get("code") != 200:
                        raise RuntimeError(f"云盘发布失败: {pub}")
                    final_sid = int((pub.get("privateCloud") or {}).get("songId") or new_sid)

                    rec = {
                        "new_sid": final_sid,
                        "title": title,
                        "artist": artist,
                        "album": album,
                        "filename": upload_fname,
                        "has_lrc": bool(lrc_clean),
                        "lyric_ok": not bool(lrc_clean),
                        "lyric_lines": 0,
                    }
                    with up_lock:
                        uploaded.append(rec)
                        done_cnt[0] += 1
                    self._update_task(
                        tid,
                        done=done_cnt[0],
                        message=f"已上传 {done_cnt[0]}/{total_n}：{title}",
                        log=f"上传成功 {title} (songId={final_sid}{', 已内嵌歌词' if lrc_clean else ', 无歌词直传'})",
                    )
                except Exception as e:
                    with up_lock:
                        failures.append(f"{title}: {e}")
                        done_cnt[0] += 1
                    self._update_task(tid, done=done_cnt[0], log=f"失败 {title}: {e}")

            with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
                list(ex.map(work, meta_files))

            # Verify cloud rolling lyrics for uploaded tracks that included lyrics
            need_verify = [r for r in uploaded if r["has_lrc"]]
            if need_verify:
                self._update_task(tid, message=f"等待 16 秒后核验 {len(need_verify)} 首云端滚动歌词...")
                time.sleep(16)
                for rnd in (1, 2):
                    for rec in need_verify:
                        if rec["lyric_ok"]:
                            continue
                        try:
                            clr = cli0.eapi_request("/api/cloud/lyric/get", {"userId": uid, "songId": rec["new_sid"], "lv": 0, "kv": 0, "tv": 0})
                            gl = clr.get("lrc")
                            if isinstance(gl, dict):
                                gl = gl.get("lyric") or ""
                            ok, lcnt, _ = has_real_lyrics(gl or "")
                            if ok:
                                rec["lyric_ok"] = True
                                rec["lyric_lines"] = lcnt
                        except Exception:
                            pass
                    if all(r["lyric_ok"] for r in need_verify):
                        break
                    if rnd == 1:
                        time.sleep(16)

            for rec in uploaded:
                self._patch_scan_cache_after_embed(
                    None, rec["new_sid"], rec["title"], rec["artist"], rec["album"], rec["filename"], rec["lyric_lines"],
                )

            lrc_verified_n = sum(1 for r in need_verify if r["lyric_ok"])
            ok_n = len(uploaded)
            if ok_n == 0 and failures:
                final_status = "error"
                final_msg = f"批量上传失败：0/{total_n} 首成功（{failures[0]}）"
            elif failures:
                final_status = "partial"
                final_msg = f"部分完成：成功上传 {ok_n}/{total_n} 首（云端实证滚动歌词 {lrc_verified_n}/{len(need_verify)} 首），失败 {len(failures)} 首"
            else:
                skip_note = f"，跳过无词 {len(skipped)} 首" if skipped else ""
                lrc_note = f"（云端实证滚动歌词 {lrc_verified_n}/{len(need_verify)} 首）" if need_verify else ""
                final_status = "done"
                final_msg = f"批量上传完成：成功 {ok_n}/{total_n} 首{lrc_note}{skip_note}"

            self._update_task(
                tid,
                status=final_status,
                done=total_n,
                message=final_msg,
                result={"uploaded": ok_n, "total": total_n, "lyricVerified": lrc_verified_n, "failed": len(failures), "skipped": len(skipped)},
            )
        except Exception as e:
            self._update_task(tid, status="error", message=f"本地批量上传异常: {e}", log=f"错误: {e}")
        finally:
            shutil.rmtree(bdir, ignore_errors=True)

    def list_backups(self):
        out = []
        for f in sorted(self.backups_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
            out.append({
                "name": f.name,
                "size": f.stat().st_size,
                "mtime": f.stat().st_mtime,
                "path": str(f),
            })
        return out
