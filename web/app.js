// LyricOS Frontend Controller
const state = {
  user: { logged_in: false, uid: null, nickname: "", avatarUrl: "" },
  scan: null,
  activeTab: "dashboard",
  libFilter: "all",
  libQuery: "",
  carouselIdx: 0,
  qrUnikey: null,
  qrTimer: null,
  studioFile: null,
  studioCloudSource: null, // {songId, songName, fileName, artist, album}
  studioOrigLrc: "",
  studioTransLrc: "",
  matchTargetCloudSong: null,
  batchQueue: [], // [{oldSongId, targetId, targetName, targetArtist, targetAlbum, fileName}]
  tasks: [],
  taskPollTimer: null,
  wasRunningTaskIds: new Set(),
};

const $ = (id) => document.getElementById(id);

function toast(msg, isErr = false) {
  const el = document.createElement("div");
  el.className = "toast" + (isErr ? " err" : "");
  el.textContent = msg;
  $("toastStack").appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function apiGet(url) {
  const r = await fetch(url);
  const data = await r.json();
  if (!r.ok || data.error) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

async function apiPost(url, body = {}) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok || data.error) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

function buildFramedBinary(metaObj, audioArrayBuffer) {
  const metaBytes = new TextEncoder().encode(JSON.stringify(metaObj));
  const audioBytes = new Uint8Array(audioArrayBuffer);
  const out = new Uint8Array(4 + metaBytes.length + audioBytes.length);
  new DataView(out.buffer).setUint32(0, metaBytes.length, false);
  out.set(metaBytes, 4);
  out.set(audioBytes, 4 + metaBytes.length);
  return out;
}

// ==================== Navigation ====================
function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".nav-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${tab}`);
  });
  if (tab === "library") renderLibrary();
  if (tab === "tasks") {
    refreshTasks();
    refreshBackups();
  }
}

document.querySelectorAll(".nav-pill").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});
$("brandBtn").addEventListener("click", () => switchTab("dashboard"));
document.querySelectorAll("[data-jump]").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.jump));
});

// ==================== Session & QR Login ====================
async function loadSession() {
  try {
    state.user = await apiGet("/api/auth/session");
    renderAccountBar();
  } catch (e) {
    console.error(e);
  }
}

function renderAccountBar() {
  const u = state.user;
  $("accountDot").classList.toggle("online", !!u.logged_in);
  if (u.logged_in) {
    $("accountLabel").textContent = `${u.nickname} · 已连接云盘`;
    if (u.avatarUrl) {
      $("accountAvatar").src = u.avatarUrl;
      $("accountAvatar").classList.remove("hidden");
    }
    $("openQrBtn").classList.add("hidden");
    $("logoutBtn").classList.remove("hidden");
  } else {
    $("accountLabel").textContent = "未登录网易云 · 点击扫码";
    $("accountAvatar").classList.add("hidden");
    $("openQrBtn").classList.remove("hidden");
    $("logoutBtn").classList.add("hidden");
  }
}

async function openQrModal() {
  $("qrModal").classList.remove("hidden");
  await initQrCode();
}

function closeQrModal() {
  $("qrModal").classList.add("hidden");
  if (state.qrTimer) {
    clearInterval(state.qrTimer);
    state.qrTimer = null;
  }
}

async function initQrCode() {
  if (state.qrTimer) clearInterval(state.qrTimer);
  $("qrLoading").classList.remove("hidden");
  $("qrStatusText").textContent = "正在向网易云申请登录二维码...";
  try {
    const res = await apiPost("/api/auth/qr/init");
    state.qrUnikey = res.unikey;
    $("qrImage").src = res.qr_data_url;
    $("qrLoading").classList.add("hidden");
    $("qrStatusText").textContent = "请打开手机端网易云音乐 APP 扫一扫";
    state.qrTimer = setInterval(pollQrStatus, 2000);
  } catch (e) {
    $("qrStatusText").textContent = "二维码生成失败：" + e.message;
  }
}

async function pollQrStatus() {
  if (!state.qrUnikey) return;
  try {
    const res = await apiGet(`/api/auth/qr/poll?unikey=${encodeURIComponent(state.qrUnikey)}`);
    if (res.code === 801) {
      $("qrStatusText").textContent = "等待手机扫码...";
    } else if (res.code === 802) {
      $("qrStatusText").textContent = "已扫码，请在手机上点击「确认登录」";
    } else if (res.code === 803) {
      clearInterval(state.qrTimer);
      state.qrTimer = null;
      state.user = res.user;
      renderAccountBar();
      closeQrModal();
      toast(`欢迎回来，${res.user.nickname}！`);
      if (!state.scan) {
        triggerCloudScan();
      }
    } else if (res.code === 800) {
      clearInterval(state.qrTimer);
      state.qrTimer = null;
      $("qrStatusText").textContent = "二维码已过期，请点击下方刷新";
    }
  } catch (e) {
    console.warn("QR poll error:", e);
  }
}

$("openQrBtn").addEventListener("click", openQrModal);
$("closeQrModal").addEventListener("click", closeQrModal);
$("refreshQrBtn").addEventListener("click", initQrCode);
$("logoutBtn").addEventListener("click", async () => {
  await apiPost("/api/auth/logout");
  state.user = { logged_in: false, uid: null, nickname: "", avatarUrl: "" };
  renderAccountBar();
  toast("已退出并清除本地登录凭证");
});

// ==================== 3D Spatial Glassmorphic Carousel (Coupled Glass Sway + Spring Physics + Parallax) ====================
const carouselPhys = {
  built: false,
  cardEls: [],
  leafEls: [],
  pos: 0,           // continuous card index
  vel: 0,           // spring velocity (cards/sec)
  target: 0,        // target integer index
  sway: 0,          // primary inertial glass sway angle (center pane)
  swayVel: 0,       // primary sway angular velocity
  swaySide: 0,      // coupled secondary sway for left/right glass panes (staggered wave)
  swaySideVel: 0,   // secondary sway angular velocity
  px: 0,            // smoothed pointer X (-1..1)
  py: 0,            // smoothed pointer Y (-1..1)
  targetPx: 0,
  targetPy: 0,
  lastMovePx: null, // for mouse-sweep horizontal velocity impulse
  hovering: false,
  pointerDown: false,
  pointerId: null,
  dragging: false,
  dragStartX: 0,
  dragStartPos: 0,
  lastDragX: 0,
  lastDragTs: 0,
  dragVel: 0,
  didDrag: false,
  rafId: null,
  lastTs: 0,
  wheelLockUntil: 0,
};

function getCarouselCards() {
  const s = state.scan;
  const total = s ? s.total : 0;
  const c = s ? s.counts : { official: 0, cloud_private: 0, missing: 0, instrumental: 0 };
  const cov = s ? `${Math.round(s.coverage)}%` : "--%";
  return [
    {
      title: "云盘歌词覆盖率",
      sub: s ? `人声曲目 ${total - c.instrumental} 首 · 全端同步` : "扫码并体检以生成实时报告",
      metric: cov,
      tag: "健康总览",
      footLeft: `总计 ${total} 首云盘曲目`,
      footRight: "点击进入体检 →",
      action: () => switchTab("library"),
    },
    {
      title: "官方曲库歌词",
      sub: "官方同步 · 含封面与评论",
      metric: String(c.official),
      tag: "官方同步",
      footLeft: "所有设备自动滚动",
      footRight: "筛选查看 →",
      action: () => { state.libFilter = "official"; switchTab("library"); },
    },
    {
      title: "云盘私有歌词",
      sub: "无损内嵌 · 突破版权拦截",
      metric: String(c.cloud_private),
      tag: "私有内嵌",
      footLeft: "/cloud/lyric/get 实证",
      footRight: "筛选查看 →",
      action: () => { state.libFilter = "cloud_private"; switchTab("library"); },
    },
    {
      title: "缺歌词待修复",
      sub: "一键匹配或内嵌直传",
      metric: String(c.missing),
      tag: c.missing > 0 ? "待处理" : "已清零",
      footLeft: c.missing > 0 ? "点击立即修复" : "全部人声曲目完整",
      footRight: "去处理 →",
      action: () => { state.libFilter = "missing"; switchTab("library"); },
    },
    {
      title: "新歌内嵌直传",
      sub: "拖入 MP3/FLAC/AAC 自动找词",
      metric: "Studio",
      tag: "常用工坊",
      footLeft: "零改动原文件 · 保封面",
      footRight: "打开工坊 →",
      action: () => switchTab("studio"),
    },
  ];
}

function buildCarouselDOM() {
  if (carouselPhys.built) return;
  const track = $("carouselTrack");
  track.innerHTML = "";
  carouselPhys.leafEls = [];
  carouselPhys.cardEls = [];

  for (const side of [-1, 1]) {
    for (let k = 1; k <= 5; k++) {
      const leaf = document.createElement("div");
      leaf.className = "glass-leaf";
      track.appendChild(leaf);
      carouselPhys.leafEls.push({ el: leaf, side, k });
    }
  }

  const cards = getCarouselCards();
  cards.forEach((card, idx) => {
    const el = document.createElement("div");
    el.className = "spatial-card frosted-dark";
    el.innerHTML = `
      <div class="sc-top">
        <div>
          <div class="sc-title"></div>
          <div class="sc-sub"></div>
        </div>
        <span class="sc-tag"></span>
      </div>
      <div class="sc-metric"></div>
      <div class="sc-foot">
        <span class="sc-fl"></span>
        <span class="sc-fr"></span>
      </div>
    `;
    el.addEventListener("click", (e) => {
      if (carouselPhys.didDrag) {
        e.preventDefault();
        return;
      }
      const n = carouselPhys.cardEls.length;
      const active = ((Math.round(carouselPhys.target) % n) + n) % n;
      if (idx === active) {
        getCarouselCards()[idx].action();
      } else {
        let diff = idx - active;
        if (diff > n / 2) diff -= n;
        if (diff < -n / 2) diff += n;
        stepCarousel(diff);
      }
    });
    track.appendChild(el);
    carouselPhys.cardEls.push(el);
  });

  carouselPhys.built = true;
}

function updateCarouselContent() {
  const cards = getCarouselCards();
  const n = cards.length;
  const active = ((Math.round(carouselPhys.target) % n) + n) % n;
  state.carouselIdx = active;
  $("carouselIndicator").textContent = `${active + 1} / ${n}`;
  $("arcBadge").textContent = state.scan ? `${Math.round(state.scan.coverage)}%` : "LyricOS";

  cards.forEach((card, idx) => {
    const el = carouselPhys.cardEls[idx];
    if (!el) return;
    el.querySelector(".sc-title").textContent = card.title;
    el.querySelector(".sc-sub").textContent = card.sub;
    el.querySelector(".sc-tag").textContent = card.tag;
    el.querySelector(".sc-metric").textContent = card.metric;
    el.querySelector(".sc-fl").textContent = card.footLeft;
    el.querySelector(".sc-fr").textContent = card.footRight;
  });
}

function applyCarouselTransforms() {
  const n = carouselPhys.cardEls.length;
  if (!n) return;
  const p = carouselPhys;
  const activeNearest = ((Math.round(p.pos) % n) + n) % n;

  // Flanking decorative frosted glass leaves react with layered coupled sway & opposite depth parallax
  p.leafEls.forEach(({ el, side, k }) => {
    const depth = k / 5;
    const leafSway = p.swaySide * (1.05 + depth * 0.45);
    const swayShift = leafSway * (3.2 + k * 0.9);
    const parallaxX = -p.px * (11 + k * 4.5);
    const parallaxY = -p.py * (4 + k * 1.5);
    const x = side * (312 + k * 42) + swayShift + parallaxX;
    const y = parallaxY + Math.abs(leafSway) * 0.35;
    const z = -190 - k * 48;
    const ry = side * -(44 + k * 5) + leafSway * (1.35 + depth * 0.85) + p.px * 6.5;
    const rz = leafSway * (0.45 + depth * 0.28);
    const opacity = Math.max(0.14, 0.52 - k * 0.08);
    el.style.transform = `translate(-50%, -50%) translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, ${z}px) rotateY(${ry.toFixed(2)}deg) rotateZ(${rz.toFixed(2)}deg) scale(${(0.86 - k * 0.04).toFixed(3)})`;
    el.style.opacity = opacity.toFixed(2);
  });

  // Main 5 interactive 3D glass cards (3 visible primary panes sway with staggered coupled inertia)
  p.cardEls.forEach((el, idx) => {
    let diff = idx - (((p.pos % n) + n) % n);
    if (diff > n / 2) diff -= n;
    if (diff < -n / 2) diff += n;

    const absD = Math.abs(diff);
    const intDiff = (() => {
      let d = idx - activeNearest;
      if (d > n / 2) d -= n;
      if (d < -n / 2) d += n;
      return d;
    })();

    let variant = "frosted-dark";
    if (intDiff === 0) variant = "frosted-silver";
    else if (intDiff === 1) variant = "frosted-emerald";
    const depthClass = intDiff === 0 ? "" : (Math.abs(intDiff) >= 2 ? " side-card far-card" : " side-card");
    const wantClass = `spatial-card ${variant}${depthClass}`;
    if (el.className !== wantClass) el.className = wantClass;

    // Coupled per-pane glass sway: front pane leads, left/right side panes follow with staggered elastic wave
    const sideBlend = Math.min(1, absD);
    const paneSway = p.sway * (1 - sideBlend * 0.62) + p.swaySide * (sideBlend * 0.92);
    const frontFactor = Math.max(0.28, 1 - absD * 0.30);
    const swayGain = 1 + absD * 0.24;

    const x = diff * 238 + p.px * 24 * frontFactor + paneSway * 6.4 * swayGain;
    const y = p.py * 9 * frontFactor + Math.abs(paneSway) * 0.55 * (0.4 + absD);
    const z = 58 - absD * 148 + (absD < 0.6 ? (0.6 - absD) * 20 : 0) + (diff * paneSway * 1.4);
    const ry = -diff * 28 - (absD < 0.5 ? 4 * (1 - absD * 2) : 0) + p.px * 12.5 * frontFactor + paneSway * 2.15 * swayGain;
    const rx = -p.py * 7.5 * frontFactor;
    const rz = paneSway * 0.68 * swayGain + p.px * 1.6 * frontFactor;
    const scale = Math.max(0.75, 1.04 - absD * 0.14);
    const zIndex = Math.round(24 - absD * 5);
    const opacity = absD >= 2.4
      ? 0
      : (absD > 1.8 ? Math.max(0, ((2.4 - absD) / 0.6) * 0.42) : Math.max(0.42, 1 - absD * 0.26));

    el.style.transform = `translate(-50%, -50%) translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, ${z.toFixed(1)}px) rotateY(${ry.toFixed(2)}deg) rotateX(${rx.toFixed(2)}deg) rotateZ(${rz.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
    el.style.zIndex = String(zIndex);
    el.style.opacity = opacity.toFixed(3);
    el.style.pointerEvents = absD >= 2.25 ? "none" : "";

    // Dynamic glass specular highlight & diagonal reflection band glide smoothly with sway & pointer
    const sheenX = Math.max(4, Math.min(96, 50 + p.px * 42 + paneSway * 5.2 - diff * 18));
    const sheenY = Math.max(8, Math.min(92, 34 + p.py * 34));
    const sheenAngle = 118 + p.px * 18 + paneSway * 3.4;
    el.style.setProperty("--mx", `${sheenX.toFixed(1)}%`);
    el.style.setProperty("--my", `${sheenY.toFixed(1)}%`);
    el.style.setProperty("--sheen-angle", `${sheenAngle.toFixed(1)}deg`);
  });
}

function tickCarouselPhysics(ts) {
  const p = carouselPhys;
  const dt = p.lastTs ? Math.min(0.04, (ts - p.lastTs) / 1000) : 0.016;
  p.lastTs = ts;

  if (!p.dragging) {
    // Underdamped spring for smooth slide + tactile glass bounce
    const stiffness = 155;
    const damping = 15.2;
    const force = (p.target - p.pos) * stiffness;
    p.vel += (force - p.vel * damping) * dt;
    p.pos += p.vel * dt;
    // Primary glass pane spring (underdamped ζ ≈ 0.39 -> organic 1.5-cycle left/right glass rock)
    p.swayVel += (-p.vel * 18 - p.sway * 74 - p.swayVel * 6.8) * dt;
  } else {
    // While dragging, sway gently tilts in drag direction
    p.swayVel += (-p.sway * 58 - p.swayVel * 9.5) * dt;
  }
  p.sway += p.swayVel * dt;
  p.sway = Math.max(-15, Math.min(15, p.sway));

  // Coupled secondary spring for left/right glass panes so they trail & wobble in a staggered wave
  p.swaySideVel += ((p.sway - p.swaySide) * 92 - p.swaySide * 18 - p.swaySideVel * 6.4) * dt;
  p.swaySide += p.swaySideVel * dt;
  p.swaySide = Math.max(-16, Math.min(16, p.swaySide));

  // Smooth pointer parallax easing
  const ease = 1 - Math.exp(-dt * 10);
  p.px += (p.targetPx - p.px) * ease;
  p.py += (p.targetPy - p.py) * ease;

  applyCarouselTransforms();

  const settled =
    !p.dragging &&
    !p.hovering &&
    Math.abs(p.target - p.pos) < 0.0008 &&
    Math.abs(p.vel) < 0.002 &&
    Math.abs(p.sway) < 0.015 &&
    Math.abs(p.swayVel) < 0.04 &&
    Math.abs(p.swaySide) < 0.015 &&
    Math.abs(p.swaySideVel) < 0.04 &&
    Math.abs(p.px) < 0.002 &&
    Math.abs(p.py) < 0.002;

  if (settled) {
    p.pos = p.target;
    p.vel = 0;
    p.sway = 0;
    p.swayVel = 0;
    p.swaySide = 0;
    p.swaySideVel = 0;
    p.px = 0;
    p.py = 0;
    applyCarouselTransforms();
    p.rafId = null;
    p.lastTs = 0;
  } else {
    p.rafId = requestAnimationFrame(tickCarouselPhysics);
  }
}

function kickCarouselLoop() {
  if (!carouselPhys.rafId) {
    carouselPhys.lastTs = 0;
    carouselPhys.rafId = requestAnimationFrame(tickCarouselPhysics);
  }
}

function stepCarousel(delta) {
  buildCarouselDOM();
  carouselPhys.target += delta;
  // Crisp directional sway impulse so all 3 glass panes lean & rock organically!
  carouselPhys.swayVel += -Math.sign(delta) * 34;
  updateCarouselContent();
  kickCarouselLoop();
}

function renderCarousel() {
  buildCarouselDOM();
  updateCarouselContent();
  applyCarouselTransforms();
  kickCarouselLoop();
}

$("carouselPrev").addEventListener("click", () => stepCarousel(-1));
$("carouselNext").addEventListener("click", () => stepCarousel(1));

// Wheel / trackpad horizontal or vertical swipe on 3D stage
$("stage3d").addEventListener("wheel", (e) => {
  const mag = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (Math.abs(mag) > 8) {
    e.preventDefault();
    const now = performance.now();
    if (now < carouselPhys.wheelLockUntil) {
      // Even during lock, add gentle live sway feedback!
      carouselPhys.swayVel += -Math.sign(mag) * 5;
      kickCarouselLoop();
      return;
    }
    carouselPhys.wheelLockUntil = now + 260;
    stepCarousel(mag > 0 ? 1 : -1);
  }
}, { passive: false });

// Direct pointer drag + mouse-sweep inertial glass sway + 3D parallax tilt & sheen
(function bindStage3DInteractions() {
  const stage = $("stage3d");

  stage.addEventListener("pointermove", (e) => {
    const rect = stage.getBoundingClientRect();
    const nx = Math.max(-1, Math.min(1, ((e.clientX - rect.left) / rect.width - 0.5) * 2));
    const ny = Math.max(-1, Math.min(1, ((e.clientY - rect.top) / rect.height - 0.5) * 2));
    carouselPhys.hovering = true;
    carouselPhys.targetPx = nx;
    carouselPhys.targetPy = ny;

    // Gentle directional sway when sweeping cursor left/right over the 3 glass panes
    if (!carouselPhys.dragging && carouselPhys.lastMovePx !== null) {
      const dpx = nx - carouselPhys.lastMovePx;
      if (Math.abs(dpx) > 0.002) {
        carouselPhys.swayVel += Math.max(-12, Math.min(12, dpx * 32));
      }
    }
    carouselPhys.lastMovePx = nx;

    if (carouselPhys.pointerDown) {
      const dx = e.clientX - carouselPhys.dragStartX;
      // Only capture pointer & enter drag state once threshold (> 6px) is exceeded so clicks on cards stay intact!
      if (!carouselPhys.dragging && Math.abs(dx) > 6) {
        carouselPhys.dragging = true;
        carouselPhys.didDrag = true;
        stage.classList.add("dragging");
        try { stage.setPointerCapture?.(e.pointerId); } catch (_) {}
      }
      if (carouselPhys.dragging) {
        const now = performance.now();
        const stepDx = e.clientX - carouselPhys.lastDragX;
        const stepDt = Math.max(0.004, (now - carouselPhys.lastDragTs) / 1000);
        carouselPhys.dragVel = carouselPhys.dragVel * 0.5 + (stepDx / stepDt) * 0.5;
        carouselPhys.lastDragX = e.clientX;
        carouselPhys.lastDragTs = now;
        carouselPhys.pos = carouselPhys.dragStartPos - dx / 235;
        carouselPhys.swayVel += Math.max(-20, Math.min(20, stepDx * 0.65));
      }
    }
    kickCarouselLoop();
  });

  stage.addEventListener("pointerleave", () => {
    carouselPhys.hovering = false;
    carouselPhys.lastMovePx = null;
    carouselPhys.targetPx = 0;
    carouselPhys.targetPy = 0;
    kickCarouselLoop();
  });

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    carouselPhys.pointerDown = true;
    carouselPhys.pointerId = e.pointerId;
    carouselPhys.dragging = false;
    carouselPhys.didDrag = false;
    carouselPhys.dragStartX = e.clientX;
    carouselPhys.lastDragX = e.clientX;
    carouselPhys.lastDragTs = performance.now();
    carouselPhys.dragVel = 0;
    carouselPhys.dragStartPos = carouselPhys.pos;
    kickCarouselLoop();
  });

  function finishDrag(e) {
    if (!carouselPhys.pointerDown) return;
    carouselPhys.pointerDown = false;
    const wasDragging = carouselPhys.dragging;
    carouselPhys.dragging = false;
    stage.classList.remove("dragging");

    if (wasDragging) {
      try {
        if (carouselPhys.pointerId !== null && stage.hasPointerCapture?.(carouselPhys.pointerId)) {
          stage.releasePointerCapture(carouselPhys.pointerId);
        }
      } catch (_) {}
      const dx = e.clientX - carouselPhys.dragStartX;
      const fastFlick = Math.abs(carouselPhys.dragVel) > 360;
      if (Math.abs(dx) > 45 || fastFlick) {
        const dir = (fastFlick ? carouselPhys.dragVel < 0 : dx < 0) ? 1 : -1;
        carouselPhys.target = Math.round(carouselPhys.dragStartPos) + dir;
        carouselPhys.swayVel += -dir * 26;
      } else {
        carouselPhys.target = Math.round(carouselPhys.pos);
        carouselPhys.swayVel += Math.max(-18, Math.min(18, -dx * 0.35));
      }
      updateCarouselContent();
      kickCarouselLoop();
      setTimeout(() => { carouselPhys.didDrag = false; }, 60);
    }
    carouselPhys.pointerId = null;
  }

  stage.addEventListener("pointerup", finishDrag);
  stage.addEventListener("pointercancel", finishDrag);
  window.addEventListener("pointerup", finishDrag);

  // Keyboard left/right support when viewing dashboard
  window.addEventListener("keydown", (e) => {
    if (state.activeTab !== "dashboard") return;
    if (e.target && ["INPUT", "TEXTAREA"].includes(e.target.tagName)) return;
    if (e.key === "ArrowLeft") stepCarousel(-1);
    else if (e.key === "ArrowRight") stepCarousel(1);
  });
})();

// ==================== Interactive 3-Layer Health Glass Deck (Click-to-Cycle + Live Task Linkage) ====================
const healthDeck = {
  frontIdx: 0,
  animating: false,
  workingTask: null,
  wasWorking: false,
};

function getHealthDeckLayers() {
  const deck = $("healthGlassDeck");
  if (!deck) return [];
  return Array.from(deck.querySelectorAll(".fg-layer"));
}

function renderHealthGlassDeck() {
  const deck = $("healthGlassDeck");
  if (!deck) return;
  const s = state.scan;
  const c = s ? s.counts : { official: 0, cloud_private: 0, missing: 0, instrumental: 0 };
  const total = s ? s.total : 0;
  const vocalTotal = Math.max(0, total - c.instrumental);
  const pct = s ? Math.round(s.coverage) : 0;
  const officialShare = vocalTotal > 0 ? Math.round((c.official * 100) / vocalTotal) : 0;
  const privateShare = vocalTotal > 0 ? Math.round((c.cloud_private * 100) / vocalTotal) : 0;

  const isWorking = Boolean(healthDeck.workingTask);
  deck.classList.toggle("is-working", isWorking);

  // Card 0: Overall Health (or live task telemetry while background engine is running)
  const dot0 = $("fgDot0");
  if (isWorking) {
    const t = healthDeck.workingTask;
    const tPct = t.total > 0 ? Math.min(100, Math.round((t.done * 100) / t.total)) : (t.pct || 18);
    if (dot0) dot0.className = "fg-dot dot-health";
    $("fgLabel0").textContent = t.title || "同步引擎运行中";
    $("fgPill0").textContent = "同步中";
    $("fgSub0").textContent = t.message || "正在处理云盘歌词任务...";
    $("fgBar0").style.width = `${Math.max(10, tPct)}%`;
    $("fgNum0").textContent = `${tPct}%`;
  } else {
    if (dot0) dot0.className = `fg-dot ${c.missing > 0 ? "dot-warn" : "dot-health"}`;
    $("fgLabel0").textContent = "全端歌词覆盖率";
    $("fgPill0").textContent = "1 / 3";
    $("fgSub0").textContent = !s
      ? "点击下方按钮立即开始全盘体检"
      : (c.missing > 0
          ? `还有 ${c.missing} 首缺词待修复 · 纯音乐 ${c.instrumental} 首`
          : `全部 ${vocalTotal} 首人声已全端同步`);
    $("fgBar0").style.width = `${pct}%`;
    $("fgNum0").textContent = s ? `${pct}%` : "--%";
  }

  // Card 1: Official Synced Tracks
  $("fgSub1").textContent = s
    ? `占人声曲目 ${officialShare}% · 官方封面与评论`
    : "官方同步 · 含封面与评论";
  $("fgBar1").style.width = `${officialShare}%`;
  $("fgNum1").textContent = `${c.official} 首`;

  // Card 2: Private Embedded Tracks
  $("fgSub2").textContent = s
    ? `占人声曲目 ${privateShare}% · 无损内嵌突破拦截`
    : "无损标签 · 突破版权拦截";
  $("fgBar2").style.width = `${privateShare}%`;
  $("fgNum2").textContent = `${c.cloud_private} 首`;

  // Apply slot ordering unless mid-shuffle animation
  if (!healthDeck.animating) {
    const layers = getHealthDeckLayers();
    const n = layers.length;
    layers.forEach((el, idx) => {
      const slot = (idx - healthDeck.frontIdx + n) % n;
      el.dataset.slot = String(slot);
    });
  }
}

function flashFrontDeckSheen() {
  const layers = getHealthDeckLayers();
  const front = layers[healthDeck.frontIdx];
  if (!front) return;
  front.classList.remove("sheen-flash");
  void front.offsetWidth;
  front.classList.add("sheen-flash");
  setTimeout(() => front.classList.remove("sheen-flash"), 560);
}

function setHealthDeckWorking(taskObj) {
  const prevWorking = healthDeck.wasWorking;
  healthDeck.workingTask = taskObj || null;
  const nowWorking = Boolean(healthDeck.workingTask);

  // When a task freshly starts, bring Card 0 (live engine status) to the front automatically
  if (nowWorking && !prevWorking && healthDeck.frontIdx !== 0 && !healthDeck.animating) {
    healthDeck.frontIdx = 0;
  }
  renderHealthGlassDeck();

  // When a task finishes, trigger a celebratory glass glint sweep on the front card
  if (!nowWorking && prevWorking) {
    flashFrontDeckSheen();
  }
  healthDeck.wasWorking = nowWorking;
}

function cycleHealthGlassDeck() {
  const layers = getHealthDeckLayers();
  if (layers.length < 3 || healthDeck.animating) return;
  healthDeck.animating = true;

  const n = layers.length;
  const outgoingIdx = healthDeck.frontIdx;
  const outgoingEl = layers[outgoingIdx];
  const nextFrontIdx = (outgoingIdx + 1) % n;

  // Phase 1: Flick front card out cleanly
  outgoingEl.classList.add("is-dealing");

  setTimeout(() => {
    healthDeck.frontIdx = nextFrontIdx;

    // Position outgoing card seamlessly at the back without flashing across the middle
    outgoingEl.classList.remove("is-dealing");
    outgoingEl.classList.add("no-transition", "is-tucking");
    outgoingEl.dataset.slot = String(n - 1);
    void outgoingEl.offsetWidth;

    // Promote remaining cards forward into their new slots
    layers.forEach((el, idx) => {
      if (idx === outgoingIdx) return;
      const slot = (idx - nextFrontIdx + n) % n;
      el.dataset.slot = String(slot);
    });

    // Release outgoing card to glide softly into the back slot
    requestAnimationFrame(() => {
      outgoingEl.classList.remove("no-transition", "is-tucking");
      flashFrontDeckSheen();
    });

    setTimeout(() => {
      healthDeck.animating = false;
      renderHealthGlassDeck();
    }, 340);
  }, 190);
}

(function bindHealthDeckInteractions() {
  const deck = $("healthGlassDeck");
  if (!deck) return;
  deck.addEventListener("click", () => cycleHealthGlassDeck());
  deck.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      cycleHealthGlassDeck();
    }
  });
})();

// ==================== Dashboard & Cloud Scan ====================
async function loadCachedScan() {
  try {
    const res = await apiGet("/api/cloud/cache");
    if (res.cache) {
      state.scan = res.cache;
      renderDashboard();
      renderLibrary();
    } else {
      renderCarousel();
      renderHealthGlassDeck();
    }
  } catch (e) {
    renderCarousel();
    renderHealthGlassDeck();
  }
}

function renderDashboard() {
  renderCarousel();
  renderHealthGlassDeck();
  const s = state.scan;
  if (!s) return;

  const c = s.counts;
  const hasLrc = c.official + c.cloud_private;
  const pct = Math.round(s.coverage);
  $("heroCoverage").textContent = `${pct}%`;
  $("heroProgressFill").style.width = `${pct}%`;
  $("heroSyncCount").textContent = `${hasLrc} / ${s.total} 首已具备滚动歌词`;
  $("heroMissingNote").textContent = c.missing > 0 ? `仍有 ${c.missing} 首待修复（含 ${c.instrumental} 首纯音乐）` : `全部人声曲目均已支持全设备滚动歌词`;

  const dt = new Date(s.scanned_at * 1000);
  $("scanTimeChip").textContent = `上次体检 ${dt.toLocaleString("zh-CN", { hour12: false })}`;

  // Left Bento Quick List: prioritize missing tracks, else show latest cloud_private tracks
  const missing = s.songs.filter((x) => x.status === "missing");
  const list = missing.length > 0 ? missing.slice(0, 8) : s.songs.slice(0, 8);
  $("leftListSub").textContent = missing.length > 0 ? `共 ${missing.length} 首缺歌词，可直接一键匹配` : `无缺词曲目 · 展示最新云盘同步曲目`;
  const box = $("dashboardQuickList");
  box.innerHTML = "";
  list.forEach((song) => {
    const row = document.createElement("div");
    row.className = "mini-row";
    row.innerHTML = `
      <div class="mini-row-left">
        <div class="mini-row-title">${escapeHtml(song.songName)}</div>
        <div class="mini-row-sub">${escapeHtml(song.artist)} · ${escapeHtml(song.lyricInfo)}</div>
      </div>
      <button class="tbl-btn ${song.status === "missing" ? "emerald" : ""}">${song.status === "missing" ? "去匹配" : "看歌词"}</button>
    `;
    row.querySelector("button").addEventListener("click", () => {
      if (song.status === "missing") openMatchModal(song);
      else openLyricModal(song.songId, song.songName, song.artist);
    });
    box.appendChild(row);
  });
}

async function triggerCloudScan() {
  if (!state.user.logged_in) {
    openQrModal();
    toast("请先扫码登录网易云音乐");
    return;
  }
  try {
    $("scanIcon").classList.add("spinning");
    await apiPost("/api/cloud/scan");
    setHealthDeckWorking({ title: "云盘全量歌词体检", message: "正在连接网易云盘同步引擎...", pct: 10 });
    toast("已启动云盘全量歌词体检");
    pollTasksNow();
  } catch (e) {
    $("scanIcon").classList.remove("spinning");
    setHealthDeckWorking(null);
    toast(e.message, true);
  }
}

$("quickScanBtn").addEventListener("click", triggerCloudScan);
$("heroScanBtn").addEventListener("click", triggerCloudScan);
$("libRescanBtn").addEventListener("click", triggerCloudScan);

// ==================== Cloud Library View ====================
function renderLibrary() {
  const s = state.scan;
  const tbody = $("libraryTbody");
  if (!s) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">请先扫码登录并点击「刷新体检」加载云盘歌曲</td></tr>`;
    return;
  }
  const c = s.counts;
  $("cnt-all").textContent = s.total;
  $("cnt-missing").textContent = c.missing;
  $("cnt-official").textContent = c.official;
  $("cnt-cloud_private").textContent = c.cloud_private;
  $("cnt-instrumental").textContent = c.instrumental;

  document.querySelectorAll(".filter-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.filter === state.libFilter);
  });

  const q = state.libQuery.trim().toLowerCase();
  const filtered = s.songs.filter((song) => {
    if (state.libFilter !== "all" && song.status !== state.libFilter) return false;
    if (!q) return true;
    return (
      (song.songName || "").toLowerCase().includes(q) ||
      (song.artist || "").toLowerCase().includes(q) ||
      (song.fileName || "").toLowerCase().includes(q) ||
      (song.album || "").toLowerCase().includes(q)
    );
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">当前筛选条件下没有歌曲</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  const frag = document.createDocumentFragment();
  filtered.slice(0, 400).forEach((song, i) => {
    const tr = document.createElement("tr");
    const statusLabel = {
      official: `官方 · ${song.lyricLines || ""}行`,
      cloud_private: `私有同步 · ${song.lyricLines || ""}行`,
      missing: "缺失歌词",
      instrumental: "纯音乐/BGM",
    }[song.status] || song.lyricInfo;

    const thumbHtml = song.picUrl
      ? `<img class="song-thumb" src="${song.picUrl}?param=80y80" loading="lazy" alt="" />`
      : `<div class="song-thumb">♪</div>`;

    tr.innerHTML = `
      <td class="muted">${i + 1}</td>
      <td>
        <div class="song-cell">
          ${thumbHtml}
          <div>
            <div class="song-name">${escapeHtml(song.songName)}</div>
            <div class="song-artist">${escapeHtml(song.artist)}</div>
          </div>
        </div>
      </td>
      <td>
        <div>${escapeHtml(song.album)}</div>
        <div class="file-sub">${escapeHtml(song.fileName)}</div>
      </td>
      <td><span class="badge ${song.status}">${statusLabel}</span></td>
      <td>
        <div class="row-actions">
          <button class="tbl-btn" data-act="preview">看词</button>
          <button class="tbl-btn ${song.status === "missing" ? "emerald" : ""}" data-act="match">匹配纠正</button>
          <button class="tbl-btn" data-act="studio">内嵌替换</button>
        </div>
      </td>
    `;
    tr.querySelector('[data-act="preview"]').addEventListener("click", () => openLyricModal(song.songId, song.songName, song.artist));
    tr.querySelector('[data-act="match"]').addEventListener("click", () => openMatchModal(song));
    tr.querySelector('[data-act="studio"]').addEventListener("click", () => {
      state.studioFile = null;
      state.studioCloudSource = {
        songId: song.songId,
        songName: song.songName,
        fileName: song.fileName || `${song.songName}.mp3`,
        artist: song.artist === "未知歌手" ? "" : song.artist,
        album: song.album === "未知专辑" ? "" : song.album,
      };
      $("stTitle").value = song.songName;
      $("stArtist").value = song.artist === "未知歌手" ? "" : song.artist;
      $("stAlbum").value = song.album === "未知专辑" ? "" : song.album;
      $("stReplaceSid").value = String(song.songId);
      $("stSyncPl").checked = true;
      $("stDelOld").checked = true;
      if ($("stAdvBox")) $("stAdvBox").open = true;
      $("stSearchInput").value = `${song.songName} ${song.artist === "未知歌手" ? "" : song.artist}`.trim();
      if (song.artist && song.artist.includes("周杰伦")) $("stArtistMode").checked = true;
      renderStudioSourceUI();
      switchTab("studio");
      toast(`已绑定云盘原音源「${song.songName}」— 无需拖本地文件，选好歌词即可一键自动拉取并替换`);
      runStudioSearch();
    });
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

document.querySelectorAll(".filter-pill").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.libFilter = btn.dataset.filter;
    renderLibrary();
  });
});
$("libSearch").addEventListener("input", (e) => {
  state.libQuery = e.target.value;
  renderLibrary();
});

// ==================== Batch Queue for Copyright-Blocked Tracks ====================
function addToBatchQueue(cloudSong, targetItem) {
  if (state.batchQueue.some((x) => x.oldSongId === cloudSong.songId)) {
    toast("该曲目已在批量内嵌队列中");
    return;
  }
  state.batchQueue.push({
    oldSongId: cloudSong.songId,
    fileName: cloudSong.fileName,
    songName: cloudSong.songName,
    targetId: targetItem.id,
    targetName: targetItem.name,
    targetArtist: targetItem.artist,
    targetAlbum: targetItem.album,
  });
  renderBatchBanner();
  toast(`已加入内嵌重传队列：${targetItem.name}`);
}

function renderBatchBanner() {
  const n = state.batchQueue.length;
  $("batchBanner").classList.toggle("hidden", n === 0);
  $("batchQueueText").textContent = `已加入 ${n} 首受限曲目到「无损内嵌歌词重传 + 歌单无损迁移」队列`;
}

$("clearBatchBtn").addEventListener("click", () => {
  state.batchQueue = [];
  renderBatchBanner();
});

$("runBatchEmbedBtn").addEventListener("click", async () => {
  if (state.batchQueue.length === 0) return;
  try {
    await apiPost("/api/batch/embed", {
      items: state.batchQueue,
      localDir: $("batchLocalDir").value.trim(),
      syncPlaylists: $("batchSyncPl").checked,
      deleteOld: $("batchDelOld").checked,
    });
    toast(`已启动 ${state.batchQueue.length} 首批量内嵌重传任务`);
    state.batchQueue = [];
    renderBatchBanner();
    switchTab("tasks");
    pollTasksNow();
  } catch (e) {
    toast(e.message, true);
  }
});

// ==================== Match Modal ====================
function openMatchModal(cloudSong) {
  state.matchTargetCloudSong = cloudSong;
  $("matchModalTitle").textContent = `匹配纠正：${cloudSong.songName}`;
  $("matchModalSub").textContent = `云盘文件：${cloudSong.fileName} (songId=${cloudSong.songId})`;
  const artistPart = cloudSong.artist && cloudSong.artist !== "未知歌手" ? cloudSong.artist : "";
  const isJay = `${cloudSong.artist} ${cloudSong.fileName}`.includes("周杰伦");
  $("matchArtistMode").checked = isJay;
  $("matchSearchInput").value = isJay ? `周杰伦 ${cloudSong.songName}` : `${cloudSong.songName} ${artistPart}`.trim();
  $("matchAlert").classList.add("hidden");
  $("matchModal").classList.remove("hidden");
  runMatchSearch();
}

async function runMatchSearch() {
  const q = $("matchSearchInput").value.trim();
  if (!q) return;
  const artistMode = $("matchArtistMode").checked;
  const box = $("matchResults");
  box.innerHTML = `<div class="empty-hint">正在检索网易云曲库...</div>`;
  try {
    const res = await apiGet(`/api/search?q=${encodeURIComponent(q)}&artist_mode=${artistMode ? 1 : 0}&limit=10`);
    const items = res.items || [];
    if (items.length === 0) {
      box.innerHTML = `<div class="empty-hint">未找到结果。若是周杰伦等版权受限歌手，请勾选「歌手全专辑模式」并按「歌手名 歌名」搜索。</div>`;
      return;
    }
    box.innerHTML = "";
    items.forEach((it) => {
      const row = document.createElement("div");
      row.className = "search-item";
      row.innerHTML = `
        <div class="mini-row-left">
          <div class="mini-row-title">${escapeHtml(it.name)} <span class="muted">· ${escapeHtml(it.artist)}</span></div>
          <div class="mini-row-sub">${escapeHtml(it.album)} · ID: ${it.id} · ${it.hasLyrics ? `${it.lyricLines} 行滚动歌词` : "无有效歌词"}</div>
        </div>
        <div class="row-actions">
          ${it.hasLyrics ? `<button class="tbl-btn" data-a="lrc">看词</button>` : ""}
          <button class="tbl-btn emerald" data-a="bind">绑定匹配</button>
          ${it.hasLyrics ? `<button class="tbl-btn" data-a="queue" title="用于周杰伦等版权受限曲目">+ 内嵌队列</button>` : ""}
        </div>
      `;
      if (it.hasLyrics) {
        row.querySelector('[data-a="lrc"]').addEventListener("click", () => {
          $("lyricModalTitle").textContent = `${it.name} - ${it.artist}`;
          $("lyricModalMeta").textContent = `官方条目 ID ${it.id} · ${it.lyricLines} 行滚动歌词`;
          $("lyricPreviewBox").textContent = it.lyric;
          $("lyricModal").classList.remove("hidden");
        });
        row.querySelector('[data-a="queue"]').addEventListener("click", () => {
          addToBatchQueue(state.matchTargetCloudSong, it);
          $("matchModal").classList.add("hidden");
        });
      }
      row.querySelector('[data-a="bind"]').addEventListener("click", async () => {
        try {
          const r = await apiPost("/api/cloud/match", {
            cloudSongId: state.matchTargetCloudSong.songId,
            targetSongId: it.id,
          });
          if (r.ok) {
            toast(`匹配成功：${it.name}`);
            $("matchModal").classList.add("hidden");
            await loadCachedScan();
          } else if (r.copyright_blocked) {
            const alertBox = $("matchAlert");
            alertBox.classList.remove("hidden");
            alertBox.innerHTML = `
              <span>网易云版权拦截（${escapeHtml(r.message)}）：无法直接绑定，建议改用「无损内嵌歌词重传」绕过限制！</span>
              <button class="tbl-btn emerald" id="quickQueueBtn">加入内嵌队列</button>
            `;
            $("quickQueueBtn").addEventListener("click", () => {
              addToBatchQueue(state.matchTargetCloudSong, it);
              $("matchModal").classList.add("hidden");
            });
          } else {
            toast(r.message, true);
          }
        } catch (e) {
          toast(e.message, true);
        }
      });
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = `<div class="empty-hint">搜索失败：${escapeHtml(e.message)}</div>`;
  }
}

$("matchSearchBtn").addEventListener("click", runMatchSearch);
$("matchSearchInput").addEventListener("keydown", (e) => { if (e.key === "Enter") runMatchSearch(); });
$("closeMatchModal").addEventListener("click", () => $("matchModal").classList.add("hidden"));

// ==================== Lyric Preview Modal ====================
async function openLyricModal(songId, name, artist) {
  $("lyricModalTitle").textContent = `${name} - ${artist}`;
  $("lyricModalMeta").textContent = "正在加载云端歌词...";
  $("lyricPreviewBox").textContent = "";
  $("lyricModal").classList.remove("hidden");
  try {
    const res = await apiGet(`/api/lyric/get?id=${songId}`);
    const srcMap = { official: "官方曲库歌词", cloud_private: "云盘私有同步歌词 (/cloud/lyric/get)", none: "无歌词" };
    $("lyricModalMeta").textContent = `来源：${srcMap[res.source] || res.source} · ${res.info}`;
    $("lyricPreviewBox").textContent = res.bilingualLyric || res.lyric || "（当前歌曲暂无歌词）";
  } catch (e) {
    $("lyricModalMeta").textContent = "加载失败：" + e.message;
  }
}
$("closeLyricModal").addEventListener("click", () => $("lyricModal").classList.add("hidden"));

// ==================== Studio: Drag, Inspect, Search LRC, Shift, Upload / Export ====================
function bindDropzone(zoneEl, inputEl, onFile) {
  zoneEl.addEventListener("click", () => inputEl.click());
  inputEl.addEventListener("change", () => {
    if (inputEl.files && inputEl.files[0]) onFile(inputEl.files[0]);
    inputEl.value = "";
  });
  ["dragenter", "dragover"].forEach((ev) => {
    zoneEl.addEventListener(ev, (e) => { e.preventDefault(); zoneEl.classList.add("drag-over"); });
  });
  ["dragleave", "drop"].forEach((ev) => {
    zoneEl.addEventListener(ev, (e) => { e.preventDefault(); zoneEl.classList.remove("drag-over"); });
  });
  zoneEl.addEventListener("drop", (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) onFile(f);
  });
}

const SUPPORTED_AUDIO_EXTS = ["mp3", "flac", "aac", "m4a", "mp4", "wav", "ogg", "oga", "opus", "wma", "aiff", "aif", "ape"];

function renderStudioSourceUI() {
  const dz = $("studioDropzone");
  const clearBtn = $("clearCloudSrcBtn");
  const icon = $("studioDropIcon");
  const upBtn = $("stUploadCloudBtn");
  const expBtn = $("stExportLocalBtn");

  if (state.studioFile) {
    dz.classList.remove("cloud-bound");
    if (clearBtn) clearBtn.classList.add("hidden");
    if (icon) icon.textContent = "♪";
    if (upBtn) upBtn.textContent = "无损内嵌并直传网易云盘";
    if (expBtn) expBtn.textContent = "仅导出带内嵌歌词的音频文件";
  } else if (state.studioCloudSource) {
    const src = state.studioCloudSource;
    dz.classList.add("cloud-bound");
    if (clearBtn) clearBtn.classList.remove("hidden");
    if (icon) icon.textContent = "☁";
    $("studioFileLabel").textContent = `已直连云盘原音源：${src.fileName}`;
    $("studioFileMeta").textContent = `无需再上传本地音频 · 直传时自动从你的云盘拉取原音、内嵌歌词并替换旧副本（也可拖入本地高音质文件覆盖）`;
    if (upBtn) upBtn.textContent = "自动拉取云盘音源 · 内嵌并替换旧副本";
    if (expBtn) expBtn.textContent = "拉取云盘音源并导出内嵌文件";
  } else {
    dz.classList.remove("cloud-bound");
    if (clearBtn) clearBtn.classList.add("hidden");
    if (icon) icon.textContent = "♪";
    $("studioFileLabel").textContent = "拖拽 MP3 / FLAC / AAC / M4A 到此处";
    $("studioFileMeta").textContent = "MP3/FLAC 无损直嵌 · AAC/M4A/WAV 自动转码 · 零改动原文件";
    if (upBtn) upBtn.textContent = "无损内嵌并直传网易云盘";
    if (expBtn) expBtn.textContent = "仅导出带内嵌歌词的音频文件";
  }
}

if ($("clearCloudSrcBtn")) {
  $("clearCloudSrcBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    state.studioCloudSource = null;
    $("stReplaceSid").value = "";
    renderStudioSourceUI();
    toast("已解除云盘原音源绑定");
  });
}

async function handleAudioFileSelected(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (!SUPPORTED_AUDIO_EXTS.includes(ext)) {
    toast(`不支持 .${ext} 格式（支持 MP3 / FLAC / AAC / M4A / WAV / OGG / OPUS / WMA）`, true);
    return;
  }
  state.studioFile = file;
  renderStudioSourceUI();
  switchTab("studio");
  $("studioFileLabel").textContent = file.name;
  $("studioFileMeta").textContent = `${(file.size / 1024 / 1024).toFixed(2)} MB · 正在读取原有标签...`;
  try {
    const buf = await file.arrayBuffer();
    const payload = buildFramedBinary({ filename: file.name }, buf);
    const resp = await fetch("/api/studio/inspect", { method: "POST", body: payload });
    const info = await resp.json();
    if (info.error) throw new Error(info.error);
    $("stTitle").value = info.title || "";
    $("stArtist").value = info.artist || "";
    $("stAlbum").value = info.album || "";
    if (info.lyrics) {
      $("stLrcEditor").value = info.lyrics;
      updateLrcStats();
    }
    const modeNote = ["mp3", "flac"].includes(ext)
      ? "无损直嵌"
      : (["wav", "aiff", "aif", "ape"].includes(ext) ? "上传时自动无损转 FLAC 内嵌" : "上传时自动转 320k MP3 内嵌");
    $("studioFileMeta").textContent = `${(file.size / 1024 / 1024).toFixed(2)} MB · ${ext.toUpperCase()} · ${modeNote} · ${info.hasCover ? "自动保留封面" : "无原封面"}`;
    const q = `${info.title || ""} ${info.artist || ""}`.trim();
    if (q) {
      $("stSearchInput").value = q;
      if (q.includes("周杰伦")) $("stArtistMode").checked = true;
    }
    toast(`已载入「${file.name}」`);
  } catch (e) {
    toast("读取标签失败：" + e.message, true);
  }
}

bindDropzone($("dashDropzone"), $("dashFileInput"), handleAudioFileSelected);
bindDropzone($("studioDropzone"), $("studioFileInput"), handleAudioFileSelected);

$("stLrcFileInput").addEventListener("change", async (e) => {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const txt = await f.text();
  state.studioOrigLrc = txt;
  state.studioTransLrc = "";
  $("stLrcEditor").value = txt;
  updateLrcStats();
  toast(`已导入歌词文件：${f.name}`);
  e.target.value = "";
});

// Merge a separate Chinese translation .lrc onto current lyrics
if ($("stTransFileInput")) {
  $("stTransFileInput").addEventListener("change", async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const orig = state.studioOrigLrc || $("stLrcEditor").value;
    if (!orig.trim()) {
      toast("请先填入或导入外语原文歌词，再合并译文", true);
      e.target.value = "";
      return;
    }
    try {
      const trTxt = await f.text();
      const mode = $("stBilingualMode").value;
      const res = await apiPost("/api/lrc/merge", { lyric: orig, tlyric: trTxt, mode });
      state.studioOrigLrc = orig;
      state.studioTransLrc = trTxt;
      $("stLrcEditor").value = res.lyric;
      updateLrcStats();
      toast(`已将译文「${f.name}」按时间轴合并到当前歌词`);
    } catch (err) {
      toast("合并译文失败：" + err.message, true);
    }
    e.target.value = "";
  });
}

// Switch bilingual display mode (interleave <-> inline) live when translation exists
if ($("stBilingualMode")) {
  $("stBilingualMode").addEventListener("change", async () => {
    if (!state.studioOrigLrc || !state.studioTransLrc) return;
    try {
      const mode = $("stBilingualMode").value;
      const res = await apiPost("/api/lrc/merge", {
        lyric: state.studioOrigLrc,
        tlyric: state.studioTransLrc,
        mode,
      });
      $("stLrcEditor").value = res.lyric;
      updateLrcStats();
      const modeTips = {
        inline: "已切换为单行同亮「原文 / 译文」（网易云双语同时高亮）",
        space: "已切换为单行同亮「空格留白」（无斜杠符号）",
        interleave: "已切换为「双行同轴」格式（注：网易云私有歌词仅高亮第二行）",
      };
      toast(modeTips[mode] || "已切换双语格式");
    } catch (e) {
      toast("切换双语格式失败：" + e.message, true);
    }
  });
}

// Auto-translate foreign lyrics into Chinese and align by timestamp
if ($("stAutoTransBtn")) {
  $("stAutoTransBtn").addEventListener("click", async () => {
    const cur = $("stLrcEditor").value;
    if (!cur.trim()) {
      toast("请先搜索填入或粘贴外语歌词", true);
      return;
    }
    const btn = $("stAutoTransBtn");
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "翻译中...";
    try {
      const mode = $("stBilingualMode").value;
      const res = await apiPost("/api/lrc/translate", { lyric: cur, mode });
      const stripped = await apiPost("/api/lrc/strip", { lyric: cur });
      state.studioOrigLrc = stripped.lyric || cur;
      state.studioTransLrc = res.tlyric || "";
      $("stLrcEditor").value = res.lyric;
      updateLrcStats();
      toast(`已通过 ${res.engine} 自动生成 ${res.translatedLines} 句中文译文（可在下方直接微调润色）`);
    } catch (e) {
      toast("自动翻译失败：" + e.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  });
}

// Strip Chinese translation back to pure original lyrics
if ($("stStripTransBtn")) {
  $("stStripTransBtn").addEventListener("click", async () => {
    const cur = $("stLrcEditor").value;
    if (!cur.trim()) return;
    try {
      const res = await apiPost("/api/lrc/strip", { lyric: cur });
      state.studioOrigLrc = res.lyric;
      state.studioTransLrc = "";
      $("stLrcEditor").value = res.lyric;
      updateLrcStats();
      toast("已清除中文译文，恢复纯原文歌词");
    } catch (e) {
      toast(e.message, true);
    }
  });
}

// Also allow dropping .lrc straight onto textarea
$("stLrcEditor").addEventListener("dragover", (e) => e.preventDefault());
$("stLrcEditor").addEventListener("drop", async (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) {
    const txt = await f.text();
    state.studioOrigLrc = txt;
    state.studioTransLrc = "";
    $("stLrcEditor").value = txt;
    updateLrcStats();
    toast(`已导入歌词：${f.name}`);
  }
});

function updateLrcStats() {
  const txt = $("stLrcEditor").value || "";
  const ts = (txt.match(/\[\d{2}:\d{2}/g) || []).length;
  $("stLrcStats").textContent = ts > 0 ? `已检测到 ${ts} 行时间轴滚动歌词（共 ${txt.length} 字）` : `当前共 ${txt.length} 字 · 建议带 [00:00.00] 时间轴`;
}
$("stLrcEditor").addEventListener("input", () => {
  state.studioOrigLrc = "";
  state.studioTransLrc = "";
  updateLrcStats();
});

document.querySelectorAll(".shift-btn[data-shift]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const txt = $("stLrcEditor").value;
    if (!txt.trim()) return;
    const delta = parseFloat(btn.dataset.shift);
    try {
      const res = await apiPost("/api/lrc/shift", { lyric: txt, delta });
      $("stLrcEditor").value = res.lyric;
      if (state.studioOrigLrc) {
        state.studioOrigLrc = (await apiPost("/api/lrc/shift", { lyric: state.studioOrigLrc, delta })).lyric;
      }
      if (state.studioTransLrc) {
        state.studioTransLrc = (await apiPost("/api/lrc/shift", { lyric: state.studioTransLrc, delta })).lyric;
      }
      updateLrcStats();
      toast(`已将全部时间轴平移 ${delta > 0 ? "+" : ""}${delta} 秒`);
    } catch (e) {
      toast(e.message, true);
    }
  });
});

async function runStudioSearch() {
  const q = $("stSearchInput").value.trim();
  if (!q) return;
  const artistMode = $("stArtistMode").checked;
  const box = $("stSearchResults");
  box.innerHTML = `<div class="empty-hint">正在搜索网上歌词...</div>`;
  try {
    const res = await apiGet(`/api/search?q=${encodeURIComponent(q)}&artist_mode=${artistMode ? 1 : 0}&limit=10`);
    const items = res.items || [];
    if (items.length === 0) {
      box.innerHTML = `<div class="empty-hint">未搜到结果，可尝试更换关键词或勾选「歌手全专辑模式」</div>`;
      return;
    }
    box.innerHTML = "";
    items.forEach((it) => {
      const row = document.createElement("div");
      row.className = "search-item";
      const zhTag = it.hasTranslation ? `<span class="mini-tag-zh">含中译</span>` : "";
      row.innerHTML = `
        <div class="mini-row-left">
          <div class="mini-row-title">${escapeHtml(it.name)} <span class="muted">· ${escapeHtml(it.artist)}</span></div>
          <div class="mini-row-sub">${zhTag}${escapeHtml(it.album)} · ${it.hasLyrics ? `${it.lyricLines} 行滚动歌词` : "无有效歌词"}</div>
        </div>
        <button class="tbl-btn ${it.hasLyrics ? "emerald" : ""}" ${it.hasLyrics ? "" : "disabled"}>${it.hasLyrics ? (it.hasTranslation ? "填入双语" : "填入歌词") : "无词"}</button>
      `;
      if (it.hasLyrics) {
        row.querySelector("button").addEventListener("click", async () => {
          state.studioOrigLrc = it.lyric || "";
          state.studioTransLrc = it.tlyric || "";
          let finalText = it.lyric || "";
          if (it.hasTranslation && it.tlyric) {
            try {
              const mode = $("stBilingualMode") ? $("stBilingualMode").value : "inline";
              const mr = await apiPost("/api/lrc/merge", { lyric: it.lyric, tlyric: it.tlyric, mode });
              finalText = mr.lyric;
            } catch (_) {}
          }
          $("stLrcEditor").value = finalText;
          if (!$("stTitle").value) $("stTitle").value = it.name;
          if (!$("stArtist").value) $("stArtist").value = it.artist;
          if (!$("stAlbum").value) $("stAlbum").value = it.album;
          updateLrcStats();
          toast(
            it.hasTranslation
              ? `已填入「${it.name}」原文 + 官方中文译文（可直接在右侧微调修改）`
              : `已填入「${it.name}」的 ${it.lyricLines} 行滚动歌词（可点「一键译成中文」补译文）`
          );
        });
      }
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = `<div class="empty-hint">搜索失败：${escapeHtml(e.message)}</div>`;
  }
}
$("stSearchBtn").addEventListener("click", runStudioSearch);
$("stSearchInput").addEventListener("keydown", (e) => { if (e.key === "Enter") runStudioSearch(); });

function getEffectiveCloudSourceId() {
  if (state.studioCloudSource && state.studioCloudSource.songId) {
    return parseInt(state.studioCloudSource.songId, 10);
  }
  const rv = $("stReplaceSid").value.trim();
  return rv && /^\d+$/.test(rv) ? parseInt(rv, 10) : null;
}

$("stExportLocalBtn").addEventListener("click", async () => {
  const cloudSid = getEffectiveCloudSourceId();
  if (!state.studioFile && !cloudSid) {
    toast("请先拖入本地音频文件，或在「云盘体检」点某首歌的「内嵌替换」自动直连云盘音源", true);
    return;
  }
  try {
    if (!state.studioFile) {
      if (!state.user.logged_in) { openQrModal(); toast("请先扫码登录网易云音乐"); return; }
      toast("正在从你的网易云盘拉取原音源并内嵌歌词，请稍候...");
    }
    const buf = state.studioFile ? await state.studioFile.arrayBuffer() : new ArrayBuffer(0);
    const fname = state.studioFile
      ? state.studioFile.name
      : ((state.studioCloudSource && state.studioCloudSource.fileName) || `${$("stTitle").value.trim() || "audio"}.mp3`);
    const meta = {
      filename: fname,
      cloudSongId: state.studioFile ? null : cloudSid,
      title: $("stTitle").value.trim(),
      artist: $("stArtist").value.trim(),
      album: $("stAlbum").value.trim(),
      lyrics: $("stLrcEditor").value,
    };
    const resp = await fetch("/api/studio/export", { method: "POST", body: buildFramedBinary(meta, buf) });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${resp.status}`);
    }
    const outExt = resp.headers.get("X-Output-Ext") || fname.split(".").pop().toLowerCase();
    const converted = resp.headers.get("X-Converted") === "1";
    const blob = await resp.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${meta.title || fname.replace(/\.[^.]+$/, "")}.${outExt}`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(converted ? `已自动转为 ${outExt.toUpperCase()} 并导出内嵌歌词文件` : "已导出带无损内嵌歌词的音频文件");
  } catch (e) {
    toast("导出失败：" + e.message, true);
  }
});

$("stUploadCloudBtn").addEventListener("click", async () => {
  const cloudSid = getEffectiveCloudSourceId();
  if (!state.studioFile && !cloudSid) {
    toast("请先拖入本地音频文件，或在「云盘体检」点某首歌的「内嵌替换」自动直连云盘音源", true);
    return;
  }
  if (!state.user.logged_in) { openQrModal(); toast("请先扫码登录网易云音乐"); return; }
  try {
    toast(state.studioFile ? "正在提交至后台分片直传引擎..." : "已提交！后台将自动从云盘拉取原音源、内嵌歌词并替换旧副本");
    const buf = state.studioFile ? await state.studioFile.arrayBuffer() : new ArrayBuffer(0);
    const replaceVal = $("stReplaceSid").value.trim();
    const fname = state.studioFile
      ? state.studioFile.name
      : ((state.studioCloudSource && state.studioCloudSource.fileName) || `${$("stTitle").value.trim() || "audio"}.mp3`);
    const meta = {
      filename: fname,
      cloudSongId: state.studioFile ? null : cloudSid,
      title: $("stTitle").value.trim(),
      artist: $("stArtist").value.trim(),
      album: $("stAlbum").value.trim(),
      lyrics: $("stLrcEditor").value,
      replaceOldSid: replaceVal ? parseInt(replaceVal, 10) : null,
      syncPlaylists: $("stSyncPl").checked,
      deleteOld: $("stDelOld").checked,
    };
    const resp = await fetch("/api/studio/upload", { method: "POST", body: buildFramedBinary(meta, buf) });
    const data = await resp.json();
    if (!resp.ok || data.error) throw new Error(data.error || `HTTP ${resp.status}`);
    toast(state.studioFile ? "已开始内嵌并直传云盘，请在任务面板查看实时进度" : "已开始云盘拉取 → 内嵌歌词 → 自动替换，请在任务面板查看进度");
    switchTab("tasks");
    pollTasksNow();
  } catch (e) {
    toast("提交失败：" + e.message, true);
  }
});

// ==================== Tasks & Backups Polling ====================
async function refreshTasks() {
  try {
    const res = await apiGet("/api/tasks");
    state.tasks = res.tasks || [];
    renderTasksUI();
  } catch (e) {
    console.warn(e);
  }
}

function renderTasksUI() {
  const running = state.tasks.filter((t) => t.status === "running");
  $("taskPulse").classList.toggle("hidden", running.length === 0);
  if (running.length > 0) {
    const t = running[0];
    const pct = t.total > 0 ? Math.min(100, Math.round((t.done * 100) / t.total)) : 18;
    $("liveTaskLabel").textContent = `${t.title} · ${pct}%`;
    $("dashTaskMsg").textContent = `${t.title}：${t.message}`;
    setHealthDeckWorking({ title: t.title, message: t.message, done: t.done, total: t.total, pct });
  } else {
    $("scanIcon").classList.remove("spinning");
    setHealthDeckWorking(null);
    const lastStatusLabel = state.tasks.length > 0
      ? ({ done: "已完成", partial: "部分完成", error: "失败" }[state.tasks[0].status] || "异常")
      : "";
    $("liveTaskLabel").textContent = state.tasks.length > 0 ? `最近：${lastStatusLabel}` : "无进行中任务";
    if (state.tasks.length > 0) {
      $("dashTaskMsg").textContent = `${state.tasks[0].title} — ${state.tasks[0].message}`;
    }
  }

  // Detect newly finished scan/upload tasks and auto-refresh cached dashboard!
  const currentRunning = new Set(running.map((t) => t.id));
  for (const prevId of state.wasRunningTaskIds) {
    if (!currentRunning.has(prevId)) {
      const fin = state.tasks.find((t) => t.id === prevId);
      if (fin) {
        toast(fin.message, fin.status === "error");
        if (["scan", "studio_upload", "batch_embed"].includes(fin.kind) && ["done", "partial"].includes(fin.status)) {
          loadCachedScan();
        }
        refreshBackups();
      }
    }
  }
  state.wasRunningTaskIds = currentRunning;

  const box = $("tasksContainer");
  if (state.tasks.length === 0) {
    box.innerHTML = `<div class="empty-hint">暂无任务记录</div>`;
    return;
  }
  box.innerHTML = "";
  state.tasks.forEach((t) => {
    const pct = t.total > 0 ? Math.min(100, Math.round((t.done * 100) / t.total)) : (t.status === "done" ? 100 : 15);
    const badgeClass = { done: "official", partial: "partial", error: "missing" }[t.status] || "cloud_private";
    const statusText = { done: "已完成", partial: "部分完成", error: "失败" }[t.status] || `进行中 ${pct}%`;
    const fillClass = t.status === "error" ? "error" : (t.status === "partial" ? "partial" : "");
    const card = document.createElement("div");
    card.className = "task-card";
    card.innerHTML = `
      <div class="task-card-top">
        <div class="task-card-title">${escapeHtml(t.title)}</div>
        <span class="badge ${badgeClass}">${statusText}</span>
      </div>
      <div class="muted" style="margin-bottom:8px;">${escapeHtml(t.message)}</div>
      <div class="progress-rail" style="margin-bottom:0;"><div class="progress-fill ${fillClass}" style="width:${pct}%"></div></div>
      ${t.logs && t.logs.length ? `<div class="task-log-box">${escapeHtml(t.logs.slice(-20).join("\n"))}</div>` : ""}
    `;
    box.appendChild(card);
  });
}

async function refreshBackups() {
  try {
    const res = await apiGet("/api/backups");
    const list = res.backups || [];
    $("backupCountChip").textContent = `${list.length} 份备份`;
    const box = $("backupsContainer");
    if (list.length === 0) {
      box.innerHTML = `<div class="empty-hint">执行替换云盘歌曲与歌单迁移时，会自动在这里保留原始歌单备份</div>`;
      return;
    }
    box.innerHTML = "";
    list.forEach((b) => {
      const dt = new Date(b.mtime * 1000).toLocaleString("zh-CN", { hour12: false });
      const row = document.createElement("div");
      row.className = "mini-row";
      row.innerHTML = `
        <div class="mini-row-left">
          <div class="mini-row-title">${escapeHtml(b.name)}</div>
          <div class="mini-row-sub">${(b.size / 1024).toFixed(1)} KB · ${dt}</div>
        </div>
        <a class="tbl-btn emerald" href="/api/backups/download/${encodeURIComponent(b.name)}" download>下载</a>
      `;
      box.appendChild(row);
    });
  } catch (e) {
    console.warn(e);
  }
}

$("liveTaskPill").addEventListener("click", () => switchTab("tasks"));
$("refreshTasksBtn").addEventListener("click", refreshTasks);
$("refreshBackupsBtn").addEventListener("click", refreshBackups);

function pollTasksNow() {
  refreshTasks();
  if (!state.taskPollTimer) {
    state.taskPollTimer = setInterval(refreshTasks, 2000);
  }
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

// ==================== Bootstrap ====================
(async function init() {
  renderCarousel();
  renderHealthGlassDeck();
  try {
    const h = await apiGet("/api/health");
    if (h.version && $("versionChip")) {
      $("versionChip").textContent = `LyricOS v${h.version}`;
    }
  } catch (e) {}
  await loadSession();
  await loadCachedScan();
  await refreshBackups();
  pollTasksNow();
})();
