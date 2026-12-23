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
  customCover: null, // { dataUrl, mime, name, sizeKb, width, height }
  customCoverEnabled: false,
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
  const prevTab = state.activeTab;
  state.activeTab = tab;
  document.querySelectorAll(".nav-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${tab}`);
  });
  if (prevTab === "timer" && tab !== "timer") {
    pauseTimerAudio();
  }
  if (tab === "library") renderLibrary();
  if (tab === "timer") {
    renderTimerCloudList();
    if (timerState.lines.length === 0 && $("stLrcEditor").value.trim()) {
      syncStudioToTimer(true);
    } else if (timerState.sourceType === "none" && (state.studioFile || getEffectiveCloudSourceId())) {
      syncStudioToTimer(true);
    }
    requestAnimationFrame(() => drawTimerWaveform());
  }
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
      renderTimerCloudList();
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
          <button class="tbl-btn" data-act="timer" title="载入此曲云盘音频与歌词，手动按键打轴">打轴</button>
        </div>
      </td>
    `;
    tr.querySelector('[data-act="preview"]').addEventListener("click", () => openLyricModal(song.songId, song.songName, song.artist));
    tr.querySelector('[data-act="match"]').addEventListener("click", () => openMatchModal(song));
    tr.querySelector('[data-act="timer"]').addEventListener("click", () => {
      switchTab("timer");
      loadTimerCloudSong({
        songId: song.songId,
        songName: song.songName,
        fileName: song.fileName || `${song.songName}.mp3`,
        artist: song.artist === "未知歌手" ? "" : song.artist,
        album: song.album === "未知专辑" ? "" : song.album,
      }, true);
    });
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
      setStudioMode("single");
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
function bindDropzone(zoneEl, inputEl, onFile, onMultiFiles = null) {
  zoneEl.addEventListener("click", () => inputEl.click());
  inputEl.addEventListener("change", () => {
    const files = inputEl.files ? Array.from(inputEl.files) : [];
    if (files.length > 1 && onMultiFiles) onMultiFiles(files);
    else if (files.length === 1) onFile(files[0]);
    inputEl.value = "";
  });
  ["dragenter", "dragover"].forEach((ev) => {
    zoneEl.addEventListener(ev, (e) => { e.preventDefault(); zoneEl.classList.add("drag-over"); });
  });
  ["dragleave", "drop"].forEach((ev) => {
    zoneEl.addEventListener(ev, (e) => { e.preventDefault(); zoneEl.classList.remove("drag-over"); });
  });
  zoneEl.addEventListener("drop", async (e) => {
    const dt = e.dataTransfer;
    if (!dt) return;
    if (onMultiFiles) {
      const files = await extractDroppedFiles(dt);
      if (files.length > 1 || (files.length === 1 && files[0]._fromDir)) {
        onMultiFiles(files);
        return;
      }
      if (files.length === 1) onFile(files[0]);
    } else {
      const f = dt.files && dt.files[0];
      if (f) onFile(f);
    }
  });
}

async function extractDroppedFiles(dataTransfer) {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = items
    .map((it) => (typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (entries.length === 0) {
    return dataTransfer.files ? Array.from(dataTransfer.files) : [];
  }
  const out = [];
  async function walk(entry, fromDir = false) {
    if (entry.isFile) {
      await new Promise((resolve) => {
        entry.file((f) => {
          if (fromDir) f._fromDir = true;
          out.push(f);
          resolve();
        }, () => resolve());
      });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      await new Promise((resolve) => {
        const readBatch = () => {
          reader.readEntries(async (batch) => {
            if (!batch || batch.length === 0) { resolve(); return; }
            for (const child of batch) await walk(child, true);
            readBatch();
          }, () => resolve());
        };
        readBatch();
      });
    }
  }
  for (const en of entries) await walk(en, en.isDirectory);
  return out;
}

const SUPPORTED_AUDIO_EXTS = ["mp3", "flac", "aac", "m4a", "mp4", "wav", "ogg", "oga", "opus", "wma", "aiff", "aif", "ape"];

function renderStudioSourceUI() {
  const dz = $("studioDropzone");
  const clearBtn = $("clearCloudSrcBtn");
  const icon = $("studioDropIcon");
  const upBtn = $("stUploadCloudBtn");
  const expBtn = $("stExportLocalBtn");

  const hasCov = Boolean(state.customCoverEnabled && state.customCover);
  if (state.studioFile) {
    dz.classList.remove("cloud-bound");
    if (clearBtn) clearBtn.classList.add("hidden");
    if (icon) icon.textContent = "♪";
    if (upBtn) upBtn.textContent = "无损内嵌并直传网易云盘";
    if (expBtn) expBtn.textContent = hasCov ? "仅导出带歌词与封面的音频文件" : "仅导出带内嵌歌词的音频文件";
  } else if (state.studioCloudSource) {
    const src = state.studioCloudSource;
    dz.classList.add("cloud-bound");
    if (clearBtn) clearBtn.classList.remove("hidden");
    if (icon) icon.textContent = "☁";
    $("studioFileLabel").textContent = `已直连云盘原音源：${src.fileName}`;
    $("studioFileMeta").textContent = `无需再上传本地音频 · 直传时自动从你的云盘拉取原音、内嵌歌词并替换旧副本（也可拖入本地高音质文件覆盖）`;
    if (upBtn) upBtn.textContent = "自动拉取云盘音源 · 内嵌并替换旧副本";
    if (expBtn) expBtn.textContent = hasCov ? "拉取云盘音源并导出（含歌词+封面）" : "拉取云盘音源并导出内嵌文件";
  } else {
    dz.classList.remove("cloud-bound");
    if (clearBtn) clearBtn.classList.add("hidden");
    if (icon) icon.textContent = "♪";
    $("studioFileLabel").textContent = "拖拽 MP3 / FLAC / AAC / M4A 到此处";
    $("studioFileMeta").textContent = "MP3/FLAC 无损直嵌 · AAC/M4A/WAV 自动转码 · 零改动原文件";
    if (upBtn) upBtn.textContent = "无损内嵌并直传网易云盘";
    if (expBtn) expBtn.textContent = hasCov ? "仅导出带歌词与封面的音频文件" : "仅导出带内嵌歌词的音频文件";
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

bindDropzone($("dashDropzone"), $("dashFileInput"), handleAudioFileSelected, (files) => {
  switchTab("studio");
  setStudioMode("batch");
  enqueueLocalBatchFiles(files);
});
bindDropzone($("studioDropzone"), $("studioFileInput"), handleAudioFileSelected, (files) => {
  setStudioMode("batch");
  enqueueLocalBatchFiles(files);
});

// ==================== Studio Local Bulk Auto-Match & Direct Upload ====================
const batchLocalState = {
  mode: "single", // "single" | "batch"
  items: [],      // [{ uid, file, filename, ext, sizeMb, title, artist, album, hasCover, lyrics, lyricSource, lyricLines, matchInfo, status, checked }]
  nextId: 1,
  editingUid: null,
  uploading: false,
};

function setStudioMode(mode) {
  batchLocalState.mode = mode === "batch" ? "batch" : "single";
  document.querySelectorAll("#studioModeTabs .filter-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.smode === batchLocalState.mode);
  });
  if ($("studioSinglePanel")) $("studioSinglePanel").classList.toggle("hidden", batchLocalState.mode !== "single");
  if ($("studioBatchPanel")) $("studioBatchPanel").classList.toggle("hidden", batchLocalState.mode !== "batch");
}

document.querySelectorAll("#studioModeTabs .filter-pill").forEach((btn) => {
  btn.addEventListener("click", () => setStudioMode(btn.dataset.smode));
});

function normStemKey(name) {
  return String(name || "")
    .replace(/\.[^.]+$/, "")
    .toLowerCase()
    .replace(/[\s\-_.,()（）\[\]【】'"`]+/g, "");
}

function countLrcLines(lrcText) {
  return (String(lrcText || "").match(/\[\d{1,2}:\d{2}/g) || []).length;
}

async function readTextFileSmart(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (_) {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch (__) {
      return new TextDecoder("utf-8").decode(buf);
    }
  }
}

function updateBatchLocalSummary() {
  const items = batchLocalState.items;
  if ($("stBatchCountChip")) $("stBatchCountChip").textContent = String(items.length);
  const selAll = $("batchSelectAllChk");
  if (selAll) {
    selAll.checked = items.length > 0 && items.every((x) => x.checked);
    selAll.indeterminate = items.some((x) => x.checked) && !items.every((x) => x.checked);
  }
  const summaryEl = $("batchSummaryText");
  const upBtn = $("batchStartUploadBtn");
  if (!summaryEl || !upBtn) return;

  if (items.length === 0) {
    summaryEl.textContent = "尚未导入本地音频 · 选择文件或拖入文件夹后会自动识别标签并匹配滚动歌词";
    upBtn.disabled = true;
    upBtn.textContent = "开始批量内嵌并直传网易云盘";
    return;
  }
  const checked = items.filter((x) => x.checked);
  const withLrc = checked.filter((x) => x.lyrics && x.lyrics.trim().length >= 15);
  const busy = items.filter((x) => x.status === "inspecting" || x.status === "matching").length;
  const skipNoLrc = $("batchSkipNoLyric") && $("batchSkipNoLyric").checked;
  const effectiveN = skipNoLrc ? withLrc.length : checked.length;

  summaryEl.textContent = busy > 0
    ? `共 ${items.length} 首（正在自动识别与配词中，剩余 ${busy} 首）· 已配到滚动歌词 ${withLrc.length} 首`
    : `已勾选 ${checked.length} / ${items.length} 首 · 已配滚动歌词 ${withLrc.length} 首 · 无词 ${checked.length - withLrc.length} 首`;
  if (!batchLocalState.uploading) {
    upBtn.disabled = effectiveN === 0 || busy > 0;
    upBtn.textContent = effectiveN > 0
      ? `开始批量内嵌并直传（${effectiveN} 首）`
      : "开始批量内嵌并直传网易云盘";
  }
}

function renderBatchLocalTable() {
  updateBatchLocalSummary();
  const tbody = $("batchLocalTbody");
  if (!tbody) return;
  const items = batchLocalState.items;
  if (items.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">拖入多首本地歌曲或点击上方「选择整个文件夹」即可开始批量自动配词与上传</td></tr>`;
    return;
  }

  tbody.innerHTML = "";
  const frag = document.createDocumentFragment();
  items.forEach((it) => {
    const tr = document.createElement("tr");
    const fmtTag = ["mp3", "flac"].includes(it.ext)
      ? `${it.ext.toUpperCase()} 无损`
      : (["wav", "aiff", "aif", "ape"].includes(it.ext) ? `${it.ext.toUpperCase()}→FLAC` : `${it.ext.toUpperCase()}→MP3`);
    const covTag = it.hasCover ? " · 保留原封面" : "";

    let badgeCls = "instrumental";
    let badgeTxt = "等待中";
    if (it.status === "inspecting") { badgeCls = "cloud_private"; badgeTxt = "读取标签中..."; }
    else if (it.status === "matching") { badgeCls = "cloud_private"; badgeTxt = "自动搜词中..."; }
    else if (it.status === "local_lrc") { badgeCls = "official"; badgeTxt = `本地 .lrc · ${it.lyricLines}行`; }
    else if (it.status === "embedded_lrc") { badgeCls = "official"; badgeTxt = `原文件内置 · ${it.lyricLines}行`; }
    else if (it.status === "matched") {
      badgeCls = "official";
      badgeTxt = `${it.lyricSource === "online_bilingual" ? "双语匹配" : "自动匹配"} · ${it.lyricLines}行`;
    } else if (it.status === "manual") {
      badgeCls = "official";
      badgeTxt = `手动编辑 · ${it.lyricLines}行`;
    } else if (it.status === "unmatched") {
      badgeCls = "partial";
      badgeTxt = "未找到歌词";
    } else if (it.status === "error") {
      badgeCls = "missing";
      badgeTxt = "解析失败";
    }

    tr.innerHTML = `
      <td><input type="checkbox" class="bl-chk" ${it.checked ? "checked" : ""} /></td>
      <td>
        <input type="text" class="batch-inline-input bl-title" value="${escapeHtml(it.title)}" placeholder="歌曲标题" />
        <div class="file-sub">${escapeHtml(it.filename)} · ${it.sizeMb} MB · ${fmtTag}${covTag}</div>
      </td>
      <td>
        <input type="text" class="batch-inline-input sm bl-artist" value="${escapeHtml(it.artist)}" placeholder="歌手 (Artist)" />
        <div class="file-sub">${escapeHtml(it.album || "自动继承/留空")}</div>
      </td>
      <td>
        <span class="badge ${badgeCls}">${escapeHtml(badgeTxt)}</span>
        <div class="batch-match-sub" title="${escapeHtml(it.matchInfo || "")}">${escapeHtml(it.matchInfo || "")}</div>
      </td>
      <td>
        <div class="row-actions">
          <button class="tbl-btn" data-ba="edit" type="button">看/改词</button>
          <button class="tbl-btn emerald" data-ba="rematch" type="button" ${it.status === "matching" || it.status === "inspecting" ? "disabled" : ""}>重搜</button>
          <button class="tbl-btn" data-ba="single" type="button" title="带入单曲精修（可裁封面或手动打轴）">精修</button>
          <button class="tbl-btn" data-ba="del" type="button" title="移除">×</button>
        </div>
      </td>
    `;

    tr.querySelector(".bl-chk").addEventListener("change", (e) => {
      it.checked = e.target.checked;
      updateBatchLocalSummary();
    });
    tr.querySelector(".bl-title").addEventListener("input", (e) => { it.title = e.target.value; });
    tr.querySelector(".bl-artist").addEventListener("input", (e) => { it.artist = e.target.value; });
    tr.querySelector('[data-ba="edit"]').addEventListener("click", () => openBatchLyricModal(it.uid));
    tr.querySelector('[data-ba="rematch"]').addEventListener("click", () => autoMatchSingleBatchItem(it, false));
    tr.querySelector('[data-ba="single"]').addEventListener("click", () => {
      setStudioMode("single");
      handleAudioFileSelected(it.file).then(() => {
        if (it.title) $("stTitle").value = it.title;
        if (it.artist) $("stArtist").value = it.artist;
        if (it.album) $("stAlbum").value = it.album;
        if (it.lyrics) {
          $("stLrcEditor").value = it.lyrics;
          updateLrcStats();
        }
      });
    });
    tr.querySelector('[data-ba="del"]').addEventListener("click", () => {
      batchLocalState.items = batchLocalState.items.filter((x) => x.uid !== it.uid);
      renderBatchLocalTable();
    });

    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

async function autoMatchSingleBatchItem(it, forceArtistMode = false) {
  it.status = "matching";
  it.matchInfo = "正在检索网易云滚动歌词...";
  renderBatchLocalTable();
  try {
    const preferBi = $("batchPreferBilingual") ? $("batchPreferBilingual").checked : true;
    const res = await apiPost("/api/batch/match_lyric", {
      title: it.title,
      artist: it.artist,
      album: it.album,
      filename: it.filename,
      preferBilingual: preferBi,
      bilingualMode: "inline",
      forceArtistMode,
    });
    if (res.matched && res.lyric) {
      it.lyrics = res.lyric;
      it.lyricSource = res.source;
      it.lyricLines = res.lyricLines || countLrcLines(res.lyric);
      it.status = "matched";
      if (!it.artist && res.matchArtist) it.artist = res.matchArtist;
      if (!it.album && res.matchAlbum) it.album = res.matchAlbum;
      const modeTag = res.usedArtistMode ? " · 全专辑模式" : "";
      it.matchInfo = `${res.matchTitle} - ${res.matchArtist}${modeTag}`;
    } else {
      it.status = "unmatched";
      it.matchInfo = "未命中滚动歌词，可改歌名点「重搜」或「看/改词」";
    }
  } catch (e) {
    it.status = "unmatched";
    it.matchInfo = "配词请求失败：" + e.message;
  }
  renderBatchLocalTable();
}

async function inspectAndMatchBatchItem(it, siblingLrcText) {
  try {
    const buf = await it.file.arrayBuffer();
    const resp = await fetch("/api/studio/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: buildFramedBinary({ filename: it.filename }, buf),
    });
    const info = await resp.json();
    if (!resp.ok || info.error) throw new Error(info.error || `HTTP ${resp.status}`);
    if (info.title) it.title = info.title;
    if (info.artist) it.artist = info.artist;
    if (info.album) it.album = info.album;
    it.hasCover = Boolean(info.hasCover);

    if (siblingLrcText && siblingLrcText.trim().length >= 15) {
      it.lyrics = siblingLrcText.trim() + "\n";
      it.lyricSource = "local_lrc";
      it.lyricLines = countLrcLines(it.lyrics) || it.lyrics.split("\n").length;
      it.status = "local_lrc";
      it.matchInfo = "已自动配对同目录同名 .lrc 文件";
      renderBatchLocalTable();
      return;
    }

    if (info.lyrics && countLrcLines(info.lyrics) >= 3) {
      it.lyrics = info.lyrics;
      it.lyricSource = "embedded_lrc";
      it.lyricLines = countLrcLines(info.lyrics);
      it.status = "embedded_lrc";
      it.matchInfo = "原音频文件已内置滚动歌词";
      renderBatchLocalTable();
      return;
    }

    await autoMatchSingleBatchItem(it, false);
  } catch (e) {
    it.status = "error";
    it.matchInfo = "标签解析失败：" + e.message;
    renderBatchLocalTable();
  }
}

async function enqueueLocalBatchFiles(rawFiles) {
  const all = Array.from(rawFiles || []);
  const lrcFiles = [];
  const audioFiles = [];
  for (const f of all) {
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    if (ext === "lrc") lrcFiles.push(f);
    else if (SUPPORTED_AUDIO_EXTS.includes(ext)) audioFiles.push(f);
  }
  if (audioFiles.length === 0) {
    toast("未在所选内容中找到支持的音频文件（MP3 / FLAC / AAC / M4A / WAV / OGG / OPUS / WMA）", true);
    return;
  }

  // Pair sibling .lrc files by normalized filename stem
  const lrcMap = new Map();
  for (const lf of lrcFiles) {
    try {
      const txt = await readTextFileSmart(lf);
      lrcMap.set(normStemKey(lf.name), txt);
    } catch (_) {}
  }

  const newlyAdded = [];
  const existingKeys = new Set(batchLocalState.items.map((x) => `${x.filename}:${x.file.size}`));
  for (const f of audioFiles) {
    const key = `${f.name}:${f.size}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const ext = (f.name.split(".").pop() || "").toLowerCase();
    const stem = f.name.replace(/\.[^.]+$/, "");
    const item = {
      uid: batchLocalState.nextId++,
      file: f,
      filename: f.name,
      ext,
      sizeMb: (f.size / 1024 / 1024).toFixed(1),
      title: stem,
      artist: "",
      album: "",
      hasCover: false,
      lyrics: "",
      lyricSource: "none",
      lyricLines: 0,
      matchInfo: "排队读取标签...",
      status: "inspecting",
      checked: true,
    };
    batchLocalState.items.push(item);
    newlyAdded.push(item);
  }

  if (newlyAdded.length === 0) {
    toast("所选音频已在批量列表中");
    return;
  }

  renderBatchLocalTable();
  toast(`已添加 ${newlyAdded.length} 首本地音频${lrcMap.size ? `（含 ${lrcMap.size} 份本地 .lrc）` : ""}，正在自动识别标签并匹配滚动歌词...`);

  // Run 3-way concurrent inspect + auto-match pool
  let cursor = 0;
  async function worker() {
    while (cursor < newlyAdded.length) {
      const it = newlyAdded[cursor++];
      const sibLrc = lrcMap.get(normStemKey(it.filename)) || "";
      await inspectAndMatchBatchItem(it, sibLrc);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
}

// Bind Batch Dropzone & Toolbar
if ($("batchLocalDropzone")) {
  const bdz = $("batchLocalDropzone");
  bdz.addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    $("batchFilesInput").click();
  });
  ["dragenter", "dragover"].forEach((ev) => bdz.addEventListener(ev, (e) => { e.preventDefault(); bdz.classList.add("drag-over"); }));
  ["dragleave", "drop"].forEach((ev) => bdz.addEventListener(ev, (e) => { e.preventDefault(); bdz.classList.remove("drag-over"); }));
  bdz.addEventListener("drop", async (e) => {
    const files = await extractDroppedFiles(e.dataTransfer);
    if (files.length) enqueueLocalBatchFiles(files);
  });
}
if ($("batchPickFilesBtn")) {
  $("batchPickFilesBtn").addEventListener("click", (e) => { e.stopPropagation(); $("batchFilesInput").click(); });
}
if ($("batchPickFolderBtn")) {
  $("batchPickFolderBtn").addEventListener("click", (e) => { e.stopPropagation(); $("batchFolderInput").click(); });
}
if ($("batchFilesInput")) {
  $("batchFilesInput").addEventListener("change", (e) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length) enqueueLocalBatchFiles(files);
    e.target.value = "";
  });
}
if ($("batchFolderInput")) {
  $("batchFolderInput").addEventListener("change", (e) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length) enqueueLocalBatchFiles(files);
    e.target.value = "";
  });
}
if ($("batchSelectAllChk")) {
  $("batchSelectAllChk").addEventListener("change", (e) => {
    const val = e.target.checked;
    batchLocalState.items.forEach((x) => { x.checked = val; });
    renderBatchLocalTable();
  });
}
if ($("batchSkipNoLyric")) {
  $("batchSkipNoLyric").addEventListener("change", () => updateBatchLocalSummary());
}
if ($("batchAutoMatchAllBtn")) {
  $("batchAutoMatchAllBtn").addEventListener("click", async () => {
    const targets = batchLocalState.items.filter((x) => x.status === "unmatched" || x.status === "error");
    if (targets.length === 0) {
      toast("全部曲目都已配好歌词啦！");
      return;
    }
    toast(`正在重新自动匹配 ${targets.length} 首未配词曲目...`);
    let idx = 0;
    async function w() {
      while (idx < targets.length) {
        await autoMatchSingleBatchItem(targets[idx++], false);
      }
    }
    await Promise.all([w(), w()]);
  });
}
if ($("batchClearAllBtn")) {
  $("batchClearAllBtn").addEventListener("click", () => {
    if (batchLocalState.uploading) return;
    batchLocalState.items = [];
    renderBatchLocalTable();
  });
}

// Batch Item Lyric Modal (Edit / Re-search / Import .lrc)
function openBatchLyricModal(uid) {
  const it = batchLocalState.items.find((x) => x.uid === uid);
  if (!it) return;
  batchLocalState.editingUid = uid;
  $("blmTitle").textContent = `歌词校对：${it.title || it.filename}`;
  $("blmMeta").textContent = `${it.filename} · ${it.artist || "未知歌手"} · 当前 ${countLrcLines(it.lyrics)} 行时间轴歌词`;
  $("blmSearchInput").value = `${it.title || ""} ${it.artist || ""}`.trim();
  $("blmArtistMode").checked = `${it.artist} ${it.filename}`.includes("周杰伦");
  $("blmEditor").value = it.lyrics || "";
  $("blmSearchResults").innerHTML = `<div class="empty-hint sm">点击上方「搜歌词」可手动挑选任意版本（支持原版 / Live / 官方中译）</div>`;
  $("batchLyricModal").classList.remove("hidden");
}
function closeBatchLyricModal() {
  if ($("batchLyricModal")) $("batchLyricModal").classList.add("hidden");
  batchLocalState.editingUid = null;
}
async function runBatchModalSearch() {
  const q = $("blmSearchInput").value.trim();
  if (!q) return;
  const artistMode = $("blmArtistMode").checked;
  const box = $("blmSearchResults");
  box.innerHTML = `<div class="empty-hint sm">正在检索网易云词库...</div>`;
  try {
    const res = await apiGet(`/api/search?q=${encodeURIComponent(q)}&artist_mode=${artistMode ? 1 : 0}&limit=8`);
    const items = res.items || [];
    if (items.length === 0) {
      box.innerHTML = `<div class="empty-hint sm">未搜到结果，可尝试更换关键词或勾选「歌手全专辑模式」</div>`;
      return;
    }
    box.innerHTML = "";
    items.forEach((cand) => {
      const row = document.createElement("div");
      row.className = "search-item";
      const zhTag = cand.hasTranslation ? `<span class="mini-tag-zh">含中译</span>` : "";
      row.innerHTML = `
        <div class="mini-row-left">
          <div class="mini-row-title">${escapeHtml(cand.name)} <span class="muted">· ${escapeHtml(cand.artist)}</span></div>
          <div class="mini-row-sub">${zhTag}${escapeHtml(cand.album)} · ${cand.hasLyrics ? `${cand.lyricLines} 行` : "无词"}</div>
        </div>
        <button class="tbl-btn ${cand.hasLyrics ? "emerald" : ""}" type="button" ${cand.hasLyrics ? "" : "disabled"}>${cand.hasLyrics ? "采用" : "无词"}</button>
      `;
      if (cand.hasLyrics) {
        row.querySelector("button").addEventListener("click", async () => {
          let txt = cand.lyric || "";
          const preferBi = $("batchPreferBilingual") ? $("batchPreferBilingual").checked : true;
          if (preferBi && cand.hasTranslation && cand.tlyric) {
            try {
              const mr = await apiPost("/api/lrc/merge", { lyric: cand.lyric, tlyric: cand.tlyric, mode: "inline" });
              txt = mr.lyric;
            } catch (_) {}
          }
          $("blmEditor").value = txt;
          toast(`已载入「${cand.name}」的滚动歌词，点击下方「保存此曲歌词」生效`);
        });
      }
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = `<div class="empty-hint sm">搜索失败：${escapeHtml(e.message)}</div>`;
  }
}
if ($("closeBatchLyricModal")) $("closeBatchLyricModal").addEventListener("click", closeBatchLyricModal);
if ($("blmCancelBtn")) $("blmCancelBtn").addEventListener("click", closeBatchLyricModal);
if ($("blmSearchBtn")) $("blmSearchBtn").addEventListener("click", runBatchModalSearch);
if ($("blmSearchInput")) $("blmSearchInput").addEventListener("keydown", (e) => { if (e.key === "Enter") runBatchModalSearch(); });
if ($("blmLrcFileInput")) {
  $("blmLrcFileInput").addEventListener("change", async (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) {
      $("blmEditor").value = await readTextFileSmart(f);
      toast(`已导入歌词文件：${f.name}`);
    }
    e.target.value = "";
  });
}
if ($("blmSaveBtn")) {
  $("blmSaveBtn").addEventListener("click", () => {
    const it = batchLocalState.items.find((x) => x.uid === batchLocalState.editingUid);
    if (it) {
      const txt = $("blmEditor").value.trim();
      it.lyrics = txt ? txt + "\n" : "";
      it.lyricLines = countLrcLines(it.lyrics) || (txt ? txt.split("\n").length : 0);
      it.status = txt ? "manual" : "unmatched";
      it.matchInfo = txt ? "已手动确认歌词" : "已清空歌词";
      renderBatchLocalTable();
    }
    closeBatchLyricModal();
    toast("已保存该曲目歌词");
  });
}

// Start Bulk Staging & Background 3-Worker Upload
if ($("batchStartUploadBtn")) {
  $("batchStartUploadBtn").addEventListener("click", async () => {
    if (batchLocalState.uploading) return;
    if (!state.user.logged_in) {
      openQrModal();
      toast("请先扫码登录网易云音乐");
      return;
    }
    const skipNoLrc = $("batchSkipNoLyric") && $("batchSkipNoLyric").checked;
    const selected = batchLocalState.items.filter((x) => x.checked && (!skipNoLrc || (x.lyrics && x.lyrics.trim().length >= 15)));
    if (selected.length === 0) {
      toast("没有可上传的曲目（请勾选歌曲或取消「跳过无词曲目」）", true);
      return;
    }

    const btn = $("batchStartUploadBtn");
    batchLocalState.uploading = true;
    btn.disabled = true;
    let batchId = null;
    try {
      btn.textContent = "正在创建批量任务...";
      const cr = await apiPost("/api/batch/local/create", {});
      batchId = cr.batchId;

      for (let i = 0; i < selected.length; i++) {
        const it = selected[i];
        btn.textContent = `正在传送音频 (${i + 1}/${selected.length})...`;
        const buf = await it.file.arrayBuffer();
        const meta = {
          batchId,
          index: i,
          filename: it.filename,
          title: it.title.trim() || it.filename.replace(/\.[^.]+$/, ""),
          artist: it.artist.trim(),
          album: it.album.trim(),
          lyrics: it.lyrics || "",
        };
        const resp = await fetch("/api/batch/local/add_item", {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: buildFramedBinary(meta, buf),
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 401) {
          loadSession();
          openQrModal();
          throw new Error(data.error || "登录状态已失效，请重新扫码登录");
        }
        if (!resp.ok || data.error) throw new Error(data.error || `HTTP ${resp.status}`);
      }

      btn.textContent = "正在启动后台 3 并发直传...";
      await apiPost("/api/batch/local/start", { batchId, skipWithoutLyrics: skipNoLrc });
      batchId = null; // Handed off to background task

      // Remove submitted items from local queue
      const sentUids = new Set(selected.map((x) => x.uid));
      batchLocalState.items = batchLocalState.items.filter((x) => !sentUids.has(x.uid));
      renderBatchLocalTable();
      toast(`已启动 ${selected.length} 首本地新歌批量内嵌直传，请在任务面板查看实时进度！`);
      switchTab("tasks");
      pollTasksNow();
    } catch (e) {
      if (batchId) {
        apiPost("/api/batch/local/cancel", { batchId }).catch(() => {});
      }
      toast("批量提交失败：" + e.message, true);
    } finally {
      batchLocalState.uploading = false;
      updateBatchLocalSummary();
    }
  });
}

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

function getActiveCoverPayload() {
  if (!state.customCoverEnabled || !state.customCover || !state.customCover.dataUrl) {
    return { coverBase64: "", coverMime: "" };
  }
  return {
    coverBase64: state.customCover.dataUrl,
    coverMime: state.customCover.mime || "image/jpeg",
  };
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
    const cov = getActiveCoverPayload();
    const meta = {
      filename: fname,
      cloudSongId: state.studioFile ? null : cloudSid,
      title: $("stTitle").value.trim(),
      artist: $("stArtist").value.trim(),
      album: $("stAlbum").value.trim(),
      lyrics: $("stLrcEditor").value,
      coverBase64: cov.coverBase64,
      coverMime: cov.coverMime,
    };
    const resp = await fetch("/api/studio/export", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: buildFramedBinary(meta, buf),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      if (resp.status === 401) { loadSession(); openQrModal(); }
      throw new Error(err.error || `HTTP ${resp.status}`);
    }
    const outExt = resp.headers.get("X-Output-Ext") || fname.split(".").pop().toLowerCase();
    const converted = resp.headers.get("X-Converted") === "1";
    const hasCov = resp.headers.get("X-Has-Cover") === "1";
    const blob = await resp.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${meta.title || fname.replace(/\.[^.]+$/, "")}.${outExt}`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(
      (converted ? `已自动转为 ${outExt.toUpperCase()} 并导出` : "已导出") +
      (hasCov ? "带无损内嵌歌词与自定义封面的音频文件" : "带无损内嵌歌词的音频文件")
    );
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
    const cov = getActiveCoverPayload();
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
      coverBase64: cov.coverBase64,
      coverMime: cov.coverMime,
    };
    const resp = await fetch("/api/studio/upload", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: buildFramedBinary(meta, buf),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401) {
      loadSession();
      openQrModal();
      throw new Error(data.error || "登录状态已失效，请重新扫码登录网易云音乐");
    }
    if (!resp.ok || data.error) throw new Error(data.error || `HTTP ${resp.status}`);
    toast(state.studioFile ? "已开始内嵌并直传云盘，请在任务面板查看实时进度" : "已开始云盘拉取 → 内嵌歌词 → 自动替换，请在任务面板查看进度");
    switchTab("tasks");
    pollTasksNow();
  } catch (e) {
    toast("提交失败：" + e.message, true);
  }
});

// ==================== Manual Lyric Timing / Tap-to-Sync Studio ====================
const timerState = {
  mode: "tap",            // "tap" | "raw" | "preview"
  lines: [],              // [{ time: number|null, text: string }]
  cursor: 0,              // active line index to tap next
  sourceType: "none",     // "none" | "local" | "cloud"
  localFile: null,
  localObjUrl: null,
  cloudSong: null,        // { songId, songName, artist, album, fileName }
  title: "",
  artist: "",
  album: "",
  seeking: false,
  rafId: null,
  lastActivePreviewIdx: -1,
  lastPlayingRowIdx: -1,
  undoStack: [],
  waveVisible: true,
  waveZoom: false,
  wavePeaks: null,       // Float32Array(960) normalized amplitudes
  waveDuration: 0,
  waveHoverX: null,      // 0..1 normalized hover X on canvas
  waveDragging: false,
  waveDecodeSeq: 0,
  waveDecodedForKey: "",
  waveAbortCtrl: null,
  lyricAbortCtrl: null,
  loadSeq: 0,
};

function fmtLrcTime(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return "";
  const s = Math.max(0, Number(sec));
  const mm = Math.floor(s / 60);
  const ss = Math.floor(s % 60);
  const ms = Math.round((s - mm * 60 - ss) * 1000);
  const carry = ms >= 1000 ? 1 : 0;
  const fms = ms >= 1000 ? ms - 1000 : ms;
  const fss = ss + carry;
  const fmm = mm + (fss >= 60 ? 1 : 0);
  return `${String(fmm).padStart(2, "0")}:${String(fss % 60).padStart(2, "0")}.${String(fms).padStart(3, "0")}`;
}

function fmtShortTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "00:00.0";
  const mm = Math.floor(sec / 60);
  const ss = Math.floor(sec % 60);
  const d = Math.floor((sec - Math.floor(sec)) * 10);
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${d}`;
}

function parseLrcTimeStr(str) {
  const s = String(str || "").trim().replace(/^\[|\]$/g, "");
  const m = s.match(/^(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) return null;
  let val = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  if (m[3]) {
    if (m[3].length === 1) val += parseInt(m[3], 10) / 10;
    else if (m[3].length === 2) val += parseInt(m[3], 10) / 100;
    else val += parseInt(m[3], 10) / 1000;
  }
  return val;
}

function parseTextToTimerLines(rawText, keepTimes = true) {
  const out = [];
  const rawLines = String(rawText || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const tsGlobalRe = /\[(\d{1,2}:\d{2}(?:\.\d{1,3})?)\]/g;
  const metaTagRe = /^\[(?:ti|ar|al|by|offset|re|ve):.*\]$/i;

  for (const raw of rawLines) {
    const ln = raw.trim();
    if (!ln || metaTagRe.test(ln)) continue;
    const matches = [...ln.matchAll(tsGlobalRe)];
    const content = ln.replace(tsGlobalRe, "").trim();
    if (!content) continue;
    if (matches.length > 0 && keepTimes) {
      for (const m of matches) {
        out.push({ time: parseLrcTimeStr(m[1]), text: content });
      }
    } else {
      out.push({ time: null, text: content });
    }
  }
  if (keepTimes && out.some((x) => x.time !== null) && out.every((x) => x.time !== null)) {
    out.sort((a, b) => a.time - b.time);
  }
  return out;
}

function buildTimerLrcText() {
  return timerState.lines
    .filter((x) => x.text.trim() !== "")
    .map((x) => (x.time !== null ? `[${fmtLrcTime(x.time)}]${x.text.trim()}` : x.text.trim()))
    .join("\n") + (timerState.lines.length ? "\n" : "");
}

function updateTimerSourceBadge(extra = "") {
  const dot = $("tmSourceDot");
  const badge = $("tmSourceBadge");
  if (!badge) return;
  if (timerState.sourceType === "local" && timerState.localFile) {
    dot.classList.add("online");
    badge.textContent = `♪ 本地音频：${timerState.localFile.name}${extra ? " · " + extra : ""}`;
  } else if (timerState.sourceType === "cloud" && timerState.cloudSong) {
    dot.classList.add("online");
    const c = timerState.cloudSong;
    badge.textContent = `☁ 云盘音频：${c.songName}${c.artist ? " - " + c.artist : ""}${extra ? " · " + extra : ""}`;
  } else {
    dot.classList.remove("online");
    badge.textContent = "未载入音频 · 可在右侧上传本地音频或直连网易云音乐";
  }
}

function updateTimerProgressHUD() {
  const total = timerState.lines.length;
  const timed = timerState.lines.filter((x) => x.time !== null).length;
  const pct = total > 0 ? Math.round((timed * 100) / total) : 0;
  if ($("tmProgressText")) $("tmProgressText").textContent = `已打轴 ${timed} / ${total} 行`;
  if ($("tmProgressFill")) $("tmProgressFill").style.width = `${pct}%`;
  drawTimerWaveform();
}

function setTimerMode(mode) {
  timerState.mode = mode;
  document.querySelectorAll("#tmModeTabs .filter-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.tmode === mode);
  });
  $("tmTapPanel").classList.toggle("hidden", mode !== "tap");
  $("tmRawPanel").classList.toggle("hidden", mode !== "raw");
  $("tmPreviewPanel").classList.toggle("hidden", mode !== "preview");
  if (mode === "raw") {
    $("tmRawTextarea").value = buildTimerLrcText();
  } else if (mode === "preview") {
    renderTimerPreview();
  } else {
    renderTimerLines();
  }
}

function renderTimerLines(scrollToCursor = false) {
  const box = $("tmLinesList");
  if (!box) return;
  updateTimerProgressHUD();
  if (timerState.lines.length === 0) {
    box.innerHTML = `<div class="empty-hint">暂无歌词行。你可以在右侧选择云盘歌曲载入歌词、点上方「从工坊同步」，或切到「纯文本编辑」粘贴歌词（一句一行）后开始按 Space + Enter 打轴。</div>`;
    return;
  }

  timerState.cursor = Math.max(0, Math.min(timerState.cursor, timerState.lines.length - 1));
  box.innerHTML = "";
  const frag = document.createDocumentFragment();

  timerState.lines.forEach((item, idx) => {
    const row = document.createElement("div");
    const isTimed = item.time !== null;
    row.className = `tm-row${isTimed ? " is-timed" : ""}${idx === timerState.cursor ? " is-cursor" : ""}`;
    row.dataset.idx = String(idx);
    row.innerHTML = `
      <span class="tm-idx">${idx + 1}</span>
      <span class="tm-dot"></span>
      <div class="tm-ts-group">
        <button class="tm-nudge" data-nudge="-0.1" type="button" title="提前 0.1s">−</button>
        <input type="text" class="tm-ts-input" value="${isTimed ? fmtLrcTime(item.time) : "--:--.---"}" aria-label="第 ${idx + 1} 行时间戳" />
        <button class="tm-nudge" data-nudge="0.1" type="button" title="延后 0.1s">+</button>
      </div>
      <input type="text" class="tm-text-input" value="${escapeHtml(item.text)}" placeholder="输入歌词内容..." />
      <div class="tm-row-acts">
        <button class="tm-mini-act" data-act="tap" type="button" title="按当前播放时间打轴此行">⏱</button>
        <button class="tm-mini-act" data-act="play" type="button" title="从此行前 1.5s 试听验收">▶</button>
        <button class="tm-mini-act" data-act="clear" type="button" title="清空此行时间轴">↺</button>
        <button class="tm-mini-act del" data-act="del" type="button" title="删除此行">×</button>
      </div>
    `;

    // Clicking row (outside inputs/buttons) moves active cursor here
    row.addEventListener("click", (e) => {
      if (e.target.closest("button") || e.target.tagName === "INPUT") return;
      timerState.cursor = idx;
      highlightTimerCursorRow(false);
    });

    const tsInput = row.querySelector(".tm-ts-input");
    tsInput.addEventListener("focus", () => {
      timerState.cursor = idx;
      highlightTimerCursorRow(false);
      if (timerState.lines[idx].time === null) tsInput.value = "";
      else tsInput.select();
    });
    tsInput.addEventListener("change", () => {
      const parsed = parseLrcTimeStr(tsInput.value);
      timerState.lines[idx].time = parsed;
      tsInput.value = parsed !== null ? fmtLrcTime(parsed) : "--:--.---";
      row.classList.toggle("is-timed", parsed !== null);
      updateTimerProgressHUD();
    });
    tsInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        tsInput.blur();
      }
    });

    const textInput = row.querySelector(".tm-text-input");
    textInput.addEventListener("focus", () => {
      timerState.cursor = idx;
      highlightTimerCursorRow(false);
    });
    textInput.addEventListener("input", () => {
      timerState.lines[idx].text = textInput.value;
    });
    textInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        textInput.blur();
      } else if (e.key === "Enter") {
        e.preventDefault();
        textInput.blur();
      }
    });

    row.querySelectorAll(".tm-nudge").forEach((nb) => {
      nb.addEventListener("click", (e) => {
        e.stopPropagation();
        nb.blur();
        const delta = parseFloat(nb.dataset.nudge);
        const cur = timerState.lines[idx].time;
        if (cur === null) {
          toast("该行尚未打轴，先按 Enter 或点 ⏱ 打轴", true);
          return;
        }
        const nextVal = Math.max(0, cur + delta);
        timerState.lines[idx].time = nextVal;
        tsInput.value = fmtLrcTime(nextVal);
      });
    });

    row.querySelector('[data-act="tap"]').addEventListener("click", (e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      timerState.cursor = idx;
      tapCurrentTimerLine();
    });

    row.querySelector('[data-act="play"]').addEventListener("click", (e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      const audio = $("tmAudio");
      if (!audio.src) { toast("请先加载本地音频或选择网易云盘歌曲", true); return; }
      const t = timerState.lines[idx].time;
      if (t !== null) {
        audio.currentTime = Math.max(0, t - 1.5);
      }
      audio.play().catch((err) => toast("播放失败：" + err.message, true));
    });

    row.querySelector('[data-act="clear"]').addEventListener("click", (e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      timerState.lines[idx].time = null;
      tsInput.value = "--:--.---";
      row.classList.remove("is-timed");
      timerState.cursor = idx;
      highlightTimerCursorRow(false);
      updateTimerProgressHUD();
    });

    row.querySelector('[data-act="del"]').addEventListener("click", (e) => {
      e.stopPropagation();
      e.currentTarget.blur();
      timerState.lines.splice(idx, 1);
      if (timerState.cursor >= timerState.lines.length) {
        timerState.cursor = Math.max(0, timerState.lines.length - 1);
      }
      renderTimerLines(false);
    });

    frag.appendChild(row);
  });

  box.appendChild(frag);
  if (scrollToCursor) {
    highlightTimerCursorRow(true);
  }
}

function highlightTimerCursorRow(shouldScroll = true) {
  const rows = $("tmLinesList").querySelectorAll(".tm-row");
  rows.forEach((r) => {
    const isCur = parseInt(r.dataset.idx, 10) === timerState.cursor;
    r.classList.toggle("is-cursor", isCur);
    if (isCur && shouldScroll) {
      r.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  });
}

function renderTimerPreview() {
  const box = $("tmPreviewList");
  if (!box) return;
  const timed = timerState.lines
    .map((x, origIdx) => ({ ...x, origIdx }))
    .filter((x) => x.time !== null && x.text.trim() !== "")
    .sort((a, b) => a.time - b.time);

  if (timed.length === 0) {
    box.innerHTML = `<div class="empty-hint">暂无已打轴歌词，切回「打轴模式」按 Space 播放 + Enter 打轴后即可在此实时试听滚动效果</div>`;
    return;
  }
  box.innerHTML = "";
  timerState.lastActivePreviewIdx = -1;
  timed.forEach((item, i) => {
    const div = document.createElement("div");
    div.className = "tm-pv-line";
    div.dataset.time = String(item.time);
    div.dataset.pidx = String(i);
    div.textContent = item.text;
    div.title = `[${fmtLrcTime(item.time)}] 点击跳播至此句`;
    div.addEventListener("click", () => {
      const audio = $("tmAudio");
      if (!audio.src) return;
      audio.currentTime = item.time;
      audio.play().catch(() => {});
    });
    box.appendChild(div);
  });
  syncTimerPreviewHighlight($("tmAudio").currentTime || 0);
}

function syncTimerPreviewHighlight(curSec) {
  if (timerState.mode === "preview") {
    const nodes = $("tmPreviewList").querySelectorAll(".tm-pv-line");
    if (!nodes.length) return;
    let activeIdx = -1;
    for (let i = 0; i < nodes.length; i++) {
      if (parseFloat(nodes[i].dataset.time) <= curSec + 0.04) activeIdx = i;
      else break;
    }
    if (activeIdx !== timerState.lastActivePreviewIdx) {
      timerState.lastActivePreviewIdx = activeIdx;
      nodes.forEach((n, i) => {
        const on = i === activeIdx;
        n.classList.toggle("active", on);
        if (on) n.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
  } else if (timerState.mode === "tap") {
    let playIdx = -1;
    let bestT = -1;
    for (let i = 0; i < timerState.lines.length; i++) {
      const t = timerState.lines[i].time;
      if (t !== null && t <= curSec + 0.04 && t >= bestT) {
        bestT = t;
        playIdx = i;
      }
    }
    if (playIdx !== timerState.lastPlayingRowIdx) {
      timerState.lastPlayingRowIdx = playIdx;
      $("tmLinesList").querySelectorAll(".tm-row").forEach((r) => {
        r.classList.toggle("is-playing", parseInt(r.dataset.idx, 10) === playIdx);
      });
    }
  }
}

function tapCurrentTimerLine() {
  if (timerState.lines.length === 0) {
    toast("请先导入或粘贴歌词后再开始打轴", true);
    return;
  }
  const audio = $("tmAudio");
  if (!audio.src) {
    toast("请先在右侧上传本地音频或选择一首网易云盘歌曲", true);
    return;
  }
  const idx = Math.max(0, Math.min(timerState.cursor, timerState.lines.length - 1));
  const offset = parseFloat($("tmOffsetSel").value) || 0;
  const stamp = Math.max(0, (audio.currentTime || 0) + offset);

  timerState.undoStack.push({
    idx,
    prevTime: timerState.lines[idx].time,
    prevCursor: timerState.cursor,
  });
  if (timerState.undoStack.length > 100) timerState.undoStack.shift();

  timerState.lines[idx].time = stamp;

  // Fast DOM update without rebuilding full list
  const rowEl = $("tmLinesList").querySelector(`.tm-row[data-idx="${idx}"]`);
  if (rowEl) {
    rowEl.classList.add("is-timed");
    const inp = rowEl.querySelector(".tm-ts-input");
    if (inp) inp.value = fmtLrcTime(stamp);
  }

  if (idx < timerState.lines.length - 1) {
    timerState.cursor = idx + 1;
    highlightTimerCursorRow(true);
  } else {
    highlightTimerCursorRow(true);
    toast(`全部 ${timerState.lines.length} 行打轴完成！可切到「滚动预览」试听，或一键嵌入上传/导出`);
  }
  updateTimerProgressHUD();
}

function undoLastTimerTap() {
  if (timerState.lines.length === 0) return;
  const audio = $("tmAudio");
  let targetIdx;
  let restoredTime = null;

  if (timerState.undoStack.length > 0) {
    const rec = timerState.undoStack.pop();
    targetIdx = rec.idx;
    restoredTime = rec.prevTime;
  } else {
    targetIdx = Math.max(0, timerState.cursor - 1);
  }

  timerState.lines[targetIdx].time = restoredTime;
  timerState.cursor = targetIdx;

  const rowEl = $("tmLinesList").querySelector(`.tm-row[data-idx="${targetIdx}"]`);
  if (rowEl) {
    rowEl.classList.toggle("is-timed", restoredTime !== null);
    const inp = rowEl.querySelector(".tm-ts-input");
    if (inp) inp.value = restoredTime !== null ? fmtLrcTime(restoredTime) : "--:--.---";
  }
  highlightTimerCursorRow(true);
  updateTimerProgressHUD();

  if (audio.src && Number.isFinite(audio.currentTime)) {
    audio.currentTime = Math.max(0, audio.currentTime - 2.0);
  }
  toast(`已撤回第 ${targetIdx + 1} 行，音频已自动回退 2 秒方便重打`);
}

function moveTimerCursor(delta) {
  if (timerState.lines.length === 0) return;
  timerState.cursor = Math.max(0, Math.min(timerState.lines.length - 1, timerState.cursor + delta));
  highlightTimerCursorRow(true);
}

function seekTimerBy(deltaSec) {
  const audio = $("tmAudio");
  if (!audio.src || !Number.isFinite(audio.duration)) return;
  audio.currentTime = Math.max(0, Math.min(audio.duration, (audio.currentTime || 0) + deltaSec));
  updateTimerClockUI();
}

function toggleTimerPlay() {
  const audio = $("tmAudio");
  if (!audio.src) {
    toast("请先在右侧上传本地音频或选择一首网易云盘歌曲", true);
    return;
  }
  if (audio.paused) {
    audio.play().catch((e) => toast("无法播放音频：" + e.message, true));
  } else {
    audio.pause();
  }
}

function pauseTimerAudio() {
  const audio = $("tmAudio");
  if (audio && !audio.paused) audio.pause();
}

function updateTimerClockUI() {
  const audio = $("tmAudio");
  const cur = audio.currentTime || 0;
  const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
  $("tmLiveClock").textContent = fmtLrcTime(cur);
  $("tmCurTime").textContent = fmtShortTime(cur);
  $("tmDurTime").textContent = fmtShortTime(dur);
  if (!timerState.seeking && dur > 0) {
    $("tmSeekBar").value = String(Math.round((cur / dur) * 1000));
  }
  syncTimerPreviewHighlight(cur);
  drawTimerWaveform();
}

// ==================== Collapsible HiDPI Audio Waveform Reference ====================
function getTimerWaveSourceKey() {
  if (timerState.sourceType === "local" && timerState.localFile) {
    return `local:${timerState.localFile.name}:${timerState.localFile.size}`;
  }
  if (timerState.sourceType === "cloud" && timerState.cloudSong) {
    return `cloud:${timerState.cloudSong.songId}`;
  }
  return "";
}

function getWaveTimeRange(dur) {
  const audio = $("tmAudio");
  const cur = (audio && audio.currentTime) || 0;
  if (!timerState.waveZoom || dur <= 24) {
    return { start: 0, end: Math.max(0.01, dur) };
  }
  const half = 12;
  let start = cur - half;
  let end = cur + half;
  if (start < 0) { end = Math.min(dur, end - start); start = 0; }
  if (end > dur) { start = Math.max(0, start - (end - dur)); end = dur; }
  return { start, end: Math.max(start + 0.01, end) };
}

function applyWaveVisibility(visible, savePref = true) {
  timerState.waveVisible = Boolean(visible);
  const wrap = $("tmWaveWrap");
  const btn = $("tmWaveToggleBtn");
  if (wrap) wrap.classList.toggle("hidden", !timerState.waveVisible);
  if (btn) {
    btn.textContent = timerState.waveVisible ? "波形：开" : "波形：关";
    btn.classList.toggle("emerald-btn", timerState.waveVisible);
  }
  if (savePref) {
    try { localStorage.setItem("lyricos_wave_open", timerState.waveVisible ? "1" : "0"); } catch (_) {}
  }
  if (timerState.waveVisible) {
    const key = getTimerWaveSourceKey();
    const audio = $("tmAudio");
    if (key && timerState.waveDecodedForKey !== key && audio && audio.readyState >= 1) {
      decodeTimerWaveform();
    } else {
      requestAnimationFrame(() => drawTimerWaveform());
    }
  } else if (timerState.waveAbortCtrl) {
    try { timerState.waveAbortCtrl.abort(); } catch (_) {}
    timerState.waveAbortCtrl = null;
  }
}

async function decodeTimerWaveform() {
  const key = getTimerWaveSourceKey();
  if (!key || !timerState.waveVisible) return;

  if (timerState.waveAbortCtrl) {
    try { timerState.waveAbortCtrl.abort(); } catch (_) {}
    timerState.waveAbortCtrl = null;
  }

  const seq = ++timerState.waveDecodeSeq;
  const ctrl = new AbortController();
  timerState.waveAbortCtrl = ctrl;
  timerState.wavePeaks = null;
  timerState.waveDuration = 0;
  if ($("tmWaveStatus")) $("tmWaveStatus").textContent = "正在解析音频波形峰谷...";
  drawTimerWaveform();

  try {
    let arrBuf = null;
    if (timerState.sourceType === "local" && timerState.localFile) {
      arrBuf = await timerState.localFile.arrayBuffer();
    } else if (timerState.sourceType === "cloud" && timerState.cloudSong) {
      const qs = `id=${encodeURIComponent(timerState.cloudSong.songId)}&title=${encodeURIComponent(timerState.cloudSong.songName || "")}`;
      const resp = await fetch(`/api/audio/stream?${qs}`, { signal: ctrl.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const resolvedId = parseInt(resp.headers.get("X-Resolved-Song-Id") || "0", 10);
      if (resolvedId && timerState.cloudSong && Number(timerState.cloudSong.songId) !== resolvedId) {
        timerState.cloudSong.songId = resolvedId;
        loadCachedScan();
      }
      arrBuf = await resp.arrayBuffer();
    }
    if (!arrBuf || seq !== timerState.waveDecodeSeq) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("浏览器不支持 Web Audio API");
    const ctx = new AudioCtx();
    let audioBuf;
    try {
      audioBuf = await ctx.decodeAudioData(arrBuf);
    } finally {
      ctx.close().catch(() => {});
    }
    if (seq !== timerState.waveDecodeSeq) return;

    const numCh = audioBuf.numberOfChannels;
    const ch0 = audioBuf.getChannelData(0);
    const ch1 = numCh > 1 ? audioBuf.getChannelData(1) : null;
    const totalSamples = ch0.length;
    const buckets = 960;
    const peaks = new Float32Array(buckets);
    const block = Math.max(1, Math.floor(totalSamples / buckets));
    const stride = Math.max(1, Math.floor(block / 64)); // fast sub-sampling inside each bucket
    let maxAmp = 0.001;

    for (let b = 0; b < buckets; b++) {
      const s0 = b * block;
      const s1 = Math.min(totalSamples, s0 + block);
      let pk = 0;
      let sumSq = 0;
      let cnt = 0;
      for (let i = s0; i < s1; i += stride) {
        const v = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
        const av = Math.abs(v);
        if (av > pk) pk = av;
        sumSq += v * v;
        cnt++;
      }
      const rms = cnt > 0 ? Math.sqrt(sumSq / cnt) : 0;
      const amp = pk * 0.62 + rms * 0.38;
      peaks[b] = amp;
      if (amp > maxAmp) maxAmp = amp;
    }

    for (let b = 0; b < buckets; b++) {
      peaks[b] = Math.max(0.05, Math.min(1, Math.pow(peaks[b] / maxAmp, 0.85)));
    }

    timerState.wavePeaks = peaks;
    timerState.waveDuration = audioBuf.duration;
    timerState.waveDecodedForKey = key;
    if ($("tmWaveStatus")) {
      $("tmWaveStatus").textContent = `音频波形已就绪（${fmtShortTime(audioBuf.duration)}）· 点击或拖动波形精准跳播`;
    }
    drawTimerWaveform();
  } catch (e) {
    if (seq !== timerState.waveDecodeSeq || (e && e.name === "AbortError")) return;
    if ($("tmWaveStatus")) $("tmWaveStatus").textContent = `当前音频暂无法解码波形（不影响正常播放与打轴）`;
    drawTimerWaveform();
  } finally {
    if (timerState.waveAbortCtrl === ctrl) timerState.waveAbortCtrl = null;
  }
}

function drawTimerWaveform() {
  if (!timerState.waveVisible || state.activeTab !== "timer") return;
  const box = $("tmWaveBox");
  const canvas = $("tmWaveCanvas");
  if (!box || !canvas) return;

  const w = box.clientWidth;
  const h = box.clientHeight;
  if (w <= 0 || h <= 0) return;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const midY = h / 2;
  // Center quiet baseline
  ctx.strokeStyle = "rgba(125, 255, 189, 0.12)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(w, midY);
  ctx.stroke();

  const audio = $("tmAudio");
  const dur = (Number.isFinite(audio.duration) && audio.duration > 0) ? audio.duration : timerState.waveDuration;
  const cur = (audio && audio.currentTime) || 0;
  const peaks = timerState.wavePeaks;

  if (!peaks || dur <= 0) {
    // Subtle idle placeholder bars
    const step = 6;
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    for (let x = 8; x < w - 8; x += step) {
      const bh = 5 + Math.abs(Math.sin(x * 0.045)) * 10;
      ctx.fillRect(x, midY - bh / 2, 2, bh);
    }
    return;
  }

  const { start, end } = getWaveTimeRange(dur);
  const span = Math.max(0.01, end - start);
  const playX = Math.max(0, Math.min(w, ((cur - start) / span) * w));

  // Build luminous emerald gradient for played bars
  const playedGrad = ctx.createLinearGradient(0, 4, 0, h - 4);
  playedGrad.addColorStop(0, "#a8ffd4");
  playedGrad.addColorStop(0.5, "#3fe391");
  playedGrad.addColorStop(1, "#1e9e5c");

  const barPitch = 3;
  const barW = 2;
  const numBars = Math.floor(w / barPitch);
  const nPeaks = peaks.length;

  for (let i = 0; i < numBars; i++) {
    const x = i * barPitch + 1;
    const t = start + (x / w) * span;
    const frac = Math.max(0, Math.min(0.9999, t / dur));
    const pIdx = Math.floor(frac * nPeaks);
    const amp = peaks[pIdx];
    const bh = Math.max(3, amp * (h - 12));
    ctx.fillStyle = x <= playX ? playedGrad : "rgba(218, 245, 231, 0.20)";
    ctx.fillRect(x, midY - bh / 2, barW, bh);
  }

  // Draw timed LRC markers onto waveform
  for (let idx = 0; idx < timerState.lines.length; idx++) {
    const lt = timerState.lines[idx].time;
    if (lt === null || lt < start || lt > end) continue;
    const mx = ((lt - start) / span) * w;
    const isCurRow = idx === timerState.cursor;
    ctx.fillStyle = isCurRow ? "#ffffff" : "rgba(116, 255, 226, 0.62)";
    ctx.fillRect(mx - (isCurRow ? 1 : 0.6), isCurRow ? 2 : 5, isCurRow ? 2 : 1.2, h - (isCurRow ? 4 : 10));
    if (isCurRow) {
      ctx.beginPath();
      ctx.arc(mx, 5, 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Draw hover hairline
  if (timerState.waveHoverX !== null) {
    const hx = timerState.waveHoverX * w;
    ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
    ctx.fillRect(hx, 0, 1, h);
  }

  // Draw crisp glowing playhead
  ctx.save();
  ctx.shadowColor = "rgba(115, 255, 190, 0.9)";
  ctx.shadowBlur = 10;
  ctx.fillStyle = "#effff6";
  ctx.fillRect(playX - 1, 0, 2, h);
  ctx.restore();
}

function tickTimerClock() {
  const audio = $("tmAudio");
  updateTimerClockUI();
  if (!audio.paused && !audio.ended) {
    timerState.rafId = requestAnimationFrame(tickTimerClock);
  } else {
    timerState.rafId = null;
  }
}

function startTimerClockLoop() {
  if (!timerState.rafId) {
    timerState.rafId = requestAnimationFrame(tickTimerClock);
  }
}

function resetTimerPlaybackUI() {
  if (timerState.waveAbortCtrl) {
    try { timerState.waveAbortCtrl.abort(); } catch (_) {}
    timerState.waveAbortCtrl = null;
  }
  if (timerState.lyricAbortCtrl) {
    try { timerState.lyricAbortCtrl.abort(); } catch (_) {}
    timerState.lyricAbortCtrl = null;
  }
  timerState.waveDecodeSeq++;
  timerState.waveDecodedForKey = "";
  timerState.wavePeaks = null;
  timerState.waveDuration = 0;
  timerState.lastActivePreviewIdx = -1;
  timerState.lastPlayingRowIdx = -1;
  const audio = $("tmAudio");
  if (audio) {
    try { audio.pause(); } catch (_) {}
  }
  if ($("tmPlayBtn")) $("tmPlayBtn").textContent = "▶";
  if ($("tmLiveClock")) $("tmLiveClock").textContent = "00:00.000";
  if ($("tmCurTime")) $("tmCurTime").textContent = "00:00.0";
  if ($("tmDurTime")) $("tmDurTime").textContent = "00:00.0";
  if ($("tmSeekBar")) $("tmSeekBar").value = "0";
  if ($("tmWaveStatus")) $("tmWaveStatus").textContent = "等待音频流就绪后自动生成波形...";
  drawTimerWaveform();
}

async function loadTimerLocalFile(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (!SUPPORTED_AUDIO_EXTS.includes(ext)) {
    toast(`不支持 .${ext} 格式`, true);
    return;
  }
  const isSwitching = timerState.sourceType !== "none";
  resetTimerPlaybackUI();
  const seq = ++timerState.loadSeq;

  if (timerState.localObjUrl) {
    URL.revokeObjectURL(timerState.localObjUrl);
  }
  timerState.localObjUrl = URL.createObjectURL(file);
  timerState.sourceType = "local";
  timerState.localFile = file;
  timerState.cloudSong = null;
  timerState.title = file.name.replace(/\.[^.]+$/, "");
  timerState.artist = "";
  timerState.album = "";

  const audio = $("tmAudio");
  audio.dataset.loadSeq = String(seq);
  audio.src = timerState.localObjUrl;
  audio.playbackRate = parseFloat($("tmSpeedSel").value) || 1;
  audio.load();
  updateTimerSourceBadge("加载中...");
  renderTimerCloudList();

  // Inspect existing embedded metadata/lyrics in background
  try {
    const buf = await file.arrayBuffer();
    if (seq !== timerState.loadSeq) return;
    const resp = await fetch("/api/studio/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: buildFramedBinary({ filename: file.name }, buf),
    });
    const info = await resp.json();
    if (seq !== timerState.loadSeq) return;
    if (!info.error) {
      if (info.title) timerState.title = info.title;
      if (info.artist) timerState.artist = info.artist;
      if (info.album) timerState.album = info.album;
      if (info.lyrics && (isSwitching || timerState.lines.length === 0)) {
        timerState.lines = parseTextToTimerLines(info.lyrics, true);
        timerState.cursor = 0;
        timerState.undoStack = [];
        setTimerMode("tap");
        renderTimerLines(false);
        toast(`已自动载入本地音频内置的 ${timerState.lines.length} 行歌词，可微调或点「清空重打」`);
      }
    }
  } catch (_) {}
}

async function loadTimerCloudSong(songObj, autoFetchLyric = false) {
  if (!state.user.logged_in) {
    openQrModal();
    toast("请先扫码登录网易云音乐以调取云盘音频");
    return;
  }
  resetTimerPlaybackUI();
  const seq = ++timerState.loadSeq;

  if (timerState.localObjUrl) {
    URL.revokeObjectURL(timerState.localObjUrl);
    timerState.localObjUrl = null;
  }
  timerState.sourceType = "cloud";
  timerState.localFile = null;
  timerState.cloudSong = { ...songObj };
  timerState.title = songObj.songName || "";
  timerState.artist = songObj.artist || "";
  timerState.album = songObj.album || "";

  const audio = $("tmAudio");
  audio.dataset.loadSeq = String(seq);
  const qs = `id=${encodeURIComponent(songObj.songId)}&title=${encodeURIComponent(songObj.songName || "")}&_t=${Date.now()}`;
  audio.src = `/api/audio/stream?${qs}`;
  audio.playbackRate = parseFloat($("tmSpeedSel").value) || 1;
  audio.load();
  updateTimerSourceBadge("正在从网易云拉取音频流...");
  renderTimerCloudList();
  toast(`正在调取网易云音频「${songObj.songName}」...`);

  if (autoFetchLyric) {
    // Immediately clear previous track's lyrics so rapid song switching can never mix tracks
    timerState.lines = [];
    timerState.cursor = 0;
    timerState.undoStack = [];
    updateTimerProgressHUD();
    if ($("tmLinesList")) {
      $("tmLinesList").innerHTML = `<div class="empty-hint">正在拉取「${escapeHtml(songObj.songName || "")}」的歌词...</div>`;
    }
    await fetchCurrentCloudSongLyrics(seq);
  }
}

async function fetchCurrentCloudSongLyrics(expectedSeq = null) {
  if (!timerState.cloudSong || !timerState.cloudSong.songId) {
    toast("请先在下方列表选择一首网易云盘歌曲", true);
    return;
  }
  if (timerState.lyricAbortCtrl) {
    try { timerState.lyricAbortCtrl.abort(); } catch (_) {}
    timerState.lyricAbortCtrl = null;
  }
  const ctrl = new AbortController();
  timerState.lyricAbortCtrl = ctrl;
  const reqSeq = expectedSeq !== null ? expectedSeq : timerState.loadSeq;
  const targetName = timerState.cloudSong.songName || "";
  try {
    const qs = `id=${encodeURIComponent(timerState.cloudSong.songId)}&title=${encodeURIComponent(targetName)}`;
    const r = await fetch(`/api/lyric/get?${qs}`, { signal: ctrl.signal });
    const res = await r.json();
    if (!r.ok || res.error) throw new Error(res.error || `HTTP ${r.status}`);
    if (reqSeq !== timerState.loadSeq) return;
    if (res.resolvedSongId && timerState.cloudSong && Number(timerState.cloudSong.songId) !== Number(res.resolvedSongId)) {
      timerState.cloudSong.songId = Number(res.resolvedSongId);
      loadCachedScan();
    }
    const txt = (res.bilingualLyric || res.lyric || "").trim();
    if (!txt) {
      timerState.lines = [];
      timerState.cursor = 0;
      timerState.undoStack = [];
      renderTimerLines(false);
      setTimerMode("raw");
      toast(`「${targetName || "该歌曲"}」目前没有现成歌词，请在左侧粘贴歌词文本（一句一行）后点击应用，再开始打轴`);
      return;
    }
    timerState.lines = parseTextToTimerLines(txt, true);
    timerState.cursor = 0;
    timerState.undoStack = [];
    setTimerMode("tap");
    renderTimerLines(true);
    toast(`已拉取「${targetName}」的 ${timerState.lines.length} 行歌词，可直接修改或点「清空重打」`);
  } catch (e) {
    if (reqSeq !== timerState.loadSeq || (e && e.name === "AbortError")) return;
    toast("拉取歌词失败：" + e.message, true);
  } finally {
    if (timerState.lyricAbortCtrl === ctrl) timerState.lyricAbortCtrl = null;
  }
}

function renderTimerCloudList() {
  const box = $("tmCloudList");
  if (!box) return;
  const q = ($("tmCloudSearch") ? $("tmCloudSearch").value : "").trim();
  const ql = q.toLowerCase();
  const songs = (state.scan && state.scan.songs) ? state.scan.songs : [];

  box.innerHTML = "";

  // Allow direct NetEase songId input even if not in cloud scan
  if (/^\d{5,12}$/.test(q)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tm-cloud-item";
    btn.innerHTML = `<span class="tm-cloud-item-name">直接加载网易云歌曲 ID：${escapeHtml(q)}</span><span class="tm-cloud-item-tag">直连</span>`;
    btn.addEventListener("click", () => {
      loadTimerCloudSong({ songId: parseInt(q, 10), songName: `网易云歌曲 #${q}`, artist: "", album: "", fileName: `${q}.mp3` }, true);
    });
    box.appendChild(btn);
  }

  if (songs.length === 0) {
    if (!/^\d{5,12}$/.test(q)) {
      box.innerHTML = `<div class="empty-hint sm">登录并体检云盘后，可在此直接点选云盘歌曲加载音频（或输入网易云 songId）</div>`;
    }
    return;
  }

  const matched = songs.filter((s) => {
    if (!ql) return true;
    return (
      (s.songName || "").toLowerCase().includes(ql) ||
      (s.artist || "").toLowerCase().includes(ql) ||
      (s.fileName || "").toLowerCase().includes(ql) ||
      String(s.songId).includes(ql)
    );
  }).slice(0, 40);

  if (matched.length === 0 && !/^\d{5,12}$/.test(q)) {
    box.innerHTML = `<div class="empty-hint sm">未匹配到云盘歌曲，可换个关键词或直接输入纯数字网易云 songId</div>`;
    return;
  }

  const curSid = timerState.cloudSong ? timerState.cloudSong.songId : null;
  matched.forEach((s) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `tm-cloud-item${curSid === s.songId ? " active" : ""}`;
    btn.innerHTML = `
      <span class="tm-cloud-item-name">${escapeHtml(s.songName)} <span class="muted">· ${escapeHtml(s.artist)}</span></span>
      <span class="tm-cloud-item-tag">${s.status === "missing" ? "缺词" : "云盘"}</span>
    `;
    btn.addEventListener("click", () => {
      const prevSid = timerState.cloudSong ? Number(timerState.cloudSong.songId) : null;
      const isSwitching = timerState.sourceType === "local" || (prevSid !== null && prevSid !== Number(s.songId));
      const shouldFetch = isSwitching || timerState.lines.length === 0;
      loadTimerCloudSong({
        songId: s.songId,
        songName: s.songName,
        artist: s.artist === "未知歌手" ? "" : s.artist,
        album: s.album === "未知专辑" ? "" : s.album,
        fileName: s.fileName || `${s.songName}.mp3`,
      }, shouldFetch);
    });
    box.appendChild(btn);
  });
}

function syncStudioToTimer(silent = false) {
  const lrc = $("stLrcEditor").value || "";
  if (lrc.trim()) {
    timerState.lines = parseTextToTimerLines(lrc, true);
    timerState.cursor = 0;
    timerState.undoStack = [];
    renderTimerLines(false);
  }
  timerState.title = $("stTitle").value.trim() || timerState.title;
  timerState.artist = $("stArtist").value.trim() || timerState.artist;
  timerState.album = $("stAlbum").value.trim() || timerState.album;

  if (state.studioFile) {
    if (timerState.localFile !== state.studioFile) {
      loadTimerLocalFile(state.studioFile);
    }
  } else {
    const csid = getEffectiveCloudSourceId();
    if (csid && (!timerState.cloudSong || timerState.cloudSong.songId !== csid)) {
      const src = state.studioCloudSource || {
        songId: csid,
        songName: timerState.title || `云盘歌曲 #${csid}`,
        artist: timerState.artist,
        album: timerState.album,
        fileName: `${timerState.title || csid}.mp3`,
      };
      loadTimerCloudSong(src, false);
    }
  }
  if (!silent) {
    toast("已从「内嵌直传」工坊同步当前音频与歌词，按 Space 播放、Enter 开始打轴");
  }
}

function downloadTextFile(content, filename, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

(function bindTimerControls() {
  const audio = $("tmAudio");
  if (!audio) return;
  audio.volume = 0.85;

  audio.addEventListener("loadedmetadata", () => {
    if (audio.dataset.loadSeq && audio.dataset.loadSeq !== String(timerState.loadSeq)) return;
    updateTimerClockUI();
    updateTimerSourceBadge(`${fmtShortTime(audio.duration)} · 就绪`);
    // Decode waveform only after <audio> is ready so server audio_cache is already hot (0 duplicate downloads)
    if (timerState.waveVisible) {
      const key = getTimerWaveSourceKey();
      if (key && timerState.waveDecodedForKey !== key) {
        decodeTimerWaveform();
      }
    }
  });
  audio.addEventListener("play", () => {
    $("tmPlayBtn").textContent = "❚❚";
    startTimerClockLoop();
  });
  audio.addEventListener("pause", () => {
    $("tmPlayBtn").textContent = "▶";
    updateTimerClockUI();
  });
  audio.addEventListener("ended", () => {
    $("tmPlayBtn").textContent = "▶";
    updateTimerClockUI();
  });
  audio.addEventListener("error", () => {
    if (audio.dataset.loadSeq && audio.dataset.loadSeq !== String(timerState.loadSeq)) return;
    if (audio.error && audio.error.code === 1) return; // Ignore MEDIA_ERR_ABORTED from rapid song switches
    if (audio.src) {
      updateTimerSourceBadge("音频加载失败");
      toast("音频加载失败：若是版权受限或刚替换的旧曲目，请刷新云盘体检或上传本地音频", true);
    }
  });

  $("tmPlayBtn").addEventListener("click", (e) => { e.currentTarget.blur(); toggleTimerPlay(); });
  $("tmTapBtn").addEventListener("click", (e) => { e.currentTarget.blur(); tapCurrentTimerLine(); });
  $("tmUndoBtn").addEventListener("click", (e) => { e.currentTarget.blur(); undoLastTimerTap(); });

  document.querySelectorAll(".tm-seek-nudge [data-seek]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.currentTarget.blur();
      seekTimerBy(parseFloat(btn.dataset.seek));
    });
  });

  const seekBar = $("tmSeekBar");
  seekBar.addEventListener("input", () => {
    timerState.seeking = true;
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    const t = (parseInt(seekBar.value, 10) / 1000) * dur;
    $("tmLiveClock").textContent = fmtLrcTime(t);
    $("tmCurTime").textContent = fmtShortTime(t);
  });
  seekBar.addEventListener("change", () => {
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (dur > 0) audio.currentTime = (parseInt(seekBar.value, 10) / 1000) * dur;
    timerState.seeking = false;
    updateTimerClockUI();
    seekBar.blur();
  });

  $("tmSpeedSel").addEventListener("change", (e) => {
    audio.playbackRate = parseFloat(e.target.value) || 1;
    e.target.blur();
  });
  $("tmVolBar").addEventListener("input", (e) => {
    audio.volume = parseFloat(e.target.value);
  });

  // Mode Tabs (tap / raw / preview)
  document.querySelectorAll("#tmModeTabs .filter-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      btn.blur();
      setTimerMode(btn.dataset.tmode);
    });
  });

  // Bulk raw text apply buttons
  $("tmApplyKeepBtn").addEventListener("click", () => {
    timerState.lines = parseTextToTimerLines($("tmRawTextarea").value, true);
    timerState.cursor = 0;
    timerState.undoStack = [];
    setTimerMode("tap");
    toast(`已应用 ${timerState.lines.length} 行歌词（保留原有时间戳）`);
  });
  $("tmApplyResetBtn").addEventListener("click", () => {
    timerState.lines = parseTextToTimerLines($("tmRawTextarea").value, false);
    timerState.cursor = 0;
    timerState.undoStack = [];
    if (audio.src) audio.currentTime = 0;
    setTimerMode("tap");
    toast(`已载入 ${timerState.lines.length} 行纯歌词并清空时间轴，按 Space 播放、Enter 开始打轴`);
  });

  // Bulk shift all timed lines in Manual Timing studio (-0.2s / +0.2s)
  document.querySelectorAll("[data-tm-shift]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.currentTarget.blur();
      const delta = parseFloat(btn.dataset.tmShift);
      let cnt = 0;
      timerState.lines.forEach((x) => {
        if (x.time !== null) {
          x.time = Math.max(0, x.time + delta);
          cnt++;
        }
      });
      if (cnt === 0) {
        toast("当前还没有已打轴的歌词行", true);
        return;
      }
      if (timerState.mode === "preview") renderTimerPreview();
      else if (timerState.mode === "raw") $("tmRawTextarea").value = buildTimerLrcText();
      else renderTimerLines(false);
      toast(`已将 ${cnt} 行已打轴歌词整体平移 ${delta > 0 ? "+" : ""}${delta}s`);
    });
  });

  // Clear all timestamps & restart from 00:00
  $("tmResetAllBtn").addEventListener("click", (e) => {
    e.currentTarget.blur();
    if (timerState.lines.length === 0) return;
    timerState.lines.forEach((x) => { x.time = null; });
    timerState.cursor = 0;
    timerState.undoStack = [];
    if (audio.src) {
      audio.pause();
      audio.currentTime = 0;
      updateTimerClockUI();
    }
    setTimerMode("tap");
    renderTimerLines(true);
    toast("已清空全部时间轴并回到 00:00，按 Space 播放即可重新打轴");
  });

  $("tmAddLineBtn").addEventListener("click", (e) => {
    e.currentTarget.blur();
    timerState.lines.push({ time: null, text: "" });
    timerState.cursor = timerState.lines.length - 1;
    renderTimerLines(true);
    const lastInp = $("tmLinesList").querySelector(`.tm-row[data-idx="${timerState.cursor}"] .tm-text-input`);
    if (lastInp) lastInp.focus();
  });

  $("tmSyncFromStudioBtn").addEventListener("click", (e) => {
    e.currentTarget.blur();
    syncStudioToTimer(false);
  });

  if ($("stGoTimerBtn")) {
    $("stGoTimerBtn").addEventListener("click", () => {
      syncStudioToTimer(true);
      switchTab("timer");
      toast("已进入手动打轴工作台：Space 播放/暂停，Enter 逐行打轴");
    });
  }

  // Local file upload in Timer tab
  $("tmLocalFileBtn").addEventListener("click", () => $("tmLocalFileInput").click());
  $("tmLocalFileInput").addEventListener("change", (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) loadTimerLocalFile(f);
    e.target.value = "";
  });

  // Cloud picker search & fetch lyrics
  $("tmCloudSearch").addEventListener("input", renderTimerCloudList);
  $("tmCloudSearch").addEventListener("keydown", (e) => {
    if (e.key === "Escape") e.target.blur();
    if (e.key === "Enter") {
      const q = e.target.value.trim();
      if (/^\d{5,12}$/.test(q)) {
        e.target.blur();
        loadTimerCloudSong({ songId: parseInt(q, 10), songName: `网易云歌曲 #${q}`, artist: "", album: "", fileName: `${q}.mp3` }, true);
      }
    }
  });
  $("tmLoadCloudLyricBtn").addEventListener("click", (e) => {
    e.currentTarget.blur();
    fetchCurrentCloudSongLyrics();
  });

  // Copy / Save .lrc / Save .txt
  $("tmCopyBtn").addEventListener("click", async (e) => {
    e.currentTarget.blur();
    const lrc = buildTimerLrcText();
    if (!lrc.trim()) { toast("当前还没有歌词可复制", true); return; }
    try {
      await navigator.clipboard.writeText(lrc);
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = lrc;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    const timed = timerState.lines.filter((x) => x.time !== null).length;
    toast(`已复制完整歌词（其中 ${timed}/${timerState.lines.length} 行带时间轴）`);
  });

  $("tmSaveLrcBtn").addEventListener("click", (e) => {
    e.currentTarget.blur();
    const lrc = buildTimerLrcText();
    if (!lrc.trim()) { toast("当前还没有歌词可导出", true); return; }
    const base = (timerState.title || "lyrics").replace(/[\\/:*?"<>|]/g, "_").trim() || "lyrics";
    downloadTextFile(lrc, `${base}.lrc`, "text/plain;charset=utf-8");
    toast(`已保存歌词文件：${base}.lrc`);
  });

  $("tmSaveTxtBtn").addEventListener("click", (e) => {
    e.currentTarget.blur();
    const lrc = buildTimerLrcText();
    if (!lrc.trim()) { toast("当前还没有歌词可导出", true); return; }
    const base = (timerState.title || "lyrics").replace(/[\\/:*?"<>|]/g, "_").trim() || "lyrics";
    downloadTextFile(lrc, `${base}.txt`, "text/plain;charset=utf-8");
    toast(`已保存文本文件：${base}.txt`);
  });

  // Sync timed lyrics & audio source back to Studio for immediate embed & cloud upload
  $("tmSendUploadBtn").addEventListener("click", (e) => {
    e.currentTarget.blur();
    const lrc = buildTimerLrcText();
    if (!lrc.trim()) { toast("请先编辑并打轴歌词", true); return; }
    pauseTimerAudio();

    $("stLrcEditor").value = lrc;
    state.studioOrigLrc = lrc;
    state.studioTransLrc = "";
    updateLrcStats();

    if (timerState.title) $("stTitle").value = timerState.title;
    if (timerState.artist) $("stArtist").value = timerState.artist;
    if (timerState.album) $("stAlbum").value = timerState.album;

    if (timerState.sourceType === "local" && timerState.localFile) {
      state.studioFile = timerState.localFile;
      renderStudioSourceUI();
      $("studioFileLabel").textContent = timerState.localFile.name;
    } else if (timerState.sourceType === "cloud" && timerState.cloudSong) {
      state.studioFile = null;
      state.studioCloudSource = timerState.cloudSong;
      $("stReplaceSid").value = String(timerState.cloudSong.songId);
      $("stSyncPl").checked = true;
      $("stDelOld").checked = true;
      if ($("stAdvBox")) $("stAdvBox").open = true;
      renderStudioSourceUI();
    }

    setStudioMode("single");
    switchTab("studio");
    const timed = timerState.lines.filter((x) => x.time !== null).length;
    toast(`已将 ${timed} 行打轴歌词与音源同步到「内嵌直传」，可核对标题/歌手/封面后嵌入上传！`);
  });

  // ==================== Optional Custom Cover Embed + 1:1 Square Cropper (Studio Left Column) ====================
  const cropState = {
    img: null,
    fileName: "",
    zoom: 1,
    ox: 0,
    oy: 0,
    appliedZoom: 1,
    appliedOx: 0,
    appliedOy: 0,
    dragging: false,
    startX: 0,
    startY: 0,
    startOx: 0,
    startOy: 0,
    viewSize: 340,
    boxSize: 272,
  };

  function updateStudioCoverUI() {
    const box = $("stCoverBox");
    const body = $("stCoverBody");
    const chk = $("stCoverEnableChk");
    const tag = $("stCoverStateTag");
    const img = $("stCoverImg");
    const ph = $("stCoverPh");
    const st = $("stCoverStatus");
    const clr = $("stClearCoverBtn");
    const recrop = $("stRecropCoverBtn");
    if (!box || !body || !tag) return;

    const enabled = Boolean(state.customCoverEnabled);
    if (chk) chk.checked = enabled;
    box.classList.toggle("is-enabled", enabled);
    body.classList.toggle("hidden", !enabled);

    if (state.customCover) {
      const c = state.customCover;
      if (img) { img.src = c.dataUrl; img.classList.remove("hidden"); }
      if (ph) ph.classList.add("hidden");
      if (st) st.textContent = `${c.name} · ${c.width}×${c.height} · ${c.sizeKb} KB`;
      if (clr) clr.classList.remove("hidden");
      if (recrop) recrop.classList.toggle("hidden", !cropState.img);
    } else {
      if (img) { img.src = ""; img.classList.add("hidden"); }
      if (ph) ph.classList.remove("hidden");
      if (st) st.textContent = "未选择图片（点击或拖入 JPG / PNG / WebP）";
      if (clr) clr.classList.add("hidden");
      if (recrop) recrop.classList.add("hidden");
    }

    if (!enabled) {
      tag.textContent = "已关闭";
      tag.classList.remove("ready");
    } else if (state.customCover) {
      tag.textContent = `${state.customCover.width}×${state.customCover.height} (1:1)`;
      tag.classList.add("ready");
    } else {
      tag.textContent = "待选图";
      tag.classList.remove("ready");
    }
    renderStudioSourceUI();
  }

  function applyCoverToggle(enabled) {
    state.customCoverEnabled = Boolean(enabled);
    updateStudioCoverUI();
  }

  function clampCropOffsets() {
    if (!cropState.img) return;
    const iw = cropState.img.naturalWidth || cropState.img.width;
    const ih = cropState.img.naturalHeight || cropState.img.height;
    const baseScale = Math.max(cropState.boxSize / iw, cropState.boxSize / ih);
    const effScale = baseScale * cropState.zoom;
    const dw = iw * effScale;
    const dh = ih * effScale;
    const maxOx = Math.max(0, (dw - cropState.boxSize) / 2);
    const maxOy = Math.max(0, (dh - cropState.boxSize) / 2);
    cropState.ox = Math.max(-maxOx, Math.min(maxOx, cropState.ox));
    cropState.oy = Math.max(-maxOy, Math.min(maxOy, cropState.oy));
  }

  function renderCoverCropCanvas() {
    const canvas = $("coverCropCanvas");
    if (!canvas || !cropState.img) return;
    const V = cropState.viewSize;
    const B = cropState.boxSize;
    const bx = (V - B) / 2;
    const by = (V - B) / 2;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(V * dpr) || canvas.height !== Math.round(V * dpr)) {
      canvas.width = Math.round(V * dpr);
      canvas.height = Math.round(V * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, V, V);
    ctx.fillStyle = "#080e0b";
    ctx.fillRect(0, 0, V, V);

    clampCropOffsets();
    const iw = cropState.img.naturalWidth || cropState.img.width;
    const ih = cropState.img.naturalHeight || cropState.img.height;
    const baseScale = Math.max(B / iw, B / ih);
    const effScale = baseScale * cropState.zoom;
    const dw = iw * effScale;
    const dh = ih * effScale;
    const ix = V / 2 - dw / 2 + cropState.ox;
    const iy = V / 2 - dh / 2 + cropState.oy;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(cropState.img, ix, iy, dw, dh);

    // Dark translucent scrim outside 1:1 square
    ctx.save();
    ctx.fillStyle = "rgba(4, 9, 7, 0.68)";
    ctx.beginPath();
    ctx.rect(0, 0, V, V);
    ctx.rect(bx, by, B, B);
    ctx.fill("evenodd");
    ctx.restore();

    // Crisp 1:1 emerald crop border
    ctx.strokeStyle = "rgba(110, 245, 178, 0.92)";
    ctx.lineWidth = 1.6;
    ctx.strokeRect(bx + 0.5, by + 0.5, B - 1, B - 1);

    // Subtle rule-of-thirds grid lines
    ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const f of [1 / 3, 2 / 3]) {
      ctx.moveTo(bx + B * f, by);
      ctx.lineTo(bx + B * f, by + B);
      ctx.moveTo(bx, by + B * f);
      ctx.lineTo(bx + B, by + B * f);
    }
    ctx.stroke();

    // Optional NetEase circular vinyl disc safe-zone reference guide
    if ($("cropVinylGuide") && $("cropVinylGuide").checked) {
      ctx.save();
      ctx.strokeStyle = "rgba(125, 255, 189, 0.65)";
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.arc(V / 2, V / 2, B / 2 - 2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  function openCoverCropModal(imgObj, fileName, resetTransform = true) {
    cropState.img = imgObj;
    cropState.fileName = fileName || cropState.fileName || "cover.jpg";
    if (resetTransform) {
      cropState.zoom = 1;
      cropState.ox = 0;
      cropState.oy = 0;
    } else {
      cropState.zoom = cropState.appliedZoom || 1;
      cropState.ox = cropState.appliedOx || 0;
      cropState.oy = cropState.appliedOy || 0;
    }
    if ($("cropZoomRange")) $("cropZoomRange").value = String(cropState.zoom);
    if ($("cropZoomVal")) $("cropZoomVal").textContent = `${cropState.zoom.toFixed(2)}x`;
    const iw = imgObj.naturalWidth || imgObj.width;
    const ih = imgObj.naturalHeight || imgObj.height;
    if ($("cropMetaText")) {
      $("cropMetaText").textContent = `原图 ${iw}×${ih} · 拖拽构图、滚轮/滑杆缩放，导出标准 1:1 正方形封面`;
    }
    $("coverCropModal").classList.remove("hidden");
    requestAnimationFrame(() => renderCoverCropCanvas());
  }

  function closeCoverCropModal() {
    if ($("coverCropModal")) $("coverCropModal").classList.add("hidden");
    cropState.dragging = false;
    document.body.classList.remove("crop-dragging");
    try { window.getSelection?.()?.removeAllRanges?.(); } catch (_) {}
    cropState.zoom = cropState.appliedZoom || 1;
    cropState.ox = cropState.appliedOx || 0;
    cropState.oy = cropState.appliedOy || 0;
  }

  function confirmCoverCrop() {
    if (!cropState.img) return;
    clampCropOffsets();
    const V = cropState.viewSize;
    const B = cropState.boxSize;
    const bx = (V - B) / 2;
    const by = (V - B) / 2;
    const iw = cropState.img.naturalWidth || cropState.img.width;
    const ih = cropState.img.naturalHeight || cropState.img.height;
    const baseScale = Math.max(B / iw, B / ih);
    const effScale = baseScale * cropState.zoom;
    const dw = iw * effScale;
    const dh = ih * effScale;
    const ix = V / 2 - dw / 2 + cropState.ox;
    const iy = V / 2 - dh / 2 + cropState.oy;

    const sx = Math.max(0, (bx - ix) / effScale);
    const sy = Math.max(0, (by - iy) / effScale);
    const sw = Math.min(iw - sx, B / effScale);
    const sh = Math.min(ih - sy, B / effScale);

    const outSize = 800;
    const outCanvas = document.createElement("canvas");
    outCanvas.width = outSize;
    outCanvas.height = outSize;
    const octx = outCanvas.getContext("2d");
    octx.fillStyle = "#0b110e";
    octx.fillRect(0, 0, outSize, outSize);
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";
    octx.drawImage(cropState.img, sx, sy, sw, sh, 0, 0, outSize, outSize);

    const dataUrl = outCanvas.toDataURL("image/jpeg", 0.92);
    const b64Part = dataUrl.split(",")[1] || "";
    const sizeKb = Math.max(1, Math.round((b64Part.length * 3) / 4 / 1024));
    cropState.appliedZoom = cropState.zoom;
    cropState.appliedOx = cropState.ox;
    cropState.appliedOy = cropState.oy;
    state.customCover = {
      dataUrl,
      mime: "image/jpeg",
      name: cropState.fileName,
      sizeKb,
      width: outSize,
      height: outSize,
    };
    if (!state.customCoverEnabled) state.customCoverEnabled = true;
    closeCoverCropModal();
    updateStudioCoverUI();
    toast(`已裁剪并应用 1:1 封面「${cropState.fileName}」（${outSize}×${outSize}，${sizeKb} KB）`);
  }

  async function handleCoverImageSelected(file) {
    if (!file || !file.type.startsWith("image/")) {
      toast("请选择 JPG / PNG / WebP 格式的图片作为封面", true);
      return;
    }
    try {
      const rawUrl = URL.createObjectURL(file);
      const imgObj = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => reject(new Error("图片读取失败"));
        im.src = rawUrl;
      });
      URL.revokeObjectURL(rawUrl);
      if (!state.customCoverEnabled) applyCoverToggle(true);
      openCoverCropModal(imgObj, file.name, true);
    } catch (err) {
      toast("封面加载失败：" + err.message, true);
    }
  }

  // Bind cropper canvas drag, wheel zoom, slider & modal buttons
  const cropCanvas = $("coverCropCanvas");
  if (cropCanvas) {
    cropCanvas.addEventListener("mousedown", (e) => e.preventDefault());
    cropCanvas.addEventListener("selectstart", (e) => e.preventDefault());
    cropCanvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !cropState.img) return;
      e.preventDefault();
      try { window.getSelection?.()?.removeAllRanges?.(); } catch (_) {}
      cropState.dragging = true;
      document.body.classList.add("crop-dragging");
      cropState.startX = e.clientX;
      cropState.startY = e.clientY;
      cropState.startOx = cropState.ox;
      cropState.startOy = cropState.oy;
      cropCanvas.classList.add("dragging");
      try { cropCanvas.setPointerCapture?.(e.pointerId); } catch (_) {}
    });
    cropCanvas.addEventListener("pointermove", (e) => {
      if (!cropState.dragging) return;
      e.preventDefault();
      cropState.ox = cropState.startOx + (e.clientX - cropState.startX);
      cropState.oy = cropState.startOy + (e.clientY - cropState.startY);
      renderCoverCropCanvas();
    });
    const endCropDrag = () => {
      cropState.dragging = false;
      cropCanvas.classList.remove("dragging");
      document.body.classList.remove("crop-dragging");
    };
    cropCanvas.addEventListener("pointerup", endCropDrag);
    cropCanvas.addEventListener("pointercancel", endCropDrag);

    cropCanvas.addEventListener("wheel", (e) => {
      if (!cropState.img) return;
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.12 : -0.12;
      cropState.zoom = Math.max(1, Math.min(3.5, +(cropState.zoom + step).toFixed(2)));
      if ($("cropZoomRange")) $("cropZoomRange").value = String(cropState.zoom);
      if ($("cropZoomVal")) $("cropZoomVal").textContent = `${cropState.zoom.toFixed(2)}x`;
      renderCoverCropCanvas();
    }, { passive: false });
  }

  if ($("cropZoomRange")) {
    $("cropZoomRange").addEventListener("input", (e) => {
      cropState.zoom = Math.max(1, Math.min(3.5, parseFloat(e.target.value) || 1));
      if ($("cropZoomVal")) $("cropZoomVal").textContent = `${cropState.zoom.toFixed(2)}x`;
      renderCoverCropCanvas();
    });
  }
  if ($("cropVinylGuide")) {
    $("cropVinylGuide").addEventListener("change", () => renderCoverCropCanvas());
  }
  if ($("cropResetBtn")) {
    $("cropResetBtn").addEventListener("click", () => {
      cropState.zoom = 1;
      cropState.ox = 0;
      cropState.oy = 0;
      if ($("cropZoomRange")) $("cropZoomRange").value = "1";
      if ($("cropZoomVal")) $("cropZoomVal").textContent = "1.00x";
      renderCoverCropCanvas();
    });
  }
  if ($("closeCropModal")) $("closeCropModal").addEventListener("click", closeCoverCropModal);
  if ($("cancelCropBtn")) $("cancelCropBtn").addEventListener("click", closeCoverCropModal);
  if ($("confirmCropBtn")) $("confirmCropBtn").addEventListener("click", confirmCoverCrop);

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if ($("coverCropModal") && !$("coverCropModal").classList.contains("hidden")) {
        closeCoverCropModal();
      } else if ($("batchLyricModal") && !$("batchLyricModal").classList.contains("hidden")) {
        closeBatchLyricModal();
      }
    }
  });

  if ($("stCoverEnableChk")) {
    $("stCoverEnableChk").addEventListener("change", (e) => {
      applyCoverToggle(e.target.checked);
    });
  }
  if ($("stPickCoverBtn")) {
    $("stPickCoverBtn").addEventListener("click", (e) => {
      e.currentTarget.blur();
      $("stCoverFileInput").click();
    });
  }
  if ($("stRecropCoverBtn")) {
    $("stRecropCoverBtn").addEventListener("click", (e) => {
      e.currentTarget.blur();
      if (cropState.img) openCoverCropModal(cropState.img, cropState.fileName, false);
    });
  }
  if ($("stCoverThumbBox")) {
    const tb = $("stCoverThumbBox");
    tb.addEventListener("click", () => $("stCoverFileInput").click());
    ["dragenter", "dragover"].forEach((ev) => tb.addEventListener(ev, (e) => { e.preventDefault(); tb.classList.add("drag-over"); }));
    ["dragleave", "drop"].forEach((ev) => tb.addEventListener(ev, (e) => { e.preventDefault(); tb.classList.remove("drag-over"); }));
    tb.addEventListener("drop", (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleCoverImageSelected(f);
    });
  }
  if ($("stCoverFileInput")) {
    $("stCoverFileInput").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handleCoverImageSelected(f);
      e.target.value = "";
    });
  }
  if ($("stClearCoverBtn")) {
    $("stClearCoverBtn").addEventListener("click", (e) => {
      e.currentTarget.blur();
      state.customCover = null;
      cropState.img = null;
      cropState.appliedZoom = 1;
      cropState.appliedOx = 0;
      cropState.appliedOy = 0;
      updateStudioCoverUI();
      toast("已清除自定义封面");
    });
  }

  // Restore persisted waveform toggle preference & bind waveform interactions
  let savedWave = true;
  try {
    if (localStorage.getItem("lyricos_wave_open") === "0") savedWave = false;
  } catch (_) {}
  applyWaveVisibility(savedWave, false);

  if ($("tmWaveToggleBtn")) {
    $("tmWaveToggleBtn").addEventListener("click", (e) => {
      e.currentTarget.blur();
      applyWaveVisibility(!timerState.waveVisible, true);
    });
  }
  if ($("tmWaveZoomBtn")) {
    $("tmWaveZoomBtn").addEventListener("click", (e) => {
      e.currentTarget.blur();
      timerState.waveZoom = !timerState.waveZoom;
      $("tmWaveZoomBtn").textContent = timerState.waveZoom ? "局部 ±12s" : "全景视图";
      $("tmWaveZoomBtn").classList.toggle("emerald-btn", timerState.waveZoom);
      drawTimerWaveform();
    });
  }

  const waveBox = $("tmWaveBox");
  if (waveBox) {
    function seekFromWaveEvent(e) {
      const rect = waveBox.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const dur = (Number.isFinite(audio.duration) && audio.duration > 0) ? audio.duration : timerState.waveDuration;
      if (dur <= 0 || !audio.src) return;
      const { start, end } = getWaveTimeRange(dur);
      const targetSec = Math.max(0, Math.min(dur, start + frac * (end - start)));
      audio.currentTime = targetSec;
      updateTimerClockUI();
    }

    waveBox.addEventListener("pointermove", (e) => {
      const rect = waveBox.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      timerState.waveHoverX = frac;
      const dur = (Number.isFinite(audio.duration) && audio.duration > 0) ? audio.duration : timerState.waveDuration;
      const tip = $("tmWaveTip");
      if (tip && dur > 0) {
        const { start, end } = getWaveTimeRange(dur);
        const t = start + frac * (end - start);
        tip.textContent = fmtLrcTime(t);
        tip.style.left = `${Math.max(36, Math.min(rect.width - 36, frac * rect.width))}px`;
        tip.classList.remove("hidden");
      }
      if (timerState.waveDragging) seekFromWaveEvent(e);
      drawTimerWaveform();
    });

    waveBox.addEventListener("pointerleave", () => {
      timerState.waveHoverX = null;
      timerState.waveDragging = false;
      if ($("tmWaveTip")) $("tmWaveTip").classList.add("hidden");
      drawTimerWaveform();
    });

    waveBox.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      timerState.waveDragging = true;
      try { waveBox.setPointerCapture?.(e.pointerId); } catch (_) {}
      seekFromWaveEvent(e);
    });

    const endWaveDrag = () => { timerState.waveDragging = false; };
    waveBox.addEventListener("pointerup", endWaveDrag);
    waveBox.addEventListener("pointercancel", endWaveDrag);
    window.addEventListener("resize", () => drawTimerWaveform());
  }

  // Global keyboard shortcuts inside Manual Timing tab
  window.addEventListener("keydown", (e) => {
    if (state.activeTab !== "timer") return;
    if (
      !$("qrModal").classList.contains("hidden") ||
      !$("matchModal").classList.contains("hidden") ||
      !$("lyricModal").classList.contains("hidden") ||
      ($("coverCropModal") && !$("coverCropModal").classList.contains("hidden"))
    ) {
      if (e.key === "Escape" && $("coverCropModal") && !$("coverCropModal").classList.contains("hidden")) {
        closeCoverCropModal();
      }
      return;
    }
    const tag = e.target ? e.target.tagName : "";
    const isTextField = tag === "TEXTAREA" || tag === "SELECT" || (tag === "INPUT" && e.target.type !== "range" && e.target.type !== "checkbox");
    if (isTextField) return;
    if (timerState.mode === "raw") return;

    if (e.code === "Space") {
      e.preventDefault();
      if (document.activeElement && document.activeElement.tagName === "BUTTON") {
        document.activeElement.blur();
      }
      toggleTimerPlay();
    } else if (e.key === "Enter" && timerState.mode === "tap") {
      e.preventDefault();
      if (document.activeElement && document.activeElement.tagName === "BUTTON") {
        document.activeElement.blur();
      }
      tapCurrentTimerLine();
    } else if ((e.key === "Backspace" || ((e.key === "z" || e.key === "Z") && !e.ctrlKey && !e.metaKey)) && timerState.mode === "tap") {
      e.preventDefault();
      undoLastTimerTap();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      seekTimerBy(e.shiftKey ? -5 : -2);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      seekTimerBy(e.shiftKey ? 5 : 2);
    } else if (e.key === "ArrowUp" && timerState.mode === "tap") {
      e.preventDefault();
      moveTimerCursor(-1);
    } else if (e.key === "ArrowDown" && timerState.mode === "tap") {
      e.preventDefault();
      moveTimerCursor(1);
    }
  });
})();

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
        // If studio_upload replaced an old cloud songId, auto-rebind Studio & Timer to the new live songId!
        if (fin.kind === "studio_upload" && fin.status === "done" && fin.result && fin.result.newSongId) {
          const oldId = fin.result.replacedOldSid;
          const newId = fin.result.newSongId;
          const newFname = fin.result.uploadFilename;
          if (oldId && newId && oldId !== newId) {
            if (state.studioCloudSource && Number(state.studioCloudSource.songId) === Number(oldId)) {
              state.studioCloudSource.songId = newId;
              if (newFname) state.studioCloudSource.fileName = newFname;
              renderStudioSourceUI();
            }
            if ($("stReplaceSid") && $("stReplaceSid").value.trim() === String(oldId)) {
              $("stReplaceSid").value = String(newId);
            }
            if (timerState.cloudSong && Number(timerState.cloudSong.songId) === Number(oldId)) {
              timerState.cloudSong.songId = newId;
              if (newFname) timerState.cloudSong.fileName = newFname;
              updateTimerSourceBadge("已同步最新云盘版本");
            }
          }
        }
        if (["scan", "studio_upload", "batch_embed", "local_batch_upload"].includes(fin.kind) && ["done", "partial"].includes(fin.status)) {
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
