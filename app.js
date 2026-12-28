/**
 * FrameNote - Client-side Per-Frame Video Annotation & Export PWA
 */
const state = {
  isDemoMode: false,
  mediaLoaded: false,
  sessionId: null,
  videoName: 'Untitled Video',
  videoFileName: '',
  videoSize: 0,
  videoLastModified: 0,
  videoFingerprint: '',
  videoLinked: false,
  fps: 30,
  fpsMode: '30',       // 'auto' | standard rate string | 'custom'
  fpsAutoDetected: false,
  duration: 0,
  currentTime: 0,
  tool: 'pen',
  color: '#ef4444',
  strokeWidth: 4,
  strokes: [],         // History stack of drawn actions for undo/clear
  isDrawing: false,
  currentStroke: null,
  pendingTextPos: null,
  notes: [],           // Saved { id, timestamp, timecode, frameNumber, comment, imageDataUrl }
  editingNoteId: null,
  demoPlaying: false,
  demoTimer: null,
  audioMuted: false,
  pendingMismatch: null
};

/**
 * IndexedDB Storage Layer (avoids 5MB localStorage limit for PNG frame snapshots)
 */
const DB_NAME = 'FrameNoteDB';
const DB_VERSION = 2;
const STORE_NAME = 'sessions';
const MEDIA_STORE = 'media';
const LAST_VIDEO_KEY = 'lastVideo';
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(MEDIA_STORE)) {
        db.createObjectStore(MEDIA_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function dbPutSession(session) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(session);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function dbGetAllSessions() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

async function dbDeleteSession(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Keeps only the most recently loaded video so it can be restored after a page refresh
async function dbPutLastVideo(file) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE, 'readwrite');
    tx.objectStore(MEDIA_STORE).put({
      blob: file,
      name: file.name,
      type: file.type,
      size: file.size,
      lastModified: file.lastModified || Date.now()
    }, LAST_VIDEO_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function dbGetLastVideo() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE, 'readonly');
    const req = tx.objectStore(MEDIA_STORE).get(LAST_VIDEO_KEY);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function dbDeleteLastVideo() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE, 'readwrite');
    tx.objectStore(MEDIA_STORE).delete(LAST_VIDEO_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function generateId() {
  return 'sess_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function isPngDataUrl(value) {
  return typeof value === 'string' &&
    value.startsWith('data:image/png;base64,iVBORw0KGgo') &&
    /^data:image\/png;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);
}

function isValidNote(note) {
  return note && typeof note === 'object' &&
    typeof note.id === 'string' && note.id.length > 0 &&
    Number.isFinite(note.timestamp) && note.timestamp >= 0 &&
    typeof note.timecode === 'string' &&
    Number.isSafeInteger(note.frameNumber) && note.frameNumber >= 0 &&
    typeof note.comment === 'string' && isPngDataUrl(note.imageDataUrl);
}

function setSaveStatus(statusText, isSaving = false) {
  if (!el.saveStatusText) return;
  el.saveStatusText.textContent = statusText;
  const dot = el.saveStatusBadge?.querySelector('span');
  if (dot) {
    dot.className = isSaving
      ? 'w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse'
      : 'w-1.5 h-1.5 rounded-full bg-emerald-400';
  }
}

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return 'Unknown size';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

function computeVideoFingerprint(name, size, duration) {
  const safeName = (name || '').trim().toLowerCase();
  const safeSize = Number(size) || 0;
  const safeDur = Math.round((Number(duration) || 0) * 10);
  return `${safeName}::${safeSize}::${safeDur}`;
}

function computeNameSizeKey(name, size) {
  const safeName = (name || '').trim().toLowerCase();
  const safeSize = Number(size) || 0;
  return `${safeName}::${safeSize}`;
}

function updateVideoLinkUI() {
  if (!el.videoLinkBadge || !el.videoLinkText) return;
  const dot = el.videoLinkBadge.querySelector('span');
  if (state.videoLinked) {
    el.videoLinkBadge.className = 'inline-flex items-center gap-1 text-[10px] font-medium text-emerald-300 bg-emerald-950/60 border border-emerald-800/60 px-1.5 py-0.5 rounded-full';
    if (dot) dot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-400';
    el.videoLinkText.textContent = 'Linked';
  } else if (state.videoFileName || (state.notes.length > 0)) {
    el.videoLinkBadge.className = 'inline-flex items-center gap-1 text-[10px] font-medium text-amber-300 bg-amber-950/60 border border-amber-800/60 px-1.5 py-0.5 rounded-full';
    if (dot) dot.className = 'w-1.5 h-1.5 rounded-full bg-amber-400';
    el.videoLinkText.textContent = state.videoFileName ? 'Needs video re-link' : 'No video linked';
  } else {
    el.videoLinkBadge.className = 'inline-flex items-center gap-1 text-[10px] font-medium text-zinc-400 bg-zinc-900 border border-zinc-700 px-1.5 py-0.5 rounded-full';
    if (dot) dot.className = 'w-1.5 h-1.5 rounded-full bg-zinc-500';
    el.videoLinkText.textContent = 'No video linked';
  }
}

async function persistCurrentSession() {
  if (!state.sessionId) {
    state.sessionId = generateId();
  }
  setSaveStatus('Saving...', true);
  try {
    const sessionObj = {
      id: state.sessionId,
      videoName: state.videoName || 'Untitled Video',
      videoFileName: state.videoFileName || '',
      videoSize: state.videoSize || 0,
      videoLastModified: state.videoLastModified || 0,
      videoFingerprint: state.videoFingerprint || '',
      fps: state.fps,
      fpsMode: state.fpsMode,
      duration: state.duration || 0,
      updatedAt: Date.now(),
      notes: state.notes
    };
    await dbPutSession(sessionObj);
    if (state.sessionId === sessionObj.id) {
      setSaveStatus('Saved locally', false);
    }
  } catch (err) {
    console.error('Failed to save session:', err);
    setSaveStatus('Save error', false);
    showToast('Could not save session locally');
  }
}

// DOM Elements
const el = {
  videoFileInput: document.getElementById('videoFileInput'),
  videoNameLabel: document.getElementById('videoNameLabel'),
  videoLinkBadge: document.getElementById('videoLinkBadge'),
  videoLinkText: document.getElementById('videoLinkText'),
  saveStatusBadge: document.getElementById('saveStatusBadge'),
  saveStatusText: document.getElementById('saveStatusText'),
  togglePanelBtn: document.getElementById('togglePanelBtn'),
  togglePanelLabel: document.getElementById('togglePanelLabel'),
  sessionsBtn: document.getElementById('sessionsBtn'),
  sessionsModal: document.getElementById('sessionsModal'),
  closeSessionsBtn: document.getElementById('closeSessionsBtn'),
  newSessionBtn: document.getElementById('newSessionBtn'),
  exportJsonBtn: document.getElementById('exportJsonBtn'),
  importJsonInput: document.getElementById('importJsonInput'),
  sessionsList: document.getElementById('sessionsList'),
  fpsSelect: document.getElementById('fpsSelect'),
  customFpsInput: document.getElementById('customFpsInput'),
  loadDemoBtn: document.getElementById('loadDemoBtn'),
  emptyState: document.getElementById('emptyState'),
  videoEl: document.getElementById('videoEl'),
  demoBgCanvas: document.getElementById('demoBgCanvas'),
  drawCanvas: document.getElementById('drawCanvas'),
  timecodeBadge: document.getElementById('timecodeBadge'),
  overlayTimecode: document.getElementById('overlayTimecode'),
  overlayFrame: document.getElementById('overlayFrame'),
  railFrame: document.getElementById('railFrame'),
  stageWrapper: document.getElementById('stageWrapper'),
  zoomResetBtn: document.getElementById('zoomResetBtn'),
  rightPane: document.getElementById('rightPane'),
  appHeader: document.getElementById('appHeader'),
  colorSwatches: document.getElementById('colorSwatches'),
  transportControls: document.getElementById('transportControls'),
  jogBadge: document.getElementById('jogBadge'),
  currentTimecode: document.getElementById('currentTimecode'),
  frameReadout: document.getElementById('frameReadout'),
  durationTimecode: document.getElementById('durationTimecode'),
  noteTargetStamp: document.getElementById('noteTargetStamp'),
  scrubSlider: document.getElementById('scrubSlider'),
  back1sBtn: document.getElementById('back1sBtn'),
  prevFrameBtn: document.getElementById('prevFrameBtn'),
  playPauseBtn: document.getElementById('playPauseBtn'),
  playIcon: document.getElementById('playIcon'),
  pauseIcon: document.getElementById('pauseIcon'),
  playPauseLabel: document.getElementById('playPauseLabel'),
  nextFrameBtn: document.getElementById('nextFrameBtn'),
  fwd1sBtn: document.getElementById('fwd1sBtn'),
  muteBtn: document.getElementById('muteBtn'),
  volumeOnIcon: document.getElementById('volumeOnIcon'),
  volumeOffIcon: document.getElementById('volumeOffIcon'),
  strokeWidthSelect: document.getElementById('strokeWidthSelect'),
  undoBtn: document.getElementById('undoBtn'),
  clearBtn: document.getElementById('clearBtn'),
  textPromptBar: document.getElementById('textPromptBar'),
  canvasTextInput: document.getElementById('canvasTextInput'),
  applyTextBtn: document.getElementById('applyTextBtn'),
  cancelTextBtn: document.getElementById('cancelTextBtn'),
  commentInput: document.getElementById('commentInput'),
  saveNoteBtn: document.getElementById('saveNoteBtn'),
  noteToggleBtn: document.getElementById('noteToggleBtn'),
  noteCountBadge: document.getElementById('noteCountBadge'),
  emptyNotesMsg: document.getElementById('emptyNotesMsg'),
  notesList: document.getElementById('notesList'),
  exportCsvBtn: document.getElementById('exportCsvBtn'),
  exportPdfBtn: document.getElementById('exportPdfBtn'),
  toast: document.getElementById('toast'),
  mismatchModal: document.getElementById('mismatchModal'),
  mismatchSummary: document.getElementById('mismatchSummary'),
  mismatchExistingInfo: document.getElementById('mismatchExistingInfo'),
  mismatchNewInfo: document.getElementById('mismatchNewInfo'),
  mismatchLinkExistingBtn: document.getElementById('mismatchLinkExistingBtn'),
  mismatchNewSessionBtn: document.getElementById('mismatchNewSessionBtn'),
  editModal: document.getElementById('editModal'),
  editModalStamp: document.getElementById('editModalStamp'),
  editModalTextarea: document.getElementById('editModalTextarea'),
  editCancelBtn: document.getElementById('editCancelBtn'),
  editSaveBtn: document.getElementById('editSaveBtn')
};

const drawCtx = el.drawCanvas.getContext('2d');
const demoCtx = el.demoBgCanvas.getContext('2d');
let toastTimer = null;
let activeObjectUrl = null;
let videoLoadToken = 0;

function showToast(msg) {
  if (!el.toast) return;
  el.toast.textContent = msg;
  el.toast.classList.remove('opacity-0');
  el.toast.classList.add('opacity-100');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.remove('opacity-100');
    el.toast.classList.add('opacity-0');
  }, 2800);
}

function getFrameNumber(timeSec, fps) {
  return Math.max(0, Math.round((Number(timeSec) || 0) * (Number(fps) || 30)));
}

function formatTimecode(timeSec, fps) {
  const safeFps = Number(fps) || 30;
  const frameNumber = getFrameNumber(timeSec, safeFps);
  const nominalFps = Math.round(safeFps);
  const total = Math.floor(frameNumber / nominalFps);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const frames = frameNumber % nominalFps;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}:${pad(frames)}`;
}

function enableControls(enabled) {
  const disabled = !enabled;
  el.scrubSlider.disabled = disabled;
  el.back1sBtn.disabled = disabled;
  el.prevFrameBtn.disabled = disabled;
  el.playPauseBtn.disabled = disabled;
  el.nextFrameBtn.disabled = disabled;
  el.fwd1sBtn.disabled = disabled;
  el.muteBtn.disabled = disabled || state.isDemoMode;
  el.saveNoteBtn.disabled = disabled;
  if (enabled) maybeShowJogHint();
}

// Landscape Expand rails: widen them into whatever side space the video can't use
// (height-limited media leaves pillarbox margins), so buttons are as large as possible.
const RAIL_MIN = 44;
const RAIL_MAX = 96;
const RAIL_GUT = 4;

function getMediaAspect() {
  if (state.isDemoMode && el.demoBgCanvas.width && el.demoBgCanvas.height) {
    return el.demoBgCanvas.width / el.demoBgCanvas.height;
  }
  if (el.videoEl.videoWidth && el.videoEl.videoHeight) {
    return el.videoEl.videoWidth / el.videoEl.videoHeight;
  }
  return 16 / 9;
}

function updateRailSize() {
  if (!isRailLayout()) {
    document.body.style.removeProperty('--rail');
    return;
  }
  const stageH = el.stageWrapper.clientHeight || window.innerHeight;
  const insetL = Math.max(0, parseFloat(getComputedStyle(el.rightPane).left) - RAIL_GUT) || 0;
  const insetR = Math.max(0, parseFloat(getComputedStyle(el.appHeader).right) - RAIL_GUT) || 0;
  const spare = window.innerWidth - insetL - insetR - stageH * getMediaAspect();
  const rail = Math.min(RAIL_MAX, Math.max(RAIL_MIN, Math.floor(spare / 2 - RAIL_GUT * 2)));
  document.body.style.setProperty('--rail', `${rail}px`);
}

function syncCanvasSize() {
  document.body.style.setProperty('--media-ar', getMediaAspect());
  updateRailSize();
  const target = state.isDemoMode ? el.demoBgCanvas : el.videoEl;
  if (!target || target.classList.contains('hidden')) return;
  // Layout size (ignores the zoom/pan transform)
  const rect = { width: target.offsetWidth, height: target.offsetHeight };
  if (rect.width > 0 && rect.height > 0) {
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (el.drawCanvas.width !== w || el.drawCanvas.height !== h) {
      const sx = w / el.drawCanvas.width;
      const sy = h / el.drawCanvas.height;
      const scalePoint = point => { point.x *= sx; point.y *= sy; };
      [...state.strokes, state.currentStroke].filter(Boolean).forEach(stroke => {
        if (stroke.points) stroke.points.forEach(scalePoint);
        else if (stroke.type === 'text') scalePoint(stroke);
        else {
          stroke.x1 *= sx; stroke.x2 *= sx;
          stroke.y1 *= sy; stroke.y2 *= sy;
        }
      });
      if (state.pendingTextPos) scalePoint(state.pendingTextPos);
      el.drawCanvas.width = w;
      el.drawCanvas.height = h;
      redrawCanvas();
    }
  }
  applyView();
}

// ---- Zoom & pan (pinch / two-finger pan, ctrl+wheel / trackpad pinch) ----
const ZOOM_MAX = 8;
const view = { scale: 1, x: 0, y: 0 };
let pinch = null;
const touchPointers = new Map();

function zoomTargets() {
  return [el.videoEl, el.demoBgCanvas, el.drawCanvas];
}

function clampView() {
  if (view.scale <= 1.001) {
    view.scale = 1; view.x = 0; view.y = 0;
    return;
  }
  const w = el.drawCanvas.offsetWidth || el.drawCanvas.width;
  const h = el.drawCanvas.offsetHeight || el.drawCanvas.height;
  const maxX = (view.scale - 1) * w / 2;
  const maxY = (view.scale - 1) * h / 2;
  view.x = Math.min(maxX, Math.max(-maxX, view.x));
  view.y = Math.min(maxY, Math.max(-maxY, view.y));
}

function applyView() {
  clampView();
  const zoomed = view.scale !== 1;
  const t = zoomed ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})` : '';
  zoomTargets().forEach(node => {
    // drawCanvas is centered with a -50% translate that must stay outermost
    node.style.transform = node === el.drawCanvas && zoomed ? `translate(-50%, -50%) ${t}` : t;
  });
  el.zoomResetBtn.classList.toggle('hidden', !zoomed);
  el.zoomResetBtn.textContent = `${view.scale.toFixed(1)}× ⟲`;
}

function resetView() {
  view.scale = 1; view.x = 0; view.y = 0;
  pinch = null;
  applyView();
}

// Untransformed center of the media box, in client coords
// (drawCanvas is absolutely centered in the stage, which is never transformed)
function viewCenter() {
  const s = el.stageWrapper;
  const r = s.getBoundingClientRect();
  return { x: r.left + s.clientLeft + s.clientWidth / 2, y: r.top + s.clientTop + s.clientHeight / 2 };
}

// Zoom to newScale keeping the content point under `anchor` (client coords) under `target`
function zoomAt(newScale, anchor, target = anchor) {
  const c = viewCenter();
  const ux = (anchor.x - c.x - view.x) / view.scale;
  const uy = (anchor.y - c.y - view.y) / view.scale;
  view.scale = Math.min(ZOOM_MAX, Math.max(1, newScale));
  view.x = target.x - c.x - view.scale * ux;
  view.y = target.y - c.y - view.scale * uy;
  applyView();
}

function pinchMetrics() {
  const [a, b] = [...touchPointers.values()];
  return {
    mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
  };
}

function cancelCanvasGesture() {
  state.isDrawing = false;
  state.currentStroke = null;
  state.textTapId = null;
  redrawCanvas();
}

function updateTimeReadouts() {
  const cur = state.isDemoMode ? state.currentTime : (el.videoEl.currentTime || 0);
  const dur = state.isDemoMode ? state.duration : (Number.isFinite(el.videoEl.duration) ? el.videoEl.duration : state.duration);
  const tc = formatTimecode(cur, state.fps);
  const durTc = formatTimecode(dur, state.fps);
  const frame = getFrameNumber(cur, state.fps);
  const totalFrames = getFrameNumber(dur, state.fps);

  el.currentTimecode.textContent = tc;
  el.durationTimecode.textContent = durTc;
  el.frameReadout.textContent = `Frame ${frame} / ${totalFrames}`;
  el.overlayTimecode.textContent = tc;
  el.overlayFrame.textContent = `F${frame}`;
  el.railFrame.textContent = `F${frame}`;
  el.noteTargetStamp.textContent = `${tc} • F${frame}`;
  if (Number.isFinite(cur) && !el.scrubSlider.matches(':active')) {
    el.scrubSlider.value = cur;
  }
  if (state.isDemoMode) {
    renderDemoFrame();
  }
}

window.addEventListener('resize', () => {
  if (state.mediaLoaded) syncCanvasSize();
  else updateRailSize();
});

window.addEventListener('orientationchange', () => {
  setTimeout(() => {
    if (state.mediaLoaded) syncCanvasSize();
  }, 120);
  setTimeout(() => {
    if (state.mediaLoaded) syncCanvasSize();
  }, 320);
});

// Collapsible Tools / Expand Toggle for near-fullscreen video.
// Expand also requests browser fullscreen (where supported) to hide the address bar.
function getFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function enterFullscreen() {
  const root = document.documentElement;
  try {
    if (root.requestFullscreen) {
      return root.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
    }
    if (root.webkitRequestFullscreen) root.webkitRequestFullscreen();
  } catch (_) { /* fullscreen unsupported (e.g. iPhone Safari) */ }
}

function exitFullscreen() {
  try {
    if (document.exitFullscreen) return document.exitFullscreen().catch(() => {});
    if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  } catch (_) { /* ignore */ }
}

function setNoteOpen(open) {
  document.body.classList.toggle('note-open', open);
  if (el.noteToggleBtn) el.noteToggleBtn.setAttribute('aria-pressed', String(open));
}

// Landscape Expand overlay scrubber: fully visible after interaction, fades to a thin line when idle
const SCRUB_IDLE_MS = 2500;
let scrubIdleTimer = null;

function setScrubIdle() {
  clearTimeout(scrubIdleTimer);
  document.body.classList.add('scrub-idle');
}

function wakeScrubber() {
  document.body.classList.remove('scrub-idle');
  clearTimeout(scrubIdleTimer);
  scrubIdleTimer = setTimeout(() => {
    if (!el.scrubSlider.matches(':active')) setScrubIdle();
    else wakeScrubber();
  }, SCRUB_IDLE_MS);
}

el.transportControls.addEventListener('click', wakeScrubber);
['pointerdown', 'input'].forEach(evt => el.scrubSlider.addEventListener(evt, wakeScrubber));
el.drawCanvas.addEventListener('pointerdown', setScrubIdle);

function isRailLayout() {
  return document.body.classList.contains('panel-collapsed') &&
    window.matchMedia('(orientation: landscape)').matches;
}

// Rail colour picker: tapping the active swatch opens the palette, picking a colour closes it
el.colorSwatches.addEventListener('click', (e) => {
  if (!e.target.closest('.color-btn')) return;
  if (!isRailLayout()) return;
  document.body.classList.toggle('colors-open');
});

function setPanelCollapsed(collapsed) {
  document.body.classList.toggle('panel-collapsed', collapsed);
  if (!collapsed) {
    setNoteOpen(false);
    document.body.classList.remove('colors-open');
  } else {
    wakeScrubber();
  }
  updateRailSize();
  if (el.togglePanelLabel) {
    el.togglePanelLabel.textContent = collapsed ? 'Tools' : 'Expand';
  }
  el.togglePanelBtn.classList.toggle('bg-indigo-600', collapsed);
  el.togglePanelBtn.classList.toggle('border-indigo-500', collapsed);
  el.togglePanelBtn.classList.toggle('text-white', collapsed);
  // Re-sync drawing overlay after layout reflow
  requestAnimationFrame(() => {
    if (state.mediaLoaded) syncCanvasSize();
  });
  setTimeout(() => {
    if (state.mediaLoaded) syncCanvasSize();
  }, 120);
}

if (el.togglePanelBtn) {
  el.togglePanelBtn.addEventListener('click', () => {
    const collapsed = !document.body.classList.contains('panel-collapsed');
    setPanelCollapsed(collapsed);
    if (collapsed) enterFullscreen();
    else if (getFullscreenElement()) exitFullscreen();
  });
}

// Landscape Expand rail: reveal the floating note input on demand
if (el.noteToggleBtn) {
  el.noteToggleBtn.addEventListener('click', () => {
    const open = !document.body.classList.contains('note-open');
    setNoteOpen(open);
    if (open) el.commentInput.focus();
  });
}

// Portrait note typing: let the on-screen keyboard overlay the page (instead of panning the video
// out of view) and shrink the layout above it. Landscape keeps the browser's default behaviour.
const portraitQuery = window.matchMedia('(orientation: portrait) and (max-width: 1023px)');

// Bottom safe-area inset (Android's nav bar when Chrome draws edge-to-edge under viewport-fit=cover).
// Chrome leaves the nav bar out of the keyboard rect and reports the inset as 0 while the keyboard
// is up, so remember the value measured while it's hidden.
const safeAreaProbe = document.createElement('div');
safeAreaProbe.style.cssText = 'position:fixed;left:0;bottom:0;width:0;visibility:hidden;pointer-events:none;height:env(safe-area-inset-bottom, 0px)';
document.body.appendChild(safeAreaProbe);
let navBarInset = safeAreaProbe.offsetHeight;

function updateNoteTyping() {
  const vk = navigator.virtualKeyboard;
  const rect = vk ? vk.boundingRect : null;
  const kbShown = !!rect && rect.height > 0;
  const inset = safeAreaProbe.offsetHeight;
  if (!kbShown) navBarInset = inset;
  // Reserve everything from the keyboard's top edge down to the bottom of the 100dvh body
  const kb = kbShown
    ? Math.max(Math.ceil(rect.height), Math.ceil(document.body.getBoundingClientRect().bottom - rect.top)) +
      Math.max(inset, navBarInset)
    : 0;
  const active = document.activeElement;
  const editing = kb > 0 && !!active && active.matches('input, textarea, select, [contenteditable]');
  const typingNote = editing && active === el.commentInput;
  document.body.style.setProperty('--kb', `${editing ? kb : 0}px`);
  const changed = editing !== document.body.classList.contains('kb-open') ||
    typingNote !== document.body.classList.contains('note-typing');
  if (!changed) return;
  document.body.classList.toggle('kb-open', editing);
  document.body.classList.toggle('note-typing', typingNote);
  requestAnimationFrame(() => {
    if (state.mediaLoaded) syncCanvasSize();
    if (editing) active.scrollIntoView({ block: 'nearest' });
  });
}

if ('virtualKeyboard' in navigator) {
  const syncOverlay = () => {
    navigator.virtualKeyboard.overlaysContent = portraitQuery.matches;
  };
  syncOverlay();
  portraitQuery.addEventListener('change', syncOverlay);
  navigator.virtualKeyboard.addEventListener('geometrychange', updateNoteTyping);
  document.addEventListener('focusin', updateNoteTyping);
  document.addEventListener('focusout', () => setTimeout(updateNoteTyping, 0));
}

// Leaving fullscreen via Back/Esc/system gesture also leaves Expand mode
['fullscreenchange', 'webkitfullscreenchange'].forEach(evt => {
  document.addEventListener(evt, () => {
    if (!getFullscreenElement() && document.body.classList.contains('panel-collapsed')) {
      setPanelCollapsed(false);
    }
  });
});

const STANDARD_FPS = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];

function snapToStandardFps(measured) {
  let best = measured;
  let minDiff = Infinity;
  for (const rate of STANDARD_FPS) {
    const diff = Math.abs(measured - rate);
    if (diff < minDiff) {
      minDiff = diff;
      best = rate;
    }
  }
  // Snap if within 1.5 FPS of a standard rate
  return minDiff <= 1.5 ? best : Math.round(measured * 100) / 100;
}

function applyFpsValue(newFps, options = {}) {
  const parsed = parseFloat(newFps);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 240) return;
  state.fps = parsed;
  el.scrubSlider.step = (1 / state.fps).toFixed(4);
  updateTimeReadouts();
  if (options.save !== false) {
    persistCurrentSession();
  }
}

function detectVideoFps(video, token = videoLoadToken) {
  return new Promise((resolve) => {
    if (!video || typeof video.requestVideoFrameCallback !== 'function') {
      resolve(null);
      return;
    }
    const wasPaused = video.paused;
    const originalTime = video.currentTime;
    const originalMuted = video.muted;
    const deltas = [];
    let lastMediaTime = null;
    let samples = 0;
    let finished = false;

    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutId);
      if (token !== videoLoadToken) {
        resolve(null);
        return;
      }
      video.pause();
      video.muted = video === el.videoEl ? state.audioMuted : originalMuted;
      if (Number.isFinite(originalTime)) {
        video.currentTime = originalTime;
      }
      if (!wasPaused) {
        video.play().catch(() => {});
      }
      resolve(result);
    };

    const timeoutId = setTimeout(() => {
      if (deltas.length >= 2) {
        const avg = deltas.reduce((a, b) => a + b, 0) / deltas.length;
        finish(avg > 0 ? snapToStandardFps(1 / avg) : null);
      } else {
        finish(null);
      }
    }, 1200);

    const onFrame = (now, metadata) => {
      if (finished) return;
      const mt = metadata.mediaTime;
      if (lastMediaTime !== null) {
        const dt = mt - lastMediaTime;
        if (dt > 0.004 && dt < 0.2) {
          deltas.push(dt);
          samples++;
        }
      }
      lastMediaTime = mt;
      if (samples >= 5) {
        // Sort and take median to avoid jitter
        deltas.sort((a, b) => a - b);
        const median = deltas[Math.floor(deltas.length / 2)];
        finish(median > 0 ? snapToStandardFps(1 / median) : null);
        return;
      }
      video.requestVideoFrameCallback(onFrame);
    };

    video.muted = true;
    video.requestVideoFrameCallback(onFrame);
    video.play().catch(() => finish(null));
  });
}

// Load Local Video File with Deterministic Fingerprint Matching
function applyVideoMetadataToState(file, duration, fp) {
  state.videoFileName = file.name;
  state.videoName = file.name.replace(/\.[^/.]+$/, '');
  state.videoSize = file.size || 0;
  state.videoLastModified = file.lastModified || 0;
  state.videoFingerprint = fp;
  state.duration = duration || 0;
  state.videoLinked = true;
  el.videoNameLabel.textContent = file.name;
  updateVideoLinkUI();
}

function finalizeVideoStage(duration) {
  const safeDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  state.mediaLoaded = true;
  state.duration = safeDur;
  el.scrubSlider.max = safeDur > 0 ? safeDur : 100;
  el.scrubSlider.step = (1 / state.fps).toFixed(4);
  enableControls(true);
  el.saveNoteBtn.disabled = !state.videoLinked;
  syncCanvasSize();
  updateTimeReadouts();
  clearStrokes();
}

async function matchOrCreateSessionForFile(file, duration, token) {
  const safeDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const fp = computeVideoFingerprint(file.name, file.size, safeDur);
  const nameSizeKey = computeNameSizeKey(file.name, file.size);
  let sessions = [];

  try {
    sessions = await dbGetAllSessions();
  } catch (err) {
    if (token !== videoLoadToken) return false;
    console.error('IndexedDB read error during video match:', err);
    state.sessionId = generateId();
    state.notes = [];
    renderNotes();
    applyVideoMetadataToState(file, safeDur, fp);
    finalizeVideoStage(safeDur);
    showToast(`Loaded ${file.name} (offline storage unavailable)`);
    return true;
  }
  if (token !== videoLoadToken) return false;

  // 1. Exact fingerprint match (name + size + duration)
  let match = sessions.find(s => s.videoFingerprint && s.videoFingerprint === fp);
  // 2. Fallback match on name + size (in case container duration rounds slightly differently)
  if (!match) {
    match = sessions.find(s =>
      s.videoFileName &&
      computeNameSizeKey(s.videoFileName, s.videoSize) === nameSizeKey
    );
  }

  if (match) {
    loadSessionIntoState(match, { preserveVideoLink: true });
    applyVideoMetadataToState(file, safeDur, fp);
    try {
      await persistCurrentSession();
    } catch (err) {
      console.error('Failed to persist matched session:', err);
    }
    if (token !== videoLoadToken) return false;
    finalizeVideoStage(safeDur);
    showToast(`Linked to video: ${file.name} (${state.notes.length} saved notes restored)`);
    return true;
  }

  // 3. Same filename exists, but size/duration differs -> ask user
  const nameOnlyMatch = sessions.find(s =>
    (s.videoFileName && s.videoFileName.toLowerCase() === file.name.toLowerCase()) ||
    (s.videoName && s.videoName.toLowerCase() === file.name.replace(/\.[^/.]+$/, '').toLowerCase())
  );

  if (nameOnlyMatch) {
    state.pendingMismatch = { file, duration: safeDur, fp, existingSession: nameOnlyMatch, token };
    el.mismatchSummary.textContent = `A saved session already exists for "${nameOnlyMatch.videoName}", but this file has a different size or duration.`;
    el.mismatchExistingInfo.textContent = `Saved: ${nameOnlyMatch.videoFileName || nameOnlyMatch.videoName} • ${formatFileSize(nameOnlyMatch.videoSize)} • ${(nameOnlyMatch.duration || 0).toFixed(1)}s (${(nameOnlyMatch.notes || []).length} notes)`;
    el.mismatchNewInfo.textContent = `Loaded: ${file.name} • ${formatFileSize(file.size)} • ${safeDur.toFixed(1)}s`;
    el.mismatchModal.classList.remove('hidden');
    return false;
  }

  // 4. Brand-new video -> create a fresh session bound to this file so notes never mix
  state.sessionId = generateId();
  state.notes = [];
  applyVideoMetadataToState(file, safeDur, fp);
  renderNotes();
  try {
    await persistCurrentSession();
  } catch (err) {
    console.error('Failed to persist new session:', err);
  }
  if (token !== videoLoadToken) return false;
  finalizeVideoStage(safeDur);
  showToast(`Linked to video: ${file.name} (new session started)`);
  return true;
}

el.mismatchLinkExistingBtn.addEventListener('click', async () => {
  const pending = state.pendingMismatch;
  el.mismatchModal.classList.add('hidden');
  state.pendingMismatch = null;
  if (!pending || pending.token !== videoLoadToken) return;

  loadSessionIntoState(pending.existingSession, { preserveVideoLink: true });
  applyVideoMetadataToState(pending.file, pending.duration, pending.fp);
  try {
    await persistCurrentSession();
  } catch (err) {
    console.error('Failed to persist linked session:', err);
  }
  if (pending.token !== videoLoadToken) return;
  finalizeVideoStage(pending.duration);
  showToast(`Linked to video: ${pending.file.name} (${state.notes.length} saved notes restored)`);
  detectAutoFps(pending.token);
});

el.mismatchNewSessionBtn.addEventListener('click', async () => {
  const pending = state.pendingMismatch;
  el.mismatchModal.classList.add('hidden');
  state.pendingMismatch = null;
  if (!pending || pending.token !== videoLoadToken) return;

  state.sessionId = generateId();
  state.notes = [];
  applyVideoMetadataToState(pending.file, pending.duration, pending.fp);
  renderNotes();
  try {
    await persistCurrentSession();
  } catch (err) {
    console.error('Failed to persist new session:', err);
  }
  if (pending.token !== videoLoadToken) return;
  finalizeVideoStage(pending.duration);
  showToast(`Linked to video: ${pending.file.name} (new session started)`);
  detectAutoFps(pending.token);
});

function resetMedia() {
  ++videoLoadToken;
  state.pendingMismatch = null;
  el.mismatchModal.classList.add('hidden');
  stopDemoPlayback();
  el.videoEl.pause();
  el.videoEl.onloadedmetadata = null;
  el.videoEl.onloadeddata = null;
  el.videoEl.onerror = null;
  el.videoEl.removeAttribute('src');
  el.videoEl.load();
  if (activeObjectUrl) URL.revokeObjectURL(activeObjectUrl);
  activeObjectUrl = null;
  state.isDemoMode = false;
  state.mediaLoaded = false;
  state.videoLinked = false;
  state.currentTime = 0;
  state.isDrawing = false;
  state.pendingTextPos = null;
  state.textTapId = null;
  el.textPromptBar.classList.add('hidden');
  el.canvasTextInput.value = '';
  clearStrokes();
  resetView();
  enableControls(false);
  el.videoEl.classList.add('hidden');
  el.demoBgCanvas.classList.add('hidden');
  el.drawCanvas.classList.add('hidden');
  el.timecodeBadge.classList.add('hidden');
  el.emptyState.classList.remove('hidden');
}

async function detectAutoFps(token) {
  if (token !== videoLoadToken || state.fpsMode !== 'auto') return;
  const detected = await detectVideoFps(el.videoEl, token);
  if (token !== videoLoadToken || state.fpsMode !== 'auto' || !detected) return;
  state.fpsAutoDetected = true;
  applyFpsValue(detected, { save: true });
  el.fpsSelect.value = 'auto';
  el.customFpsInput.classList.add('hidden');
  showToast(`FPS set to ${detected} (auto-detected)`);
}

function loadLocalVideoFile(file, { remember = true } = {}) {
  if (!file) return;
  if (remember) {
    navigator.storage?.persist?.().catch(() => {});
    dbPutLastVideo(file).catch(err => console.warn('Could not store video for restore after refresh:', err));
  }
  resetMedia();
  const token = videoLoadToken;
  let metadataHandled = false;

  stopDemoPlayback();
  state.isDemoMode = false;

  // Immediately display video container and bind object URL without waiting on IndexedDB
  if (activeObjectUrl) {
    URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = null;
  }
  activeObjectUrl = URL.createObjectURL(file);

  el.videoEl.classList.remove('hidden');
  el.demoBgCanvas.classList.add('hidden');
  el.drawCanvas.classList.remove('hidden');
  el.emptyState.classList.add('hidden');
  el.timecodeBadge.classList.remove('hidden');
  el.videoNameLabel.textContent = file.name;

  const handleReady = () => {
    if (token !== videoLoadToken || metadataHandled) return;
    metadataHandled = true;
    const dur = Number.isFinite(el.videoEl.duration) ? el.videoEl.duration : 0;
    // Immediately finalize stage so video renders and controls unlock
    finalizeVideoStage(dur);
    // Run IndexedDB fingerprinting & session matching asynchronously without blocking playback
    Promise.resolve().then(async () => {
      const matched = await matchOrCreateSessionForFile(file, dur, token);
      if (matched) await detectAutoFps(token);
    }).catch((err) => {
      if (token !== videoLoadToken) return;
      console.error('Video session matching failed:', err);
      showToast(`Loaded ${file.name} (could not sync saved notes)`);
    });
  };

  el.videoEl.onloadedmetadata = handleReady;
  el.videoEl.onloadeddata = () => {
    if (token !== videoLoadToken) return;
    syncCanvasSize();
    if (!metadataHandled) handleReady();
  };
  el.videoEl.onerror = () => {
    if (token !== videoLoadToken) return;
    showToast('Could not load this video file format.');
  };

  el.videoEl.src = activeObjectUrl;
  el.videoEl.load();

  // Handle case where metadata is already available synchronously
  if (el.videoEl.readyState >= 1) {
    handleReady();
  }
}

el.videoFileInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) {
    loadLocalVideoFile(file);
  }
  // Allow re-selecting the exact same file
  e.target.value = '';
});

document.querySelectorAll('[data-file-picker]').forEach(button => {
  button.addEventListener('click', () => document.getElementById(button.dataset.filePicker).click());
});

// Optional drag-and-drop support onto the video stage
const stageWrapper = document.getElementById('stageWrapper');
if (stageWrapper) {
  stageWrapper.addEventListener('dragover', (e) => {
    e.preventDefault();
    stageWrapper.classList.add('ring-2', 'ring-indigo-500');
  });
  stageWrapper.addEventListener('dragleave', () => {
    stageWrapper.classList.remove('ring-2', 'ring-indigo-500');
  });
  stageWrapper.addEventListener('drop', (e) => {
    e.preventDefault();
    stageWrapper.classList.remove('ring-2', 'ring-indigo-500');
    const file = e.dataTransfer?.files?.[0];
    if (file) loadLocalVideoFile(file);
  });
}

el.videoEl.addEventListener('timeupdate', updateTimeReadouts);
el.videoEl.addEventListener('ended', () => setPlayUI(false));

// Demo Mode Canvas Renderer (so users can test immediately without a video)
function renderDemoFrame() {
  const w = el.demoBgCanvas.width;
  const h = el.demoBgCanvas.height;
  const frame = getFrameNumber(state.currentTime, state.fps);
  const progress = state.duration > 0 ? state.currentTime / state.duration : 0;

  // Dark gradient cinema frame
  const grad = demoCtx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#1e1b4b');
  grad.addColorStop(0.5, '#0f172a');
  grad.addColorStop(1, '#18181b');
  demoCtx.fillStyle = grad;
  demoCtx.fillRect(0, 0, w, h);

  // Subtle safe-area grid
  demoCtx.strokeStyle = 'rgba(255,255,255,0.08)';
  demoCtx.lineWidth = 1;
  demoCtx.strokeRect(w * 0.08, h * 0.08, w * 0.84, h * 0.84);

  // Moving subject circle to visualize frame-by-frame stepping
  const cx = w * 0.16 + progress * (w * 0.68);
  const cy = h * 0.48 + Math.sin(progress * Math.PI * 4) * (h * 0.16);
  demoCtx.beginPath();
  demoCtx.arc(cx, cy, 34, 0, Math.PI * 2);
  demoCtx.fillStyle = '#6366f1';
  demoCtx.fill();
  demoCtx.lineWidth = 4;
  demoCtx.strokeStyle = '#e0e7ff';
  demoCtx.stroke();

  // Label inside demo frame
  demoCtx.fillStyle = 'rgba(255,255,255,0.9)';
  demoCtx.font = 'bold 20px Inter, sans-serif';
  demoCtx.textAlign = 'center';
  demoCtx.fillText(`DEMO CLIP — FRAME #${frame}`, w / 2, h * 0.22);

  demoCtx.fillStyle = 'rgba(161,161,170,0.9)';
  demoCtx.font = '14px JetBrains Mono, monospace';
  demoCtx.fillText(`${formatTimecode(state.currentTime, state.fps)}  •  ${state.fps} FPS`, w / 2, h * 0.84);
}

function stopDemoPlayback() {
  state.demoPlaying = false;
  if (state.demoTimer) {
    clearInterval(state.demoTimer);
    state.demoTimer = null;
  }
  setPlayUI(false);
}

el.loadDemoBtn.addEventListener('click', () => {
  resetMedia();
  state.sessionId = generateId();
  state.notes = [];
  renderNotes();
  state.isDemoMode = true;
  state.mediaLoaded = true;
  state.videoName = 'Demo_Test_Cut';
  state.videoFileName = 'Demo_Test_Cut.mp4';
  state.videoSize = 0;
  state.videoLastModified = 0;
  state.videoFingerprint = 'demo_test_cut.mp4::0::100';
  state.videoLinked = true;
  state.duration = 10;
  state.currentTime = 0;

  el.videoNameLabel.textContent = 'Demo_Test_Cut (10s)';
  updateVideoLinkUI();
  el.demoBgCanvas.width = 800;
  el.demoBgCanvas.height = 450;
  el.videoEl.classList.add('hidden');
  el.demoBgCanvas.classList.remove('hidden');
  el.drawCanvas.classList.remove('hidden');
  el.emptyState.classList.add('hidden');
  el.timecodeBadge.classList.remove('hidden');

  el.scrubSlider.max = state.duration;
  el.scrubSlider.step = (1 / state.fps).toFixed(4);
  enableControls(true);
  clearStrokes();
  renderDemoFrame();
  syncCanvasSize();
  updateTimeReadouts();
  persistCurrentSession();
  showToast('Demo canvas ready — draw away!');
});

// Transport Controls
function setPlayUI(isPlaying) {
  el.playIcon.classList.toggle('hidden', isPlaying);
  el.pauseIcon.classList.toggle('hidden', !isPlaying);
  el.playPauseLabel.textContent = isPlaying ? 'Pause' : 'Play';
}

function setAudioMuted(muted) {
  state.audioMuted = muted;
  el.videoEl.muted = muted;
  el.volumeOnIcon.classList.toggle('hidden', muted);
  el.volumeOffIcon.classList.toggle('hidden', !muted);
  const label = muted ? 'Unmute audio' : 'Mute audio';
  el.muteBtn.setAttribute('aria-pressed', String(muted));
  el.muteBtn.setAttribute('aria-label', label);
  el.muteBtn.title = label;
}

el.muteBtn.addEventListener('click', () => setAudioMuted(!state.audioMuted));

function seekTo(time) {
  const dur = state.isDemoMode ? state.duration : (el.videoEl.duration || 0);
  const clamped = Math.max(0, Math.min(dur, time));
  if (state.isDemoMode) {
    state.currentTime = clamped;
  } else {
    el.videoEl.currentTime = clamped;
  }
  updateTimeReadouts();
}

function blurNoteInput() {
  if (document.activeElement === el.commentInput) el.commentInput.blur();
}

el.playPauseBtn.addEventListener('click', () => {
  if (!state.mediaLoaded) return;
  blurNoteInput();
  if (state.isDemoMode) {
    if (state.demoPlaying) {
      stopDemoPlayback();
    } else {
      state.demoPlaying = true;
      setPlayUI(true);
      state.demoTimer = setInterval(() => {
        state.currentTime += 1 / state.fps;
        if (state.currentTime >= state.duration) {
          state.currentTime = 0;
        }
        updateTimeReadouts();
      }, 1000 / state.fps);
    }
  } else {
    if (el.videoEl.paused) {
      el.videoEl.muted = state.audioMuted;
      el.videoEl.play();
      setPlayUI(true);
    } else {
      el.videoEl.pause();
      setPlayUI(false);
    }
  }
});

function stepFrames(deltaFrames) {
  if (state.isDemoMode) stopDemoPlayback();
  else el.videoEl.pause();
  setPlayUI(false);

  const cur = state.isDemoMode ? state.currentTime : el.videoEl.currentTime;
  seekTo(cur + deltaFrames / state.fps);
}

el.prevFrameBtn.addEventListener('click', () => stepFrames(-1));
el.nextFrameBtn.addEventListener('click', () => stepFrames(1));
el.back1sBtn.addEventListener('click', () => stepFrames(-Math.round(state.fps)));
el.fwd1sBtn.addEventListener('click', () => stepFrames(Math.round(state.fps)));

// Jog: press any transport button and drag to step (right/down = forward). Dragging from the
// ±1s buttons steps whole seconds, anything else steps frames. A plain tap still triggers the
// button; a drag swallows the trailing click.
const JOG_PX_PER_STEP = 10;
const JOG_THRESHOLD_PX = 6;
const JOG_HINT_KEY = 'framenote.jogHintSeen';
let jog = null;
let suppressTransportClick = false;
let jogBadgeTimer = null;

function hideJogBadge(delayMs) {
  clearTimeout(jogBadgeTimer);
  jogBadgeTimer = setTimeout(() => el.jogBadge.classList.add('opacity-0'), delayMs);
}

function showJogBadge(text, hideAfterMs) {
  clearTimeout(jogBadgeTimer);
  el.jogBadge.textContent = text;
  el.jogBadge.classList.remove('opacity-0');
  if (hideAfterMs) hideJogBadge(hideAfterMs);
}

function jogHintSeen() {
  try { return localStorage.getItem(JOG_HINT_KEY) === '1'; } catch (_) { return true; }
}

function maybeShowJogHint() {
  if (jogHintSeen()) return;
  showJogBadge('Tip: drag across the step buttons to scrub', 5000);
}

function jogPos(e) {
  return jog.vertical ? e.clientY : e.clientX;
}

el.transportControls.addEventListener('pointerdown', (e) => {
  suppressTransportClick = false;
  const btn = e.target.closest('button');
  if (!btn || btn.disabled || !state.mediaLoaded) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  // Also keeps focus (and the on-screen keyboard) on the note box while stepping; Play leaves the note box
  e.preventDefault();
  if (btn === el.playPauseBtn) blurNoteInput();
  const vertical = isRailLayout();
  const seconds = btn === el.back1sBtn || btn === el.fwd1sBtn;
  jog = {
    id: e.pointerId, vertical, start: vertical ? e.clientY : e.clientX, applied: 0, active: false,
    unit: seconds ? 's' : 'F', framesPerStep: seconds ? Math.max(1, Math.round(state.fps)) : 1
  };
});

el.transportControls.addEventListener('pointermove', (e) => {
  if (!jog || e.pointerId !== jog.id) return;
  const delta = jogPos(e) - jog.start;
  if (!jog.active) {
    if (Math.abs(delta) < JOG_THRESHOLD_PX) return;
    jog.active = true;
    el.transportControls.classList.add('jogging');
    try { localStorage.setItem(JOG_HINT_KEY, '1'); } catch (_) { /* ignore */ }
    // Capture only once dragging, so plain taps still deliver their click to the button
    try { el.transportControls.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  }
  const steps = Math.trunc(delta / JOG_PX_PER_STEP);
  if (steps !== jog.applied) {
    stepFrames((steps - jog.applied) * jog.framesPerStep);
    jog.applied = steps;
  }
  const sign = steps > 0 ? '+' : steps < 0 ? '\u2212' : '\u00b1';
  showJogBadge(`${sign}${Math.abs(steps)}${jog.unit} \u00b7 ${el.currentTimecode.textContent}`);
});

function endJog(e) {
  if (!jog || e.pointerId !== jog.id) return;
  if (jog.active) {
    suppressTransportClick = true;
  }
  el.transportControls.classList.remove('jogging');
  if (jog.active) hideJogBadge(700);
  jog = null;
}

el.transportControls.addEventListener('pointerup', endJog);
el.transportControls.addEventListener('pointercancel', endJog);
el.transportControls.addEventListener('click', (e) => {
  if (!suppressTransportClick) return;
  suppressTransportClick = false;
  e.preventDefault();
  e.stopPropagation();
}, true);
el.transportControls.addEventListener('contextmenu', (e) => e.preventDefault());

el.scrubSlider.addEventListener('input', (e) => {
  if (state.isDemoMode) stopDemoPlayback();
  else el.videoEl.pause();
  setPlayUI(false);
  seekTo(parseFloat(e.target.value));
});

el.fpsSelect.addEventListener('change', async (e) => {
  const val = e.target.value;
  state.fpsMode = val;
  if (val === 'custom') {
    el.customFpsInput.classList.remove('hidden');
    el.customFpsInput.value = String(state.fps);
    el.customFpsInput.focus();
    return;
  }
  el.customFpsInput.classList.add('hidden');
  if (val === 'auto') {
    if (!state.isDemoMode && state.mediaLoaded && state.videoLinked) {
      showToast('Detecting video FPS...');
      const token = videoLoadToken;
      const detected = await detectVideoFps(el.videoEl, token);
      if (token !== videoLoadToken || state.fpsMode !== 'auto') return;
      if (detected) {
        state.fpsAutoDetected = true;
        applyFpsValue(detected, { save: true });
        showToast(`FPS set to ${detected} (auto-detected)`);
      } else {
        showToast('Could not auto-detect FPS; using current rate');
      }
    } else {
      showToast('Auto FPS will run when a local video loads');
    }
    return;
  }
  applyFpsValue(parseFloat(val), { save: true });
  showToast(`Set to ${state.fps} FPS`);
});

el.customFpsInput.addEventListener('change', (e) => {
  const parsed = parseFloat(e.target.value);
  if (Number.isFinite(parsed) && parsed > 0 && parsed <= 240) {
    state.fpsMode = 'custom';
    applyFpsValue(parsed, { save: true });
    showToast(`Custom FPS set to ${parsed}`);
  } else {
    showToast('Enter a valid FPS between 1 and 240');
  }
});

// Drawing Tool Selection
document.querySelectorAll('.tool-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.tool = btn.dataset.tool;
    document.querySelectorAll('.tool-btn').forEach(b => {
      b.className = 'tool-btn shrink-0 px-2.5 py-1.5 rounded-lg text-[11px] font-medium flex items-center gap-1 border transition bg-zinc-800 border-zinc-700 text-zinc-300';
    });
    btn.className = 'tool-btn active shrink-0 px-2.5 py-1.5 rounded-lg text-[11px] font-medium flex items-center gap-1 border transition bg-indigo-600 border-indigo-500 text-white';
    el.textPromptBar.classList.add('hidden');
  });
});

document.querySelectorAll('.color-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.color = btn.dataset.color;
    document.querySelectorAll('.color-btn').forEach(b => {
      b.classList.remove('ring-2', 'ring-white', 'ring-offset-2', 'ring-offset-zinc-900');
    });
    btn.classList.add('ring-2', 'ring-white', 'ring-offset-2', 'ring-offset-zinc-900');
  });
});

el.strokeWidthSelect.addEventListener('change', (e) => {
  state.strokeWidth = parseInt(e.target.value, 10);
});

// Drawing Rendering Engine
function drawStroke(ctx, s) {
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (s.type === 'pen' && s.points.length > 0) {
    ctx.beginPath();
    ctx.moveTo(s.points[0].x, s.points[0].y);
    for (let i = 1; i < s.points.length; i++) {
      ctx.lineTo(s.points[i].x, s.points[i].y);
    }
    ctx.stroke();
  } else if (s.type === 'arrow') {
    const { x1, y1, x2, y2 } = s;
    const headLen = 10 + s.width * 1.5;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  } else if (s.type === 'rect') {
    ctx.strokeRect(s.x1, s.y1, s.x2 - s.x1, s.y2 - s.y1);
  } else if (s.type === 'circle') {
    const rx = Math.abs(s.x2 - s.x1) / 2;
    const ry = Math.abs(s.y2 - s.y1) / 2;
    const cx = (s.x1 + s.x2) / 2;
    const cy = (s.y1 + s.y2) / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (s.type === 'text') {
    const fontSize = 14 + s.width * 2;
    ctx.font = `bold ${fontSize}px Inter, sans-serif`;
    const metrics = ctx.measureText(s.text);
    const padX = 6;
    const padY = 4;
    ctx.fillStyle = 'rgba(0,0,0,0.68)';
    ctx.fillRect(s.x - padX, s.y - fontSize - padY / 2, metrics.width + padX * 2, fontSize + padY * 2);
    ctx.fillStyle = s.color;
    ctx.fillText(s.text, s.x, s.y);
  }
  ctx.restore();
}

function redrawCanvas() {
  drawCtx.clearRect(0, 0, el.drawCanvas.width, el.drawCanvas.height);
  state.strokes.forEach(s => drawStroke(drawCtx, s));
  if (state.currentStroke) {
    drawStroke(drawCtx, state.currentStroke);
  }
}

function clearStrokes() {
  state.strokes = [];
  state.currentStroke = null;
  redrawCanvas();
}

el.undoBtn.addEventListener('click', () => {
  state.strokes.pop();
  redrawCanvas();
});

el.clearBtn.addEventListener('click', clearStrokes);

function getCanvasPoint(e) {
  const rect = el.drawCanvas.getBoundingClientRect();
  return {
    x: (e.clientX - rect.left) * (el.drawCanvas.width / (rect.width || 1)),
    y: (e.clientY - rect.top) * (el.drawCanvas.height / (rect.height || 1))
  };
}

// Capture phase so a second finger turns the gesture into pinch/pan before the drawing handlers see it
el.stageWrapper.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch' || !state.mediaLoaded) return;
  touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touchPointers.size < 2) return;
  e.preventDefault();
  e.stopPropagation();
  if (!pinch) {
    cancelCanvasGesture();
    const m = pinchMetrics();
    pinch = { startScale: view.scale, startDist: m.dist, anchor: m.mid, startX: view.x, startY: view.y };
  }
}, true);

el.stageWrapper.addEventListener('pointermove', (e) => {
  if (!touchPointers.has(e.pointerId)) return;
  touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!pinch || touchPointers.size < 2) return;
  e.preventDefault();
  e.stopPropagation();
  const m = pinchMetrics();
  // Restore the gesture-start view so the anchor maps to the same content point each frame
  view.scale = pinch.startScale; view.x = pinch.startX; view.y = pinch.startY;
  zoomAt(pinch.startScale * m.dist / pinch.startDist, pinch.anchor, m.mid);
}, true);

function endTouchPointer(e) {
  if (!touchPointers.delete(e.pointerId)) return;
  if (pinch) {
    e.stopPropagation();
    if (touchPointers.size < 2) {
      pinch = null;
      // Re-anchor if two fingers remain, otherwise wait for all fingers to lift
      if (touchPointers.size >= 2) {
        const m = pinchMetrics();
        pinch = { startScale: view.scale, startDist: m.dist, anchor: m.mid, startX: view.x, startY: view.y };
      }
    }
  }
}
el.stageWrapper.addEventListener('pointerup', endTouchPointer, true);
el.stageWrapper.addEventListener('pointercancel', endTouchPointer, true);

el.stageWrapper.addEventListener('wheel', (e) => {
  if (!state.mediaLoaded) return;
  if (e.ctrlKey) {
    e.preventDefault();
    zoomAt(view.scale * Math.exp(-e.deltaY * 0.01), { x: e.clientX, y: e.clientY });
  } else if (view.scale > 1) {
    e.preventDefault();
    view.x -= e.deltaX;
    view.y -= e.deltaY;
    applyView();
  }
}, { passive: false });

el.zoomResetBtn.addEventListener('click', resetView);

// Touch-friendly Pointer Events
el.drawCanvas.addEventListener('pointerdown', (e) => {
  if (!state.mediaLoaded) return;
  e.preventDefault();
  if (state.isDemoMode) stopDemoPlayback();
  else el.videoEl.pause();
  setPlayUI(false);

  const pt = getCanvasPoint(e);

  if (state.tool === 'text') {
    // Placed on pointerup, so a pinch that starts with this finger doesn't open the prompt
    state.textTapId = e.pointerId;
    state.textTapPos = pt;
    return;
  }

  el.drawCanvas.setPointerCapture(e.pointerId);
  state.isDrawing = true;

  if (state.tool === 'pen') {
    state.currentStroke = {
      type: 'pen',
      color: state.color,
      width: state.strokeWidth,
      points: [pt]
    };
  } else {
    state.currentStroke = {
      type: state.tool,
      color: state.color,
      width: state.strokeWidth,
      x1: pt.x, y1: pt.y,
      x2: pt.x, y2: pt.y
    };
  }
  redrawCanvas();
});

el.drawCanvas.addEventListener('pointermove', (e) => {
  if (!state.isDrawing || !state.currentStroke) return;
  e.preventDefault();
  const pt = getCanvasPoint(e);
  if (state.currentStroke.type === 'pen') {
    state.currentStroke.points.push(pt);
  } else {
    state.currentStroke.x2 = pt.x;
    state.currentStroke.y2 = pt.y;
  }
  redrawCanvas();
});

function finishStroke(e) {
  if (e && e.type === 'pointerup' && state.textTapId === e.pointerId) {
    state.textTapId = null;
    state.pendingTextPos = state.textTapPos;
    el.textPromptBar.classList.remove('hidden');
    el.canvasTextInput.focus();
    return;
  }
  if (e && state.textTapId === e.pointerId) state.textTapId = null;
  if (!state.isDrawing) return;
  state.isDrawing = false;
  if (state.currentStroke) {
    state.strokes.push(state.currentStroke);
    state.currentStroke = null;
  }
  redrawCanvas();
}

el.drawCanvas.addEventListener('pointerup', finishStroke);
el.drawCanvas.addEventListener('pointercancel', finishStroke);

// Text label placement
el.applyTextBtn.addEventListener('click', () => {
  const txt = el.canvasTextInput.value.trim();
  if (txt && state.pendingTextPos) {
    state.strokes.push({
      type: 'text',
      color: state.color,
      width: state.strokeWidth,
      x: state.pendingTextPos.x,
      y: state.pendingTextPos.y,
      text: txt
    });
    redrawCanvas();
  }
  el.canvasTextInput.value = '';
  state.pendingTextPos = null;
  el.textPromptBar.classList.add('hidden');
});

el.cancelTextBtn.addEventListener('click', () => {
  el.canvasTextInput.value = '';
  state.pendingTextPos = null;
  el.textPromptBar.classList.add('hidden');
});

// Keep the note box focused while tapping Save, so the keyboard (and the expanded note layout)
// stays put until the click lands
el.saveNoteBtn.addEventListener('pointerdown', (e) => e.preventDefault());

// Save Frame Note (composites video frame + drawing overlay)
el.saveNoteBtn.addEventListener('click', () => {
  if (!state.mediaLoaded || !state.videoLinked || el.saveNoteBtn.disabled) return;
  if (!state.isDemoMode && el.videoEl.seeking) {
    showToast('Wait for the video to finish seeking');
    return;
  }
  const comment = el.commentInput.value.trim();
  if (!comment && state.strokes.length === 0) {
    showToast('Add a drawing or comment first');
    return;
  }

  const timestamp = state.isDemoMode ? state.currentTime : el.videoEl.currentTime;
  const timecode = formatTimecode(timestamp, state.fps);
  const frameNumber = getFrameNumber(timestamp, state.fps);

  // Composite onto offscreen canvas
  const compCanvas = document.createElement('canvas');
  const w = el.drawCanvas.width || 640;
  const h = el.drawCanvas.height || 360;
  compCanvas.width = w;
  compCanvas.height = h;
  const compCtx = compCanvas.getContext('2d');

  if (state.isDemoMode) {
    compCtx.drawImage(el.demoBgCanvas, 0, 0, w, h);
  } else {
    compCtx.drawImage(el.videoEl, 0, 0, w, h);
  }
  compCtx.drawImage(el.drawCanvas, 0, 0, w, h);

  const imageDataUrl = compCanvas.toDataURL('image/png');

  state.notes.push({
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    timestamp,
    timecode,
    frameNumber,
    comment: comment || '(Visual annotation only)',
    imageDataUrl
  });

  state.notes.sort((a, b) => a.timestamp - b.timestamp);
  el.commentInput.value = '';
  blurNoteInput();
  setNoteOpen(false);
  clearStrokes();
  renderNotes();
  persistCurrentSession();
  showToast(`Saved note at ${timecode}`);
});

// Render Review List
function renderNotes() {
  el.noteCountBadge.textContent = state.notes.length;
  const hasNotes = state.notes.length > 0;
  el.emptyNotesMsg.classList.toggle('hidden', hasNotes);
  el.exportCsvBtn.disabled = !hasNotes;
  el.exportPdfBtn.disabled = !hasNotes;

  el.notesList.innerHTML = '';
  state.notes.forEach(note => {
    const card = document.createElement('div');
    card.className = 'bg-zinc-900 border border-zinc-800 rounded-2xl p-3 flex gap-3 items-start hover:border-zinc-700 transition';

    card.innerHTML = `
      <button type="button" data-seek class="shrink-0 w-24 sm:w-28 aspect-video rounded-xl overflow-hidden bg-black border border-zinc-700 focus:outline-none focus:ring-2 focus:ring-indigo-500" title="Jump to frame">
        <img class="w-full h-full object-cover">
      </button>
      <div class="flex-1 min-w-0 space-y-1">
        <div class="flex items-center justify-between gap-2">
          <button type="button" data-seek class="font-mono text-xs font-semibold text-indigo-400 hover:underline">
            <span class="note-timecode"></span> <span class="note-frame text-zinc-500 font-normal"></span>
          </button>
        </div>
        <p class="text-xs sm:text-sm text-zinc-200 break-words leading-snug"></p>
        <div class="flex items-center gap-3 pt-1">
          <button type="button" data-edit class="text-[11px] font-medium text-zinc-400 hover:text-white">Edit</button>
          <button type="button" data-dl class="text-[11px] font-medium text-zinc-400 hover:text-emerald-400">PNG</button>
          <button type="button" data-del class="text-[11px] font-medium text-zinc-400 hover:text-red-400">Delete</button>
        </div>
      </div>
    `;
    const img = card.querySelector('img');
    if (isPngDataUrl(note.imageDataUrl)) img.src = note.imageDataUrl;
    img.alt = `Frame ${note.frameNumber}`;
    card.querySelector('.note-timecode').textContent = note.timecode;
    card.querySelector('.note-frame').textContent = `• F${note.frameNumber}`;
    card.querySelectorAll('[data-seek]').forEach(btn => { btn.dataset.seek = note.timestamp; });
    card.querySelector('[data-edit]').dataset.edit = note.id;
    card.querySelector('[data-dl]').dataset.dl = note.id;
    card.querySelector('[data-del]').dataset.del = note.id;
    card.querySelector('p').textContent = note.comment;
    el.notesList.appendChild(card);
  });

  // Bind card actions
  el.notesList.querySelectorAll('[data-seek]').forEach(btn => {
    btn.addEventListener('click', () => {
      seekTo(parseFloat(btn.dataset.seek));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  el.notesList.querySelectorAll('[data-dl]').forEach(btn => {
    btn.addEventListener('click', () => {
      const note = state.notes.find(n => n.id === btn.dataset.dl);
      if (!note || !isPngDataUrl(note.imageDataUrl)) return;
      const a = document.createElement('a');
      a.href = note.imageDataUrl;
      const safeTc = note.timecode.replace(/:/g, '-');
      a.download = `${state.videoName}_${safeTc}_F${note.frameNumber}.png`;
      a.click();
    });
  });

  el.notesList.querySelectorAll('[data-edit]').forEach(btn => {
    btn.addEventListener('click', () => {
      const note = state.notes.find(n => n.id === btn.dataset.edit);
      if (!note) return;
      state.editingNoteId = note.id;
      el.editModalStamp.textContent = `${note.timecode} • F${note.frameNumber}`;
      el.editModalTextarea.value = note.comment;
      el.editModal.classList.remove('hidden');
      el.editModalTextarea.focus();
    });
  });

  el.notesList.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.notes = state.notes.filter(n => n.id !== btn.dataset.del);
      renderNotes();
      persistCurrentSession();
      showToast('Note deleted');
    });
  });
}

// Edit Modal Actions
el.editCancelBtn.addEventListener('click', () => {
  el.editModal.classList.add('hidden');
  state.editingNoteId = null;
});

el.editSaveBtn.addEventListener('click', () => {
  const note = state.notes.find(n => n.id === state.editingNoteId);
  if (note) {
    note.comment = el.editModalTextarea.value.trim() || '(Visual annotation only)';
    renderNotes();
    persistCurrentSession();
    showToast('Comment updated');
  }
  el.editModal.classList.add('hidden');
  state.editingNoteId = null;
});

// Export CSV
el.exportCsvBtn.addEventListener('click', () => {
  if (state.notes.length === 0) return;
  const escapeCsv = str => `"${String(str).replace(/"/g, '""')}"`;
  const rows = [
    ['Timecode', 'Seconds', 'Frame', 'Comment'],
    ...state.notes.map(n => [
      n.timecode,
      n.timestamp.toFixed(3),
      n.frameNumber,
      n.comment
    ])
  ];
  const csvContent = rows.map(r => r.map(escapeCsv).join(',')).join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${state.videoName}_notes.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('CSV downloaded');
});

// Export Multi-Page PDF Report (jsPDF)
el.exportPdfBtn.addEventListener('click', () => {
  if (state.notes.length === 0) return;
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 14;
  const contentW = pageW - margin * 2;

  // Header on Page 1
  doc.setFillColor(18, 18, 21);
  doc.rect(0, 0, pageW, 28, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('FrameNote Review Report', margin, 12);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(200, 200, 210);
  const dateStr = new Date().toLocaleDateString();
  doc.text(`File: ${state.videoName}   |   FPS: ${state.fps}   |   Notes: ${state.notes.length}   |   Date: ${dateStr}`, margin, 20);

  let y = 36;

  state.notes.forEach((note, idx) => {
    const imgProps = doc.getImageProperties(note.imageDataUrl);
    const imgW = Math.min(contentW, 92 * imgProps.width / imgProps.height);
    const imgH = imgW * imgProps.height / imgProps.width;
    const textLines = doc.splitTextToSize(note.comment, contentW);

    if (y + 10.5 + imgH + 5.5 + 5.2 > pageH - margin) {
      doc.addPage();
      y = margin;
    }

    // Note Title Bar
    doc.setFillColor(244, 244, 245);
    doc.roundedRect(margin, y, contentW, 8, 1.5, 1.5, 'F');
    doc.setTextColor(24, 24, 27);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.text(`#${idx + 1}   ${note.timecode}   (Frame ${note.frameNumber})`, margin + 3, y + 5.5);
    y += 10.5;

    // Annotated Frame Image
    doc.addImage(note.imageDataUrl, 'PNG', margin, y, imgW, imgH);
    y += imgH + 5.5;

    // Comment Text
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(39, 39, 42);
    textLines.forEach(line => {
      if (y + 5.2 > pageH - margin) {
        doc.addPage();
        y = margin;
      }
      doc.text(line, margin, y);
      y += 5.2;
    });
    y += 8;

    // Subtle Divider
    doc.setDrawColor(228, 228, 231);
    doc.line(margin, y - 4, pageW - margin, y - 4);
  });

  doc.save(`${state.videoName}_FrameNote_Report.pdf`);
  showToast('PDF report downloaded');
});

/**
 * Sessions Manager UI
 */
function loadSessionIntoState(session, options = {}) {
  if (!options.preserveVideoLink) resetMedia();
  state.sessionId = session.id;
  state.videoName = session.videoName || 'Untitled Video';
  state.videoFileName = session.videoFileName || '';
  state.videoSize = session.videoSize || 0;
  state.videoLastModified = session.videoLastModified || 0;
  state.videoFingerprint = session.videoFingerprint || '';
  state.videoLinked = Boolean(options.preserveVideoLink);
  state.fps = session.fps || 30;
  state.fpsMode = session.fpsMode || String(state.fps);
  state.duration = session.duration || 0;
  state.notes = Array.isArray(session.notes) ? session.notes : [];

  el.videoNameLabel.textContent = state.videoFileName || state.videoName;
  const hasOption = Array.from(el.fpsSelect.options).some(o => o.value === state.fpsMode);
  if (hasOption && state.fpsMode !== 'custom') {
    el.fpsSelect.value = state.fpsMode;
    el.customFpsInput.classList.add('hidden');
  } else {
    el.fpsSelect.value = 'custom';
    el.customFpsInput.value = String(state.fps);
    el.customFpsInput.classList.remove('hidden');
  }
  updateVideoLinkUI();
  renderNotes();
  updateTimeReadouts();
}

async function renderSessionsList() {
  const sessions = await dbGetAllSessions();
  el.sessionsList.innerHTML = '';

  if (sessions.length === 0) {
    el.sessionsList.innerHTML = `<p class="text-xs text-zinc-500 text-center py-6">No saved sessions yet. Load a video and save a note to create one.</p>`;
    return;
  }

  sessions.forEach(sess => {
    const isCurrent = sess.id === state.sessionId;
    const isLinkedHere = isCurrent && state.videoLinked;
    const dateLabel = sess.updatedAt ? new Date(sess.updatedAt).toLocaleString() : 'Unknown';
    const noteCount = Array.isArray(sess.notes) ? sess.notes.length : 0;
    const fileInfo = sess.videoFileName
      ? `${sess.videoFileName} (${formatFileSize(sess.videoSize)})`
      : 'No file metadata saved';

    const linkStatusHtml = isLinkedHere
      ? `<span class="text-[10px] font-medium text-emerald-300 bg-emerald-950/70 border border-emerald-800/60 px-1.5 py-0.5 rounded">Linked</span>`
      : `<span class="text-[10px] font-medium text-amber-300 bg-amber-950/70 border border-amber-800/60 px-1.5 py-0.5 rounded">Needs video re-link</span>`;

    const row = document.createElement('div');
    row.className = `rounded-xl border p-3 flex items-center justify-between gap-2 ${isCurrent ? 'bg-indigo-950/30 border-indigo-500/60' : 'bg-zinc-950/60 border-zinc-800'}`;

    row.innerHTML = `
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-1.5">
          <p class="text-xs font-semibold text-white truncate">${escapeHtml(sess.videoName || 'Untitled Video')}</p>
          ${isCurrent ? '<span class="text-[10px] font-medium text-indigo-300 bg-indigo-900/60 px-1.5 py-0.5 rounded">Active</span>' : ''}
          ${linkStatusHtml}
        </div>
        <p class="text-[11px] text-zinc-400 font-mono mt-0.5">${noteCount} note${noteCount === 1 ? '' : 's'} • ${escapeHtml(sess.fps || 30)} FPS • ${escapeHtml(dateLabel)}</p>
        <p class="text-[10px] text-zinc-500 font-mono truncate mt-0.5">File: ${escapeHtml(fileInfo)}</p>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        ${!isCurrent ? `<button type="button" data-load-sess="${escapeHtml(sess.id)}" class="bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold px-2.5 py-1.5 rounded-lg">Open</button>` : ''}
        <button type="button" data-rename-sess="${escapeHtml(sess.id)}" class="bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[11px] px-2 py-1.5 rounded-lg">Rename</button>
        <button type="button" data-del-sess="${escapeHtml(sess.id)}" class="bg-zinc-800 hover:bg-red-950/70 hover:text-red-300 text-zinc-400 text-[11px] px-2 py-1.5 rounded-lg">Del</button>
      </div>
    `;
    el.sessionsList.appendChild(row);
  });

  el.sessionsList.querySelectorAll('[data-load-sess]').forEach(btn => {
    btn.addEventListener('click', () => {
      const sess = sessions.find(s => s.id === btn.dataset.loadSess);
      if (sess) {
        loadSessionIntoState(sess);
        el.sessionsModal.classList.add('hidden');
        showToast(`Loaded "${sess.videoName}"`);
      }
    });
  });

  el.sessionsList.querySelectorAll('[data-rename-sess]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const sess = sessions.find(s => s.id === btn.dataset.renameSess);
      if (!sess) return;
      const nextName = prompt('Enter new session name:', sess.videoName || 'Untitled Video');
      if (!nextName || !nextName.trim()) return;
      sess.videoName = nextName.trim();
      sess.updatedAt = Date.now();
      await dbPutSession(sess);
      if (sess.id === state.sessionId) {
        state.videoName = sess.videoName;
        el.videoNameLabel.textContent = sess.videoName;
      }
      renderSessionsList();
      showToast('Session renamed');
    });
  });

  el.sessionsList.querySelectorAll('[data-del-sess]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delSess;
      const deleted = sessions.find(s => s.id === id);
      await dbDeleteSession(id);
      try {
        const lastVideo = await dbGetLastVideo();
        if (lastVideo && deleted &&
            computeNameSizeKey(lastVideo.name, lastVideo.size) === computeNameSizeKey(deleted.videoFileName, deleted.videoSize)) {
          await dbDeleteLastVideo();
        }
      } catch (err) {
        console.error('Failed to clear stored video:', err);
      }
      if (id === state.sessionId) {
        state.sessionId = generateId();
        state.notes = [];
        state.videoName = 'Untitled Video';
        el.videoNameLabel.textContent = 'No video loaded';
        renderNotes();
      }
      renderSessionsList();
      showToast('Session deleted');
    });
  });
}

el.sessionsBtn.addEventListener('click', () => {
  renderSessionsList();
  el.sessionsModal.classList.remove('hidden');
});

el.closeSessionsBtn.addEventListener('click', () => {
  el.sessionsModal.classList.add('hidden');
});

el.newSessionBtn.addEventListener('click', async () => {
  resetMedia();
  state.sessionId = generateId();
  state.videoName = 'Untitled Session';
  state.videoFileName = '';
  state.videoSize = 0;
  state.videoLastModified = 0;
  state.videoFingerprint = '';
  state.videoLinked = false;
  state.notes = [];
  state.duration = 0;
  el.videoNameLabel.textContent = 'No video loaded';
  updateVideoLinkUI();
  renderNotes();
  await persistCurrentSession();
  renderSessionsList();
  el.sessionsModal.classList.add('hidden');
  showToast('Started new session');
});

// Export Current Session as JSON Backup
el.exportJsonBtn.addEventListener('click', () => {
  const payload = {
    id: state.sessionId || generateId(),
    videoName: state.videoName,
    videoFileName: state.videoFileName,
    videoSize: state.videoSize,
    videoLastModified: state.videoLastModified,
    videoFingerprint: state.videoFingerprint,
    fps: state.fps,
    fpsMode: state.fpsMode,
    duration: state.duration,
    updatedAt: Date.now(),
    notes: state.notes
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${state.videoName}_FrameNote_Session.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Session JSON exported');
});

// Import Session JSON Backup
el.importJsonInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || !Array.isArray(data.notes) ||
        !data.notes.every(isValidNote) ||
        new Set(data.notes.map(note => note.id)).size !== data.notes.length ||
        ['videoName', 'videoFileName', 'videoFingerprint', 'fpsMode'].some(
          key => data[key] != null && typeof data[key] !== 'string'
        ) ||
        (data.fps != null && (!Number.isFinite(data.fps) || data.fps <= 0 || data.fps > 240)) ||
        ['duration', 'videoSize', 'videoLastModified'].some(
          key => data[key] != null && (!Number.isFinite(data[key]) || data[key] < 0)
        )) {
      throw new Error('Invalid session file');
    }
    const imported = {
      id: generateId(),
      videoName: data.videoName || file.name.replace(/\.json$/i, ''),
      videoFileName: data.videoFileName || '',
      videoSize: Number(data.videoSize) || 0,
      videoLastModified: Number(data.videoLastModified) || 0,
      videoFingerprint: data.videoFingerprint || '',
      fps: Number(data.fps) || 30,
      fpsMode: data.fpsMode || String(Number(data.fps) || 30),
      duration: Number(data.duration) || 0,
      updatedAt: Date.now(),
      notes: data.notes
    };
    await dbPutSession(imported);
    loadSessionIntoState(imported);
    renderSessionsList();
    el.sessionsModal.classList.add('hidden');
    showToast(`Imported "${imported.videoName}"`);
  } catch (err) {
    console.error(err);
    showToast('Invalid JSON backup file');
  } finally {
    el.importJsonInput.value = '';
  }
});

// Restore the most recently loaded video on startup; its notes are restored via session matching
state.sessionId = generateId();
(async function restoreLastVideo() {
  const token = videoLoadToken;
  try {
    const rec = await dbGetLastVideo();
    if (!rec || !rec.blob || token !== videoLoadToken) return;
    const file = new File([rec.blob], rec.name, { type: rec.type || rec.blob.type, lastModified: rec.lastModified });
    loadLocalVideoFile(file, { remember: false });
  } catch (err) {
    console.error('Could not restore last video:', err);
  }
})();
