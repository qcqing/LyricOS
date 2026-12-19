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

// ==================== 3D Spatial Glassmorphic Carousel ====================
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
      sub: "拖入 MP3/FLAC 自动找词",
      metric: "Studio",
      tag: "常用工坊",
      footLeft: "零改动原文件 · 保封面",
      footRight: "打开工坊 →",
      action: () => switchTab("studio"),
    },
  ];
}

function renderCarousel() {
  const track = $("carouselTrack");
  const cards = getCarouselCards();
  const n = cards.length;
  const active = ((state.carouselIdx % n) + n) % n;
  state.carouselIdx = active;
  $("carouselIndicator").textContent = `${active + 1} / ${n}`;
  $("arcBadge").textContent = state.scan ? `${Math.round(state.scan.coverage)}%` : "LyricOS";

  track.innerHTML = "";

  // Decorative ClauseOS frosted 3D leaves fanning out on both flanks
  for (let side of [-1, 1]) {
    for (let k = 1; k <= 5; k++) {
      const leaf = document.createElement("div");
      leaf.className = "glass-leaf";
      const x = side * (310 + k * 42);
      const z = -190 - k * 48;
      const ry = side * -(44 + k * 5);
      const opacity = Math.max(0.14, 0.52 - k * 0.08);
      leaf.style.transform = `translate(-50%, -50%) translateX(${x}px) translateZ(${z}px) rotateY(${ry}deg) scale(${0.86 - k * 0.04})`;
      leaf.style.opacity = String(opacity);
      track.appendChild(leaf);
    }
  }

  cards.forEach((card, idx) => {
    let diff = idx - active;
    if (diff > n / 2) diff -= n;
    if (diff < -n / 2) diff += n;

    const el = document.createElement("div");
    let variant = "frosted-dark";
    if (diff === 0) variant = "frosted-silver";
    else if (diff === 1) variant = "frosted-emerald";

    const depthClass = diff === 0 ? "" : (Math.abs(diff) >= 2 ? " side-card far-card" : " side-card");
    el.className = `spatial-card ${variant}${depthClass}`;
    const x = diff * 238;
    const z = diff === 0 ? 58 : -Math.abs(diff) * 105;
    const ry = diff === 0 ? -4 : diff * -28;
    const scale = diff === 0 ? 1.04 : Math.max(0.76, 0.92 - Math.abs(diff) * 0.08);
    const zIndex = 20 - Math.abs(diff) * 3;
    const opacity = Math.abs(diff) > 2 ? 0.30 : 1 - Math.abs(diff) * 0.16;

    el.style.transform = `translate(-50%, -50%) translateX(${x}px) translateZ(${z}px) rotateY(${ry}deg) scale(${scale})`;
    el.style.zIndex = String(zIndex);
    el.style.opacity = String(opacity);

    el.innerHTML = `
      <div class="sc-top">
        <div>
          <div class="sc-title">${card.title}</div>
          <div class="sc-sub">${card.sub}</div>
        </div>
        <span class="sc-tag">${card.tag}</span>
      </div>
      <div class="sc-metric">${card.metric}</div>
      <div class="sc-foot">
        <span>${card.footLeft}</span>
        <span>${card.footRight}</span>
      </div>
    `;

    el.addEventListener("click", () => {
      if (diff === 0) {
        card.action();
      } else {
        state.carouselIdx = idx;
        renderCarousel();
      }
    });
    track.appendChild(el);
  });
}

$("carouselPrev").addEventListener("click", () => { state.carouselIdx--; renderCarousel(); });
$("carouselNext").addEventListener("click", () => { state.carouselIdx++; renderCarousel(); });
$("stage3d").addEventListener("wheel", (e) => {
  if (Math.abs(e.deltaX) > 10 || Math.abs(e.deltaY) > 10) {
    e.preventDefault();
    state.carouselIdx += (e.deltaY + e.deltaX) > 0 ? 1 : -1;
    renderCarousel();
  }
}, { passive: false });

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
    }
  } catch (e) {
    renderCarousel();
  }
}

function renderDashboard() {
  renderCarousel();
  const s = state.scan;
  if (!s) return;

  const c = s.counts;
  const hasLrc = c.official + c.cloud_private;
  const pct = Math.round(s.coverage);
  $("heroCoverage").textContent = `${pct}%`;
  $("heroMiniPct").textContent = `${pct}%`;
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
    toast("已启动云盘全量歌词体检");
    pollTasksNow();
  } catch (e) {
    $("scanIcon").classList.remove("spinning");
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
      $("stTitle").value = song.songName;
      $("stArtist").value = song.artist === "未知歌手" ? "" : song.artist;
      $("stAlbum").value = song.album === "未知专辑" ? "" : song.album;
      $("stReplaceSid").value = String(song.songId);
      $("stSearchInput").value = `${song.songName} ${song.artist === "未知歌手" ? "" : song.artist}`.trim();
      switchTab("studio");
      toast(`已带入「${song.songName}」，拖入本地音频即可内嵌歌词并替换旧副本`);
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
    $("lyricPreviewBox").textContent = res.lyric || "（当前歌曲暂无歌词）";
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

async function handleAudioFileSelected(file) {
  const ext = file.name.split(".").pop().toLowerCase();
  if (!["mp3", "flac"].includes(ext)) {
    toast("仅支持 MP3 或 FLAC 音频文件", true);
    return;
  }
  state.studioFile = file;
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
    $("studioFileMeta").textContent = `${(file.size / 1024 / 1024).toFixed(2)} MB · ${ext.toUpperCase()} · ${info.hasCover ? "已检测到原内嵌封面（自动保留）" : "无原封面"}`;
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
  $("stLrcEditor").value = await f.text();
  updateLrcStats();
  toast(`已导入歌词文件：${f.name}`);
  e.target.value = "";
});

// Also allow dropping .lrc straight onto textarea
$("stLrcEditor").addEventListener("dragover", (e) => e.preventDefault());
$("stLrcEditor").addEventListener("drop", async (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) {
    $("stLrcEditor").value = await f.text();
    updateLrcStats();
    toast(`已导入歌词：${f.name}`);
  }
});

function updateLrcStats() {
  const txt = $("stLrcEditor").value || "";
  const ts = (txt.match(/\[\d{2}:\d{2}/g) || []).length;
  $("stLrcStats").textContent = ts > 0 ? `已检测到 ${ts} 行时间轴滚动歌词（共 ${txt.length} 字）` : `当前共 ${txt.length} 字 · 建议带 [00:00.00] 时间轴`;
}
$("stLrcEditor").addEventListener("input", updateLrcStats);

document.querySelectorAll(".shift-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const txt = $("stLrcEditor").value;
    if (!txt.trim()) return;
    const delta = parseFloat(btn.dataset.shift);
    try {
      const res = await apiPost("/api/lrc/shift", { lyric: txt, delta });
      $("stLrcEditor").value = res.lyric;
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
      row.innerHTML = `
        <div class="mini-row-left">
          <div class="mini-row-title">${escapeHtml(it.name)} <span class="muted">· ${escapeHtml(it.artist)}</span></div>
          <div class="mini-row-sub">${escapeHtml(it.album)} · ${it.hasLyrics ? `${it.lyricLines} 行滚动歌词` : "无有效歌词"}</div>
        </div>
        <button class="tbl-btn ${it.hasLyrics ? "emerald" : ""}" ${it.hasLyrics ? "" : "disabled"}>${it.hasLyrics ? "填入歌词" : "无词"}</button>
      `;
      if (it.hasLyrics) {
        row.querySelector("button").addEventListener("click", () => {
          $("stLrcEditor").value = it.lyric;
          if (!$("stTitle").value) $("stTitle").value = it.name;
          if (!$("stArtist").value) $("stArtist").value = it.artist;
          if (!$("stAlbum").value) $("stAlbum").value = it.album;
          updateLrcStats();
          toast(`已填入「${it.name}」的 ${it.lyricLines} 行滚动歌词`);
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

$("stExportLocalBtn").addEventListener("click", async () => {
  if (!state.studioFile) { toast("请先拖入一个 MP3 或 FLAC 文件", true); return; }
  try {
    const buf = await state.studioFile.arrayBuffer();
    const meta = {
      filename: state.studioFile.name,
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
    const blob = await resp.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const ext = state.studioFile.name.split(".").pop().toLowerCase();
    a.download = `${meta.title || state.studioFile.name.replace(/\.[^.]+$/, "")}.${ext}`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast("已导出带无损内嵌歌词的音频文件");
  } catch (e) {
    toast("导出失败：" + e.message, true);
  }
});

$("stUploadCloudBtn").addEventListener("click", async () => {
  if (!state.studioFile) { toast("请先拖入一个 MP3 或 FLAC 文件", true); return; }
  if (!state.user.logged_in) { openQrModal(); toast("请先扫码登录网易云音乐"); return; }
  try {
    toast("正在提交至后台分片直传引擎...");
    const buf = await state.studioFile.arrayBuffer();
    const replaceVal = $("stReplaceSid").value.trim();
    const meta = {
      filename: state.studioFile.name,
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
    toast("已开始内嵌并直传云盘，请在任务面板查看实时进度");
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
    const pct = t.total > 0 ? Math.min(100, Math.round((t.done * 100) / t.total)) : 0;
    $("liveTaskLabel").textContent = `${t.title} · ${pct}%`;
    $("dashTaskMsg").textContent = `${t.title}：${t.message}`;
  } else {
    $("scanIcon").classList.remove("spinning");
    $("liveTaskLabel").textContent = state.tasks.length > 0 ? `最近：${state.tasks[0].status === "done" ? "已完成" : "异常"}` : "无进行中任务";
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
        if (fin.kind === "scan" && fin.status === "done") {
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
    const badgeClass = t.status === "done" ? "official" : (t.status === "error" ? "missing" : "cloud_private");
    const statusText = t.status === "done" ? "已完成" : (t.status === "error" ? "失败" : `进行中 ${pct}%`);
    const card = document.createElement("div");
    card.className = "task-card";
    card.innerHTML = `
      <div class="task-card-top">
        <div class="task-card-title">${escapeHtml(t.title)}</div>
        <span class="badge ${badgeClass}">${statusText}</span>
      </div>
      <div class="muted" style="margin-bottom:8px;">${escapeHtml(t.message)}</div>
      <div class="progress-rail" style="margin-bottom:0;"><div class="progress-fill" style="width:${pct}%"></div></div>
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
