// 画像処理に関するロジック

// グローバル変数
let objectUrls = new Map(); // URL管理用
const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const imageStates = { canvas1: emptyImageState(), canvas2: emptyImageState() };
let comparing = false;
let lastComparison = null;
// 画面に出ている文言は { key, params } で覚え、言語の切り替えで訳し直す。訳した文字列は状態に入れない。
let matchState = null;
let resultState = null;
let copyAttempt = 0;
let saveAttempt = 0;
let activeComparison = null;
let comparisonScope = null;
let sampleLoad = null;

function emptyImageState() {
  return { loaded: false, hash: null, notice: null, info: null };
}

// ファイル名の制御文字を可視化する。表示は必ず textContent を使う。
function visibleFilename(name) {
  const names = { 9: "TAB", 10: "LF", 13: "CR", 8203: "ZWSP", 8204: "ZWNJ", 8205: "ZWJ",
    8206: "LRM", 8207: "RLM", 8234: "LRE", 8235: "RLE", 8236: "PDF", 8237: "LRO", 8238: "RLO",
    8294: "LRI", 8295: "RLI", 8296: "FSI", 8297: "PDI", 65279: "BOM" };
  return String(name || "").replace(/[\p{Cc}\p{Cf}\u034f\u2028\u2029]/gu, character => {
    const code = character.codePointAt(0), hex = code.toString(16).toUpperCase().padStart(4, "0");
    return `[${names[code] ? names[code] + " " : ""}U+${hex}]`;
  });
}

function renderImageInfo(canvasId) {
  const info = imageStates[canvasId].info;
  document.getElementById(canvasId + "Info").hidden = !info;
  document.getElementById(canvasId + "Name").textContent = info ? visibleFilename(info.name) : "";
  document.getElementById(canvasId + "Dimensions").textContent = info ? window.I18n.t("image.dimensions", info) : "";
  document.getElementById(canvasId + "Source").textContent = info?.sampleKey
    ? window.I18n.t("sample.source", { name: window.I18n.t(info.sampleKey) }) : "";
}

function renderSampleStatus() {
  const job = sampleLoad;
  const params = job ? { name: window.I18n.t(job.key), count: job.loaded } : {};
  document.getElementById("sampleStatus").textContent = job && job.status !== "failed"
    ? window.I18n.t(job.status === "ready" ? "sample.ready" : "sample.loading", params) : "";
  document.getElementById("sampleError").textContent = job?.status === "failed" ? window.I18n.t("sample.failed", params) : "";
}

function finishSampleImage(job, success) {
  if (!job || sampleLoad !== job) return;
  if (success) job.loaded++;
  else job.status = "failed";
  if (job.loaded === 2 && job.status !== "failed") job.status = "ready";
  renderSampleStatus();
}

function invalidateSampleLoad() {
  const previous = sampleLoad;
  sampleLoad = null;
  if (previous) {
    for (const number of [1, 2]) {
      const state = imageStates["canvas" + number];
      if (state.sampleJob === previous && !state.loaded) clearImage("image" + number, "canvas" + number, true);
    }
  }
  renderSampleStatus();
}

function loadSample(id) {
  if (comparing) return;
  const keys = { document: "sample.document", qr: "sample.qr", flyer: "sample.flyer" };
  if (!Object.hasOwn(keys, id)) return;
  invalidateSampleLoad();
  // ペアの旧画像を先に両方消し、途中の失敗でも新旧画像を混ぜない。
  clearImage("image1", "canvas1", true);
  clearImage("image2", "canvas2", true);
  const job = { key: keys[id], loaded: 0, status: "loading" };
  sampleLoad = job;
  renderSampleStatus();
  try {
    const files = SampleImages[id].map(item => {
      const bytes = Uint8Array.from(atob(item.base64), character => character.charCodeAt(0));
      return new File([bytes], item.name, { type: "image/png" });
    });
    files.forEach((file, index) => {
      const canvasId = "canvas" + (index + 1);
      handleFileSelect(file, canvasId, job).catch(() => {
        if (sampleLoad !== job) return;
        clearImage("image" + (index + 1), canvasId, true);
        finishSampleImage(job, false);
      });
    });
  } catch {
    finishSampleImage(job, false);
  }
}

function renderScope() {
  const scope = comparisonScope;
  document.getElementById("comparisonScope").textContent = scope ? window.I18n.t(scope.key) : "";
  document.getElementById("regionHint").hidden = !scope?.partial;
  for (const number of [1, 2]) {
    const id = "canvas" + number, canvas = document.getElementById(id);
    const region = scope?.regions[number - 1];
    const overlay = document.getElementById(id + "Region");
    const partial = region && (region.width !== canvas.width || region.height !== canvas.height);
    overlay.hidden = !partial;
    overlay.classList.toggle("estimated", Boolean(scope?.estimated));
    if (partial) {
      overlay.style.left = region.x / canvas.width * 100 + "%";
      overlay.style.top = region.y / canvas.height * 100 + "%";
      overlay.style.width = region.width / canvas.width * 100 + "%";
      overlay.style.height = region.height / canvas.height * 100 + "%";
    }
    const label = document.getElementById(id + "RegionText");
    label.textContent = region ? window.I18n.t(scope.estimated && partial ? "region.estimated" : "region.compared", {
      ...region, maxX: region.x + region.width - 1, maxY: region.y + region.height - 1
    }) : "";
  }
}

function setComparisonScope(large = null, match = null) {
  const regions = [1, 2].map(number => {
    const canvas = document.getElementById("canvas" + number);
    return { x: 0, y: 0, width: canvas.width, height: canvas.height };
  });
  if (large) regions[large - 1] = { ...regions[2 - large], x: match.x, y: match.y };
  const scaled = Object.values(imageStates).some(state => state.info &&
    (state.info.originalWidth !== state.info.width || state.info.originalHeight !== state.info.height));
  comparisonScope = {
    regions, partial: Boolean(large), scaled, estimated: Boolean(match && matchConfidence(match.score) === "low"),
    key: large ? (scaled ? "scope.partialScaled" : "scope.partial") : (scaled ? "scope.fullScaled" : "scope.full")
  };
  renderScope();
}

// 通知・ハッシュ表示・位置合わせ・結果を、保持した状態から描き直す。
function renderNotice(canvasId) {
  const notice = imageStates[canvasId].notice;
  document.getElementById(canvasId + "Notice").textContent =
    notice ? window.I18n.t(notice.key, notice.params) : "";
}

function renderHashLabel(canvasId) {
  const state = imageStates[canvasId];
  const label = document.getElementById(canvasId + "Hash");
  if (!state.loaded) {
    label.textContent = "";
    label.title = "";
    return;
  }
  label.textContent = state.hash
    ? window.I18n.t("hash.prefix", { prefix: state.hash.slice(0, 16) })
    : window.I18n.t("hash.unavailable");
  label.title = state.hash || "";
}

function renderMatch() {
  document.getElementById("matchResult").textContent =
    matchState ? window.I18n.t("match.overlay", matchState.params) : "";
  document.getElementById("matchWarning").textContent =
    matchState && matchState.lowScore ? window.I18n.t("match.lowScore") : "";
}

// describeResult() が返した部品を、表示の直前に訳して1つの文にする。
function describeText(parts) {
  const params = { ...parts.summary.params };
  if (parts.summary.rate) {
    params.rate = window.I18n.t(parts.summary.rate.key, parts.summary.rate.params);
  }
  let text = window.I18n.t(parts.summary.key, params);
  if (parts.tolerance) text += window.I18n.t(parts.tolerance.key, parts.tolerance.params);
  if (parts.bbox) text += "\n" + window.I18n.t(parts.bbox.key, parts.bbox.params);
  return text;
}

function renderResult() {
  const diffCanvas = document.getElementById("diffCanvas");
  if (!resultState) {
    document.getElementById("diffRate").textContent = "";
    document.getElementById("hashResult").textContent = "";
    diffCanvas.setAttribute("aria-label", window.I18n.t("result.canvasAriaEmpty"));
    return;
  }
  document.getElementById("diffRate").textContent = describeText(resultState.parts);
  document.getElementById("hashResult").textContent = window.I18n.t(resultState.hash.key) +
    (resultState.hash.extraKey ? "\n" + window.I18n.t(resultState.hash.extraKey) : "");
  diffCanvas.setAttribute("aria-label",
    window.I18n.t("result.canvasAria", { count: formatCount(resultState.diffCount) }));
}

// 言語を切り替えたときは、表示中の文言だけを訳し直す。比較や位置合わせはやり直さない。
function renderTexts() {
  for (const canvasId of ["canvas1", "canvas2"]) {
    renderNotice(canvasId);
    renderHashLabel(canvasId);
    renderImageInfo(canvasId);
  }
  renderMatch();
  renderResult();
  renderScope();
  renderSampleStatus();
}

// ファイル選択処理の共通化（inputとドロップで同じ確認を行う）
async function handleFileSelect(file, canvasId, sampleJob = null) {
  if (!file || comparing) return;
  if (!sampleJob) invalidateSampleLoad();
  const inputId = canvasId === "canvas1" ? "image1" : "image2";
  clearImage(inputId, canvasId, true);
  if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
    window.UIController.showMessage("error.unsupportedType", true);
    return;
  }
  const state = emptyImageState();
  state.sampleJob = sampleJob;
  imageStates[canvasId] = state;
  const img = new Image();
  let objectUrl;

  const releaseUrl = () => {
    if (!objectUrl) return;
    URL.revokeObjectURL(objectUrl);
    if (objectUrls.get(canvasId) === objectUrl) objectUrls.delete(canvasId);
    objectUrl = null;
  };
  const failLoad = () => {
    releaseUrl();
    if (imageStates[canvasId] !== state) return;
    imageStates[canvasId] = emptyImageState();
    const canvas = document.getElementById(canvasId);
    canvas.width = 0;
    canvas.height = 0;
    canvas.hidden = true;
    renderHashLabel(canvasId);
    renderNotice(canvasId);
    renderImageInfo(canvasId);
    document.getElementById(canvasId + "Copy").disabled = true;
    window.UIController.showMessage("error.loadFailed", true);
    finishSampleImage(sampleJob, false);
  };

  img.onload = async () => {
    if (imageStates[canvasId] !== state) {
      releaseUrl();
      return;
    }
    const canvas = document.getElementById(canvasId);
    const MAX_SIZE = 4096;
    let width = img.width;
    let height = img.height;

    if (width > MAX_SIZE || height > MAX_SIZE) {
      const scale = Math.min(MAX_SIZE / width, MAX_SIZE / height);
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
      state.notice = {
        key: "notice.downscaled",
        params: {
          number: canvasId === "canvas1" ? 1 : 2,
          originalWidth: img.width, originalHeight: img.height, width, height
        }
      };
      renderNotice(canvasId);
    }

    try {
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("canvas unavailable");
      ctx.drawImage(img, 0, 0, width, height);
      canvas.hidden = false;
    } catch {
      failLoad();
      return;
    }
    releaseUrl();

    try {
      if (!globalThis.crypto?.subtle) throw new Error("digest unavailable");
      state.hash = toHex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    } catch {
      state.hash = null;
    }
    if (imageStates[canvasId] !== state) return;
    state.loaded = true;
    state.info = { name: file.name, originalWidth: img.width, originalHeight: img.height, width, height,
      sampleKey: sampleJob?.key || null };
    renderImageInfo(canvasId);
    renderHashLabel(canvasId);
    document.getElementById(canvasId + "Copy").disabled = !state.hash;
    finishSampleImage(sampleJob, true);
    // 別の画像欄で出た読込エラーを、この画像のハッシュ完了で消さない。
  };

  img.onerror = failLoad;
  try {
    objectUrl = URL.createObjectURL(file);
    objectUrls.set(canvasId, objectUrl);
    img.src = objectUrl;
  } catch {
    failLoad();
  }
}

function readCanvas(canvas) {
  try {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  } catch {
    window.UIController.showMessage("error.pixelsUnreadable", true);
    return null;
  }
}

function setComparing(value) {
  const cancel = document.getElementById("cancelCompare");
  const restoreFocus = !value && document.activeElement === cancel;
  comparing = value;
  for (const id of ["compareButton", "image1", "image2", "clear1", "clear2", "tolerance", "sampleSelect", "loadSample"]) {
    document.getElementById(id).disabled = value;
  }
  document.getElementById("saveDiff").disabled = value || !lastComparison;
  cancel.hidden = !value;
  if (restoreFocus) document.getElementById("compareButton").focus();
}

function cancelComparison() {
  if (!activeComparison) return;
  activeComparison = null;
  resetResult();
  setComparing(false);
  window.UIController.showMessage("status.cancelled");
  document.getElementById("compareButton").focus();
}

async function yieldForPaint() {
  // 次の描画まで待ち、進捗が画面へ反映されてから次段を計算する。
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
}

async function finishMatchSteps(steps, job) {
  let started = performance.now();
  while (activeComparison === job) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - started >= 12) {
      await new Promise(requestAnimationFrame);
      started = performance.now();
    }
  }
  return null;
}

// 重複領域の検出と比較
async function compareImagesWithOverlap() {
  if (comparing) return;
  resetResult();
  if (!imageStates.canvas1.loaded || !imageStates.canvas2.loaded) {
    window.UIController.showMessage("error.needBothImages", true);
    return;
  }
  const canvas1 = document.getElementById("canvas1");
  const canvas2 = document.getElementById("canvas2");
  const choice = chooseLargeSmall(canvas1.width, canvas1.height, canvas2.width, canvas2.height);
  if (choice.error) {
    window.UIController.showMessage("error.noContainment", true);
    return;
  }
  const job = {};
  activeComparison = job;
  setComparing(true);
  try {
    if (choice.same) {
      compareImagesSameSize(canvas1, canvas2);
      return;
    }
    window.UIController.showMessage("status.preparing");
    await yieldForPaint();
    if (activeComparison !== job) return;
    const largeCanvas = choice.large === 1 ? canvas1 : canvas2;
    const smallCanvas = choice.large === 1 ? canvas2 : canvas1;
    const large = readCanvas(largeCanvas), small = readCanvas(smallCanvas);
    if (!large || !small) return;
    const L = toLuma(large), S = toLuma(small);
    if (isFlat(S)) {
      showUnmatchable();
      return;
    }
    const levels = buildLevels(L, largeCanvas.width, largeCanvas.height, S, smallCanvas.width, smallCanvas.height);
    let candidates;
    for (let i = 0; i < levels.length; i++) {
      window.UIController.showMessage("status.aligning", false, { step: i + 1, total: levels.length });
      await yieldForPaint();
      if (activeComparison !== job) return;
      const steps = i === 0 ? searchCoarsestSteps(levels[i]) : refineLevelSteps(levels[i], candidates);
      candidates = await finishMatchSteps(steps, job);
      if (activeComparison !== job) return;
    }
    const match = candidates[0];
    if (match.score === 0) {
      showUnmatchable();
      return;
    }
    const width = smallCanvas.width, height = smallCanvas.height;
    lastComparison = {
      a: cropRegion(large, largeCanvas.width, match.x, match.y, width, height),
      b: small, width, height
    };
    matchState = {
      params: {
        large: choice.large, small: 3 - choice.large,
        x: match.x, y: match.y, score: match.score.toFixed(4)
      },
      lowScore: matchConfidence(match.score) === "low"
    };
    setComparisonScope(choice.large, match);
    renderMatch();
    renderComparison();
  } catch {
    if (activeComparison === job) {
      resetResult();
      window.UIController.showMessage("error.compareFailed", true);
    }
  } finally {
    if (activeComparison === job) {
      activeComparison = null;
      setComparing(false);
    }
  }
}

function showUnmatchable() {
  window.UIController.showMessage("error.unmatchable", true);
}

// 同じサイズでも異サイズと同じRGBAの物差しを使う。
function compareImagesSameSize(canvas1, canvas2) {
  const a = readCanvas(canvas1), b = readCanvas(canvas2);
  if (!a || !b) return;
  lastComparison = { a, b, width: canvas1.width, height: canvas1.height };
  setComparisonScope();
  renderComparison();
}

function renderComparison() {
  if (!lastComparison) return;
  // 許容差の変更時は compareImagesWithOverlap の外からも呼ばれる。
  try {
    drawComparison();
  } catch {
    resetResult();
    window.UIController.showMessage("error.compareFailed", true);
  }
}

function drawComparison() {
  const { a, b, width, height } = lastComparison;
  const tolerance = Number(document.getElementById("tolerance").value);
  const result = comparePixels(a, b, width, height, tolerance);
  const diffCanvas = document.getElementById("diffCanvas");
  diffCanvas.width = width;
  diffCanvas.height = height;
  diffCanvas.hidden = false;
  const diffCtx = diffCanvas.getContext("2d", { willReadFrequently: true });
  const diff = diffCtx.createImageData(width, height);
  for (let i = 0, pixel = 0; i < a.length; i += 4, pixel++) {
    const gray = (a[i] + a[i + 1] + a[i + 2]) / 3;
    const value = Math.round((gray + 255) / 2);
    diff.data[i] = result.mask[pixel] ? 255 : value;
    diff.data[i + 1] = result.mask[pixel] ? 0 : value;
    diff.data[i + 2] = result.mask[pixel] ? 0 : value;
    diff.data[i + 3] = 255;
  }
  diffCtx.putImageData(diff, 0, 0);
  if (result.bbox) {
    const box = result.bbox;
    diffCtx.strokeStyle = "rgb(0,90,255)";
    diffCtx.lineWidth = 2;
    diffCtx.strokeRect(box.minX - 3, box.minY - 3, box.width + 6, box.height + 6);
  }
  const { hash: hash1 } = imageStates.canvas1, { hash: hash2 } = imageStates.canvas2;
  const hashMessage = { key: "hash.unavailable", extraKey: null };
  if (hash1 && hash2) {
    hashMessage.key = hash1 === hash2 ? "hash.same" : "hash.different";
    if (hash1 !== hash2 && result.diffCount === 0) {
      if (comparisonScope.partial || comparisonScope.scaled) {
        hashMessage.extraKey = tolerance === 0 ? "hash.scopedEqual" : "hash.scopedTolerance";
      } else {
        hashMessage.extraKey = tolerance === 0 ? "hash.metaOnly" : "hash.metaOnlyTolerance";
      }
    }
  }
  resultState = {
    parts: describeResult({ ...result, tolerance }),
    diffCount: result.diffCount,
    hash: hashMessage
  };
  renderResult();
  document.getElementById("saveDiff").disabled = false;
  window.UIController.showMessage(null);
}

function resetResult() {
  lastComparison = null;
  matchState = null;
  resultState = null;
  comparisonScope = null;
  renderMatch();
  renderResult();
  renderScope();
  const canvas = document.getElementById("diffCanvas");
  canvas.width = 0;
  canvas.height = 0;
  canvas.hidden = true;
  document.getElementById("saveDiff").disabled = true;
}

// メインの比較関数
function compareImages() {
  return compareImagesWithOverlap();
}

// 差分画像の保存。生成したURLはクリック後に解放する。
function saveDiff() {
  if (!lastComparison || comparing) return;
  const result = resultState;
  const revision = window.UIController.messageRevision;
  const attempt = ++saveAttempt;
  const current = () => resultState === result && window.UIController.messageRevision === revision && saveAttempt === attempt;
  const failSave = () => {
    if (current()) window.UIController.showMessage("error.saveFailed", true);
  };
  const saveBlob = blob => {
    if (!blob) {
      failSave();
      return;
    }
    const date = new Date();
    const pad = value => String(value).padStart(2, "0");
    const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
      `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    // toBlobのコールバックは呼び出し元のtryを抜けてから実行される。
    let url, link;
    try {
      url = URL.createObjectURL(blob);
      link = document.createElement("a");
      link.href = url;
      link.download = `imagediffsec_diff_${stamp}.png`;
      document.body.append(link);
      link.click();
      if (current()) window.UIController.showMessage(null);
    } catch {
      failSave();
    } finally {
      link?.remove();
      if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };
  try {
    // toBlob は呼び出し時の画像を保存する。後からクリアしても保存要求は維持する。
    document.getElementById("diffCanvas").toBlob(saveBlob, "image/png");
  } catch {
    failSave();
  }
}

async function copyHash(canvasId) {
  const state = imageStates[canvasId];
  const hash = state.hash;
  if (!hash) return;
  const revision = window.UIController.messageRevision;
  const attempt = ++copyAttempt;
  const current = () => imageStates[canvasId] === state && copyAttempt === attempt &&
    window.UIController.messageRevision === revision;
  try {
    await navigator.clipboard.writeText(hash);
    if (current()) window.UIController.showMessage("notice.copied");
  } catch {
    if (current()) window.UIController.showMessage("error.copyFailed", true);
  }
}

// 画像クリア処理
function clearImage(inputId, canvasId, keepSampleJob = false) {
  if (comparing) return;
  if (!keepSampleJob) invalidateSampleLoad();
  imageStates[canvasId] = emptyImageState();
  const input = document.getElementById(inputId);
  input.value = "";
  const canvas = document.getElementById(canvasId);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  canvas.width = 0;
  canvas.height = 0;
  canvas.hidden = true;
  renderHashLabel(canvasId);
  renderNotice(canvasId);
  renderImageInfo(canvasId);
  document.getElementById(canvasId + "Copy").disabled = true;

  // メモリ解放
  if (objectUrls.has(canvasId)) {
    URL.revokeObjectURL(objectUrls.get(canvasId));
    objectUrls.delete(canvasId);
  }

  resetResult();
  window.UIController.showMessage(null);
}

// メモリ解放用のクリーンアップ関数
function cleanupObjectUrls() {
  objectUrls.forEach((url) => {
    URL.revokeObjectURL(url);
  });
  objectUrls.clear();
}

// エクスポート（グローバルスコープに公開）
window.ImageProcessor = {
  handleFileSelect,
  loadSample,
  compareImages,
  cancelComparison,
  clearImage,
  cleanupObjectUrls,
  renderComparison,
  renderTexts,
  saveDiff,
  copyHash
};
