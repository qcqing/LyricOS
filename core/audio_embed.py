import struct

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

def read_audio_metadata(raw: bytes, ext: str) -> dict:
    ext = ext.lower().lstrip(".")
    meta = {"title": "", "artist": "", "album": "", "lyrics": "", "has_cover": False}
    try:
        if ext == "mp3" and raw[:3] == b"ID3" and len(raw) >= 10:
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
        elif ext == "flac" and raw[:4] == b"fLaC":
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
    except Exception:
        pass
    return meta

def embed_mp3_bytes(raw: bytes, lyrics_text: str, title: str, artist: str, album: str) -> bytes:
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
                if fid == b"APIC":
                    preserved_frames.append(b"APIC" + struct.pack(">I", len(fbody)) + b"\x00\x00" + fbody)
    frames = []
    if title: frames.append(_make_id3_text("TIT2", title))
    if artist: frames.append(_make_id3_text("TPE1", artist))
    if album: frames.append(_make_id3_text("TALB", album))
    if lyrics_text: frames.append(_make_id3_uslt(lyrics_text, lang="zho"))
    frames.extend(preserved_frames)
    blob = b"".join(frames)
    return b"ID3\x03\x00\x00" + _synchsafe(len(blob)) + blob + audio

def embed_flac_bytes(raw: bytes, lyrics_text: str, title: str, artist: str, album: str) -> bytes:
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
    out = bytearray(b"fLaC")
    for idx, (btype, body) in enumerate(final_blocks):
        is_last = 0x80 if idx == len(final_blocks) - 1 else 0
        blen = len(body)
        out.append(is_last | btype)
        out.extend(bytes([(blen >> 16) & 0xff, (blen >> 8) & 0xff, blen & 0xff]))
        out.extend(body)
    out.extend(audio_frames)
    return bytes(out)

def embed_lyrics_in_memory(raw: bytes, ext: str, lyrics_text: str, title: str, artist: str, album: str) -> bytes:
    ext = ext.lower().lstrip(".")
    if ext == "mp3":
        return embed_mp3_bytes(raw, lyrics_text, title, artist, album)
    if ext == "flac":
        return embed_flac_bytes(raw, lyrics_text, title, artist, album)
    raise ValueError(f"当前仅支持 MP3 / FLAC 无损内嵌歌词（收到 .{ext}）")
