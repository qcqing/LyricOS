import hashlib
import json
import os
import time
import requests

# Pure-Python AES-128 (FIPS-197 verified)
_SBOX = [
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]
_RCON = [0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36]

def _xtime(a):
    return (((a << 1) ^ 0x1b) & 0xff) if (a & 0x80) else (a << 1)

def _expand_key_128(key: bytes):
    w = [list(key[i:i+4]) for i in range(0, 16, 4)]
    for i in range(4, 44):
        temp = list(w[i-1])
        if i % 4 == 0:
            temp = [_SBOX[temp[1]] ^ _RCON[i//4 - 1], _SBOX[temp[2]], _SBOX[temp[3]], _SBOX[temp[0]]]
        w.append([w[i-4][j] ^ temp[j] for j in range(4)])
    rks = []
    for r in range(11):
        rk = []
        for c in range(4):
            rk.extend(w[r*4 + c])
        rks.append(rk)
    return rks

def _aes128_encrypt_block(block: bytes, rks):
    s = list(block)
    rk = rks[0]
    for i in range(16):
        s[i] ^= rk[i]
    for r in range(1, 11):
        s = [_SBOX[b] for b in s]
        s = [
            s[0],  s[5],  s[10], s[15],
            s[4],  s[9],  s[14], s[3],
            s[8],  s[13], s[2],  s[7],
            s[12], s[1],  s[6],  s[11],
        ]
        if r < 10:
            ns = [0] * 16
            for c in range(4):
                i = c * 4
                a0, a1, a2, a3 = s[i], s[i+1], s[i+2], s[i+3]
                t = a0 ^ a1 ^ a2 ^ a3
                ns[i]   = a0 ^ t ^ _xtime(a0 ^ a1)
                ns[i+1] = a1 ^ t ^ _xtime(a1 ^ a2)
                ns[i+2] = a2 ^ t ^ _xtime(a2 ^ a3)
                ns[i+3] = a3 ^ t ^ _xtime(a3 ^ a0)
            s = ns
        rk = rks[r]
        for i in range(16):
            s[i] ^= rk[i]
    return bytes(s)

EAPI_KEY = b"e82ckenh8dichen8"
_EAPI_RKS = _expand_key_128(EAPI_KEY)

def aes128_ecb_encrypt_eapi(data: bytes) -> bytes:
    pad = 16 - (len(data) % 16)
    padded = data + bytes([pad] * pad)
    out = bytearray()
    for i in range(0, len(padded), 16):
        out.extend(_aes128_encrypt_block(padded[i:i+16], _EAPI_RKS))
    return bytes(out)

class NeteaseEAPI:
    def __init__(self, cookie_file=None, cookies_dict=None):
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/3.1.41.205564",
            "Referer": "https://music.163.com/",
            "Origin": "https://music.163.com",
        })
        self.cookie_file = cookie_file
        if cookies_dict:
            for k, v in cookies_dict.items():
                self.session.cookies.set(k, v, domain=".music.163.com")
        elif cookie_file and os.path.exists(cookie_file):
            try:
                saved = json.loads(open(cookie_file, "r", encoding="utf-8").read())
                for k, v in saved.items():
                    self.session.cookies.set(k, v, domain=".music.163.com")
            except Exception:
                pass

    def get_cookies_dict(self):
        return {c.name: c.value for c in self.session.cookies}

    def save_cookies(self):
        if not self.cookie_file:
            return
        os.makedirs(os.path.dirname(self.cookie_file), exist_ok=True)
        d = self.get_cookies_dict()
        with open(self.cookie_file, "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, indent=2)

    def clear_cookies(self):
        self.session.cookies.clear()
        if self.cookie_file and os.path.exists(self.cookie_file):
            try:
                os.remove(self.cookie_file)
            except Exception:
                pass

    def eapi_request(self, api_path: str, data: dict, host: str = "https://interface.music.163.com", timeout: int = 60, retries: int = 3):
        assert api_path.startswith("/api/")
        eapi_path = "/eapi/" + api_path[len("/api/"):]
        last_err = None
        for attempt in range(1, retries + 1):
            try:
                header_obj = {
                    "osver": "10",
                    "deviceId": "lyricos-local-pc",
                    "appver": "3.1.41",
                    "versioncode": "205564",
                    "mobilename": "",
                    "buildver": str(int(time.time())),
                    "resolution": "1920x1080",
                    "__csrf": self.session.cookies.get("__csrf", ""),
                    "os": "pc",
                    "channel": "",
                    "requestId": f"{int(time.time()*1000)}_{attempt:04d}",
                }
                if self.session.cookies.get("MUSIC_U"):
                    header_obj["MUSIC_U"] = self.session.cookies.get("MUSIC_U")
                payload = dict(data)
                payload["header"] = json.dumps(header_obj, separators=(",", ":"))
                payload["e_r"] = False
                text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
                digest = hashlib.md5(f"nobody{api_path}use{text}md5forencrypt".encode("utf-8")).hexdigest()
                msg = f"{api_path}-36cd479b6b5-{text}-36cd479b6b5-{digest}".encode("utf-8")
                enc_hex = aes128_ecb_encrypt_eapi(msg).hex().upper()
                resp = self.session.post(
                    host + eapi_path,
                    data={"params": enc_hex},
                    timeout=(15, timeout),
                )
                resp.raise_for_status()
                return resp.json()
            except Exception as e:
                last_err = e
                try:
                    self.session.close()
                except Exception:
                    pass
                if attempt < retries:
                    time.sleep(1.2 * attempt)
        raise last_err
