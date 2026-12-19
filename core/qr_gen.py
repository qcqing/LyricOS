import base64
import struct
import zlib

# Pure-Python ISO/IEC 18004 QR Code Version 5-L (37x37, up to 106 UTF-8 bytes)
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11d
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]

def _gf_mul(a, b):
    return 0 if (a == 0 or b == 0) else _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]

def _rs_gen_poly(nsym):
    g = [1]
    for i in range(nsym):
        ng = [0] * (len(g) + 1)
        a = _GF_EXP[i]
        for j, c in enumerate(g):
            ng[j] ^= c
            ng[j + 1] ^= _gf_mul(c, a)
        g = ng
    return g

def _rs_encode(data, nsym):
    gen = _rs_gen_poly(nsym)
    res = list(data) + [0] * nsym
    for i in range(len(data)):
        coef = res[i]
        if coef != 0:
            for j in range(1, len(gen)):
                res[i + j] ^= _gf_mul(gen[j], coef)
    return res[len(data):]

def _format_bits(ecc_bits, mask):
    d = (ecc_bits << 3) | mask
    r = d << 10
    for i in range(14, 9, -1):
        if (r >> i) & 1:
            r ^= 0x537 << (i - 10)
    return ((d << 10) | r) ^ 0x5412

def _mask_fn(mask, r, c):
    if mask == 0: return (r + c) % 2 == 0
    if mask == 1: return r % 2 == 0
    if mask == 2: return c % 3 == 0
    if mask == 3: return (r + c) % 3 == 0
    if mask == 4: return ((r // 2) + (c // 3)) % 2 == 0
    if mask == 5: return ((r * c) % 2) + ((r * c) % 3) == 0
    if mask == 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
    if mask == 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0
    raise ValueError(mask)

def _penalty(mat):
    n = len(mat)
    score = 0
    for r in range(n):
        run = 1
        for c in range(1, n):
            if mat[r][c] == mat[r][c-1]: run += 1
            else:
                if run >= 5: score += 3 + (run - 5)
                run = 1
        if run >= 5: score += 3 + (run - 5)
    for c in range(n):
        run = 1
        for r in range(1, n):
            if mat[r][c] == mat[r-1][c]: run += 1
            else:
                if run >= 5: score += 3 + (run - 5)
                run = 1
        if run >= 5: score += 3 + (run - 5)
    for r in range(n - 1):
        for c in range(n - 1):
            v = mat[r][c]
            if v == mat[r][c+1] == mat[r+1][c] == mat[r+1][c+1]:
                score += 3
    p1 = [1,0,1,1,1,0,1,0,0,0,0]
    p2 = [0,0,0,0,1,0,1,1,1,0,1]
    for r in range(n):
        for c in range(n - 10):
            seg = mat[r][c:c+11]
            if seg == p1 or seg == p2: score += 40
    for c in range(n):
        col = [mat[r][c] for r in range(n)]
        for r in range(n - 10):
            seg = col[r:r+11]
            if seg == p1 or seg == p2: score += 40
    dark = sum(sum(row) for row in mat)
    pct = (dark * 100) // (n * n)
    prev5 = (pct // 5) * 5
    next5 = prev5 + 5
    score += min(abs(prev5 - 50), abs(next5 - 50)) // 5 * 10
    return score

def encode_qr_v5l(text: str):
    raw = text.encode("utf-8")
    if len(raw) > 106:
        raise ValueError(f"Text too long for QR V5-L ({len(raw)} bytes)")
    bits = []
    def push(val, nbits):
        for i in range(nbits - 1, -1, -1):
            bits.append((val >> i) & 1)
    push(0b0100, 4)
    push(len(raw), 8)
    for b in raw: push(b, 8)
    push(0, min(4, 108 * 8 - len(bits)))
    while len(bits) % 8 != 0: bits.append(0)
    data = []
    for i in range(0, len(bits), 8):
        val = 0
        for j in range(8): val = (val << 1) | bits[i + j]
        data.append(val)
    pi = 0
    while len(data) < 108:
        data.append(0xEC if pi == 0 else 0x11)
        pi ^= 1
    codewords = data + _rs_encode(data, 26)
    all_bits = []
    for cw in codewords:
        for i in range(7, -1, -1):
            all_bits.append((cw >> i) & 1)
    all_bits.extend([0] * 7)

    n = 37
    mat = [[None] * n for _ in range(n)]
    is_func = [[False] * n for _ in range(n)]
    def set_func(r, c, v):
        mat[r][c] = v
        is_func[r][c] = True
    def place_finder(r0, c0):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = r0 + dr, c0 + dc
                if 0 <= r < n and 0 <= c < n:
                    if 0 <= dr <= 6 and 0 <= dc <= 6:
                        v = 1 if (dr in (0, 6) or dc in (0, 6) or (2 <= dr <= 4 and 2 <= dc <= 4)) else 0
                    else:
                        v = 0
                    set_func(r, c, v)
    place_finder(0, 0)
    place_finder(0, n - 7)
    place_finder(n - 7, 0)
    for dr in range(-2, 3):
        for dc in range(-2, 3):
            set_func(30 + dr, 30 + dc, 1 if (max(abs(dr), abs(dc)) in (0, 2)) else 0)
    for i in range(8, n - 8):
        v = 1 if (i % 2 == 0) else 0
        set_func(6, i, v)
        set_func(i, 6, v)
    set_func(29, 8, 1)
    for i in range(9):
        if i != 6:
            is_func[8][i] = True
            is_func[i][8] = True
    for i in range(8): is_func[8][n - 1 - i] = True
    for i in range(7): is_func[n - 1 - i][8] = True

    bi = 0
    col = n - 1
    up = True
    while col > 0:
        if col == 6: col -= 1
        rows = range(n - 1, -1, -1) if up else range(n)
        for r in rows:
            for dc in (0, -1):
                c = col + dc
                if not is_func[r][c]:
                    mat[r][c] = all_bits[bi]
                    bi += 1
        up = not up
        col -= 2

    def apply_format(m, mask):
        fb = _format_bits(0b01, mask)
        def bit(k): return (fb >> k) & 1
        coords1 = [(8,0),(8,1),(8,2),(8,3),(8,4),(8,5),(8,7),(8,8),(7,8),(5,8),(4,8),(3,8),(2,8),(1,8),(0,8)]
        coords2 = [(n-1,8),(n-2,8),(n-3,8),(n-4,8),(n-5,8),(n-6,8),(n-7,8),(8,n-8),(8,n-7),(8,n-6),(8,n-5),(8,n-4),(8,n-3),(8,n-2),(8,n-1)]
        for idx, (r, c) in enumerate(coords1): m[r][c] = bit(14 - idx)
        for idx, (r, c) in enumerate(coords2): m[r][c] = bit(14 - idx)

    best_mat, best_score = None, 10**9
    for mask in range(8):
        cand = [row[:] for row in mat]
        for r in range(n):
            for c in range(n):
                if not is_func[r][c] and _mask_fn(mask, r, c):
                    cand[r][c] ^= 1
        apply_format(cand, mask)
        sc = _penalty(cand)
        if sc < best_score:
            best_score, best_mat = sc, cand
    return best_mat

def qr_png_bytes(text: str, scale: int = 8, border: int = 3) -> bytes:
    mat = encode_qr_v5l(text)
    n = len(mat)
    total = (n + 2 * border) * scale
    raw_rows = bytearray()
    white_row = bytes([0] + [255] * total)
    for _ in range(border * scale): raw_rows.extend(white_row)
    for r in range(n):
        row = bytearray([0])
        row.extend([255] * (border * scale))
        for c in range(n):
            row.extend(([0] if mat[r][c] else [255]) * scale)
        row.extend([255] * (border * scale))
        for _ in range(scale): raw_rows.extend(row)
    for _ in range(border * scale): raw_rows.extend(white_row)
    def chunk(ctype, payload):
        crc = zlib.crc32(ctype + payload) & 0xffffffff
        return struct.pack(">I", len(payload)) + ctype + payload + struct.pack(">I", crc)
    ihdr = struct.pack(">IIBBBBB", total, total, 8, 0, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), 9)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")

def qr_data_url(text: str, scale: int = 8, border: int = 3) -> str:
    b64 = base64.b64encode(qr_png_bytes(text, scale=scale, border=border)).decode("ascii")
    return f"data:image/png;base64,{b64}"
