from __future__ import annotations

import concurrent.futures
import re
import requests

TS_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]")
META_TAG_RE = re.compile(r"^\[(?:ti|ar|al|by|offset|re|ve):.*\]$", re.I)
CREDIT_LINE_RE = re.compile(
    r"^(?:作词|作曲|编曲|制作人?|混音|母带|录音|监制|和声|吉他|贝斯|鼓|键盘|弦乐|词|曲|翻唱|演唱|原唱|歌词翻译|翻译|统筹|出品|OP|SP)\s*[:：]",
    re.I,
)
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
FOREIGN_LETTER_RE = re.compile(r"[A-Za-z\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff]")


def _ts_to_sec(mm: str, ss: str, frac: str | None) -> float:
    sec = int(mm) * 60 + int(ss)
    if frac:
        if len(frac) == 1:
            sec += int(frac) / 10.0
        elif len(frac) == 2:
            sec += int(frac) / 100.0
        else:
            sec += int(frac[:3]) / 1000.0
    return sec


def _format_ts(sec: float) -> str:
    sec = max(0.0, sec)
    mm = int(sec // 60)
    ss = int(sec % 60)
    ms = int(round((sec - mm * 60 - ss) * 1000))
    if ms >= 1000:
        ss += 1
        ms -= 1000
    if ss >= 60:
        mm += 1
        ss -= 60
    return f"[{mm:02d}:{ss:02d}.{ms:03d}]"


def _parse_lrc(text: str):
    """Return (header_lines, timed_entries[(sec, raw_ts, text)]) preserving order."""
    headers = []
    entries = []
    for raw_ln in (text or "").splitlines():
        ln = raw_ln.strip()
        if not ln:
            continue
        matches = list(TS_RE.finditer(ln))
        if not matches:
            if META_TAG_RE.match(ln):
                headers.append(ln)
            continue
        content = TS_RE.sub("", ln).strip()
        for m in matches:
            sec = _ts_to_sec(m.group(1), m.group(2), m.group(3))
            entries.append((sec, m.group(0), content))
    entries.sort(key=lambda x: x[0])
    return headers, entries


def is_mostly_chinese(text: str) -> bool:
    s = (text or "").strip()
    if not s:
        return True
    cjk = len(CJK_RE.findall(s))
    foreign = len(FOREIGN_LETTER_RE.findall(s))
    # Japanese kana counts as foreign even when mixed with kanji; check kana explicitly
    kana = len(re.findall(r"[\u3040-\u30ff]", s))
    if kana >= 2:
        return False
    if cjk == 0:
        return False
    return cjk >= foreign


def is_credit_or_empty(text: str) -> bool:
    s = (text or "").strip()
    if not s:
        return True
    if CREDIT_LINE_RE.match(s):
        return True
    if not re.search(r"[A-Za-z0-9\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff]", s):
        return True
    return False


def has_valid_translation(tlyric: str) -> bool:
    if not (tlyric or "").strip():
        return False
    _, entries = _parse_lrc(tlyric)
    valid = [txt for _, _, txt in entries if txt and not CREDIT_LINE_RE.match(txt)]
    return len(valid) >= 3


def strip_bilingual_lrc(lrc_text: str) -> str:
    """Remove duplicate-timestamp translations or inline ' / 中文' translations cleanly."""
    headers, entries = _parse_lrc(lrc_text)
    out = list(headers)
    prev_sec = None
    for sec, raw_ts, content in entries:
        # Same timestamp immediately following previous line -> drop secondary (translation) line
        if prev_sec is not None and abs(sec - prev_sec) <= 0.02 and content:
            continue
        cleaned = content
        if " / " in cleaned:
            left, right = cleaned.rsplit(" / ", 1)
            if left.strip() and is_mostly_chinese(right) and not is_mostly_chinese(left):
                cleaned = left.strip()
        elif "\u3000\u3000" in cleaned:
            left, right = cleaned.rsplit("\u3000\u3000", 1)
            if left.strip() and is_mostly_chinese(right) and not is_mostly_chinese(left):
                cleaned = left.strip()
        out.append(f"{raw_ts}{cleaned}")
        prev_sec = sec
    return "\n".join(out) + ("\n" if out else "")


def merge_bilingual_lrc(orig_lrc: str, trans_lrc: str, mode: str = "inline") -> str:
    """
    Merge original LRC and translated LRC by timestamp (with +/-125ms alignment tolerance).
    mode='inline' (default for NetEase Cloud Music - highlights original + translation together!):
        [00:01.346]Original line / 中文译文
    mode='interleave' (two lines with same timestamp, for local players that highlight both):
        [00:01.346]Original line
        [00:01.346]中文译文
    """
    clean_orig = strip_bilingual_lrc(orig_lrc)
    headers, orig_entries = _parse_lrc(clean_orig)
    _, trans_entries = _parse_lrc(trans_lrc)

    if not orig_entries:
        return (orig_lrc or "").strip()
    if not trans_entries:
        return clean_orig

    # Build lookup list for translation entries (non-empty)
    valid_trans = [(sec, txt) for sec, _, txt in trans_entries if txt and not CREDIT_LINE_RE.match(txt)]
    used_trans = set()

    def find_match(target_sec: float) -> str:
        best_i = -1
        best_diff = 0.125  # 125ms tolerance handles .34 vs .346 rounding
        for idx, (tsec, ttxt) in enumerate(valid_trans):
            if idx in used_trans:
                continue
            diff = abs(tsec - target_sec)
            if diff < best_diff:
                best_diff = diff
                best_i = idx
        if best_i >= 0:
            used_trans.add(best_i)
            return valid_trans[best_i][1]
        return ""

    out = list(headers)
    for sec, raw_ts, content in orig_entries:
        if not content or CREDIT_LINE_RE.match(content):
            out.append(f"{raw_ts}{content}")
            continue
        t = find_match(sec)
        if t and t.strip().lower() != content.strip().lower():
            if mode == "inline":
                out.append(f"{raw_ts}{content} / {t}")
            elif mode == "space":
                out.append(f"{raw_ts}{content}\u3000\u3000{t}")
            else:
                out.append(f"{raw_ts}{content}")
                out.append(f"{raw_ts}{t}")
        else:
            out.append(f"{raw_ts}{content}")

    return "\n".join(out) + ("\n" if out else "")


def _google_translate_text(text: str, timeout: int = 12) -> str:
    r = requests.get(
        "https://translate.googleapis.com/translate_a/single",
        params={"client": "gtx", "sl": "auto", "tl": "zh-CN", "dt": "t", "q": text},
        headers={"User-Agent": "Mozilla/5.0"},
        timeout=timeout,
    )
    r.raise_for_status()
    data = r.json()
    return "".join(seg[0] for seg in (data[0] or []) if seg and seg[0]).strip()


def _mymemory_translate_text(text: str, timeout: int = 10) -> str:
    # Detect Japanese/Korean vs English heuristically for MyMemory langpair
    if re.search(r"[\u3040-\u30ff]", text):
        lp = "ja|zh-CN"
    elif re.search(r"[\uac00-\ud7af]", text):
        lp = "ko|zh-CN"
    else:
        lp = "en|zh-CN"
    r = requests.get(
        "https://api.mymemory.translated.net/get",
        params={"q": text, "langpair": lp},
        timeout=timeout,
    )
    r.raise_for_status()
    data = r.json()
    return ((data.get("responseData") or {}).get("translatedText") or "").strip()


def _translate_unique_lines(unique_lines: list[str]) -> tuple[dict[str, str], str]:
    """Translate unique lyric lines to Simplified Chinese with batch Google + MyMemory fallback."""
    mapping = {}
    engine = "Google 翻译"

    # Try Google Translate in 18-line batches first (fast & keeps musical context)
    google_ok = True
    batch_size = 18
    for i in range(0, len(unique_lines), batch_size):
        batch = unique_lines[i:i + batch_size]
        try:
            joined = _google_translate_text("\n".join(batch), timeout=12)
            parts = [p.strip() for p in joined.splitlines() if p.strip() != ""]
            if len(parts) == len(batch):
                for src, dst in zip(batch, parts):
                    mapping[src] = dst
            else:
                # Line count shifted -> translate this batch individually in parallel for exact alignment
                with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
                    results = list(ex.map(lambda s: _google_translate_text(s, timeout=10), batch))
                for src, dst in zip(batch, results):
                    mapping[src] = dst
        except Exception:
            google_ok = False
            break

    if google_ok and len(mapping) == len(unique_lines):
        return mapping, engine

    # Fallback: MyMemory for any remaining untranslated lines
    remaining = [s for s in unique_lines if s not in mapping]
    engine = "MyMemory 翻译" if not mapping else "Google + MyMemory"
    def tr_one(s):
        try:
            return s, _mymemory_translate_text(s, timeout=10)
        except Exception:
            return s, ""

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        for src, dst in ex.map(tr_one, remaining):
            if dst:
                mapping[src] = dst

    if not mapping:
        raise RuntimeError("在线翻译接口暂时不可达，你可以直接在右侧编辑框手动输入/粘贴中文译文")
    return mapping, engine


def translate_lrc_to_zh(lrc_text: str, mode: str = "inline") -> dict:
    """
    Auto-translate foreign lyric lines in an LRC into Simplified Chinese
    and merge them onto the exact original timestamps.
    """
    clean_orig = strip_bilingual_lrc(lrc_text)
    headers, entries = _parse_lrc(clean_orig)
    if not entries:
        raise ValueError("当前歌词中没有检测到 [00:00.00] 时间轴，无法对齐译文")

    to_translate = []
    for _, _, content in entries:
        if is_credit_or_empty(content) or is_mostly_chinese(content):
            continue
        to_translate.append(content)

    unique_lines = list(dict.fromkeys(to_translate))
    if not unique_lines:
        raise ValueError("当前歌词已是中文或未检测到外语歌词行")

    mapping, engine = _translate_unique_lines(unique_lines)

    # Build pure translation LRC + merged bilingual LRC
    tlyric_lines = []
    merged_lines = list(headers)
    translated_count = 0
    for _, raw_ts, content in entries:
        zh = mapping.get(content, "").strip()
        if zh and zh.lower() != content.lower():
            translated_count += 1
            tlyric_lines.append(f"{raw_ts}{zh}")
            if mode == "inline":
                merged_lines.append(f"{raw_ts}{content} / {zh}")
            elif mode == "space":
                merged_lines.append(f"{raw_ts}{content}\u3000\u3000{zh}")
            else:
                merged_lines.append(f"{raw_ts}{content}")
                merged_lines.append(f"{raw_ts}{zh}")
        else:
            merged_lines.append(f"{raw_ts}{content}")

    return {
        "lyric": "\n".join(merged_lines) + "\n",
        "tlyric": "\n".join(tlyric_lines) + ("\n" if tlyric_lines else ""),
        "translatedLines": translated_count,
        "engine": engine,
    }
