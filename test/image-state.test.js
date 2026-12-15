const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function app() {
  const elements = new Map(), images = [], urls = new Set(), downloads = [];
  let nextUrl = 0;
  const element = id => {
    if (!elements.has(id)) {
      const node = { value: "0", width: 2, height: 2, hidden: false, disabled: false, textContent: "", title: "",
        style: {}, classList: { toggle() {} }, focus() { sandbox.document.activeElement = node; } };
      const context = {
        clearRect() {}, drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(node.width * node.height * 4) }),
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData() {}, strokeRect() {}
      };
      node.getContext = () => context;
      node.setAttribute = (name, value) => { node[name] = value; };
      node.toBlob = callback => callback({ png: true });
      elements.set(id, node);
    }
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, body: { append() {} }, createElement() {
      const link = { remove() {}, click() { downloads.push(link); } };
      return link;
    } },
    navigator: { clipboard: { writeText: async () => {} } },
    crypto: { subtle: { digest: async () => new Uint8Array(32).buffer } },
    Image: class { constructor() { this.width = 2; this.height = 2; images.push(this); } },
    URL: {
      createObjectURL() { const url = "blob:" + ++nextUrl; urls.add(url); return url; },
      revokeObjectURL(url) { urls.delete(url); }
    },
    setTimeout: callback => callback(),
    requestAnimationFrame: callback => callback(),
    Uint8ClampedArray, Uint8Array, Date, performance, File, atob
  };
  sandbox.window = sandbox;
  sandbox.I18n = { t: key => key };
  const context = vm.createContext(sandbox);
  for (const file of ["js/core/hash.js", "js/core/pixel-diff.js", "js/core/template-match.js",
    "js/sample-data.js", "js/ui-controller.js", "js/image-processor.js"]) {
    vm.runInContext(readFileSync(join(__dirname, "..", file), "utf8"), context, { filename: file });
  }
  const file = { name: "fixture.png", type: "image/png", arrayBuffer: async () => new ArrayBuffer(1) };
  const load = async (canvas = "canvas1", width = 2, height = 2) => {
    await sandbox.ImageProcessor.handleFileSelect(file, canvas);
    const image = images.at(-1);
    image.width = width; image.height = height;
    await image.onload();
  };
  return { ...sandbox, element, images, urls, downloads, file, load,
    state: code => vm.runInContext(code, context) };
}

for (const [width, height, expected] of [[4097, 1, [4096, 1]], [1, 4097, [1, 4096]]]) {
  test(`細長い ${width}×${height} 画像でも縮小後は両辺1画素以上`, async () => {
    const a = app();
    await a.load("canvas1", width, height);
    assert.deepEqual([a.element("canvas1").width, a.element("canvas1").height], expected);
    assert.equal(a.state("imageStates.canvas1.loaded"), true);
    assert.equal(a.urls.size, 0);
  });
}

test("一方のハッシュ完了は他方の読込エラーを消さない", async () => {
  const a = app(), hash = deferred();
  a.crypto.subtle.digest = () => hash.promise;
  await a.ImageProcessor.handleFileSelect(a.file, "canvas1");
  const pending = a.images.at(-1).onload();
  await a.ImageProcessor.handleFileSelect(a.file, "canvas2");
  a.images.at(-1).onerror();
  assert.equal(a.element("errorMessage").textContent, "error.loadFailed");
  hash.resolve(new Uint8Array(32).buffer);
  await pending;
  assert.equal(a.element("errorMessage").textContent, "error.loadFailed");
  assert.equal(a.state("imageStates.canvas1.loaded"), true);
  assert.equal(a.state("imageStates.canvas2.loaded"), false);
});

test("再選択した同じ画像欄に古いハッシュ完了を戻さない", async () => {
  const a = app(), hash = deferred();
  a.crypto.subtle.digest = () => hash.promise;
  await a.ImageProcessor.handleFileSelect(a.file, "canvas1");
  const pending = a.images.at(-1).onload();
  await a.ImageProcessor.handleFileSelect({ type: "image/svg+xml" }, "canvas1");
  hash.resolve(new Uint8Array(32).buffer);
  await pending;
  assert.equal(a.state("imageStates.canvas1.loaded"), false);
  assert.equal(a.element("errorMessage").textContent, "error.unsupportedType");
  assert.equal(a.element("canvas1Hash").textContent, "");
});

test("描画例外を読込エラーにし、URLを解放して再選択で復帰できる", async () => {
  const a = app(), context = a.element("canvas1").getContext();
  context.drawImage = () => { throw new Error("allocation failed"); };
  await assert.doesNotReject(a.load());
  assert.equal(a.state("imageStates.canvas1.loaded"), false);
  assert.equal(a.element("canvas1").hidden, true);
  assert.equal(a.element("errorMessage").textContent, "error.loadFailed");
  assert.equal(a.urls.size, 0);
  context.drawImage = () => {};
  await a.load();
  assert.equal(a.state("imageStates.canvas1.loaded"), true);
  assert.equal(a.element("errorMessage").textContent, "");
});

test("Canvas context を取得できない場合も読込エラーとして復帰可能にする", async () => {
  const a = app(), canvas = a.element("canvas1"), getContext = canvas.getContext;
  canvas.getContext = () => null;
  await assert.doesNotReject(a.load());
  assert.equal(a.state("imageStates.canvas1.loaded"), false);
  assert.equal(a.element("errorMessage").textContent, "error.loadFailed");
  assert.equal(a.urls.size, 0);
  canvas.getContext = getContext;
  await a.load();
  assert.equal(a.state("imageStates.canvas1.loaded"), true);
});

for (const rejected of [false, true]) {
  test(`クリア後に古いコピーの${rejected ? "失敗" : "成功"}通知を戻さない`, async () => {
    const a = app(), copy = deferred();
    await a.load();
    a.navigator.clipboard.writeText = () => copy.promise;
    const pending = a.ImageProcessor.copyHash("canvas1");
    a.ImageProcessor.clearImage("image1", "canvas1");
    if (rejected) copy.reject(new Error("denied")); else copy.resolve();
    await pending;
    assert.equal(a.element("statusMessage").textContent, "");
    assert.equal(a.element("errorMessage").textContent, "");
  });
}

test("コピー待ち中の新しい通知を古い完了が上書きしない", async () => {
  const a = app(), copy = deferred();
  await a.load();
  a.navigator.clipboard.writeText = () => copy.promise;
  const pending = a.ImageProcessor.copyHash("canvas1");
  a.UIController.showMessage("error.needBothImages", true);
  copy.resolve();
  await pending;
  assert.equal(a.element("errorMessage").textContent, "error.needBothImages");
});

test("重なるコピーでは最後に押した操作の結果を表示する", async () => {
  const a = app(), first = deferred(), second = deferred();
  await a.load();
  let count = 0;
  a.navigator.clipboard.writeText = () => (++count === 1 ? first.promise : second.promise);
  const old = a.ImageProcessor.copyHash("canvas1"), latest = a.ImageProcessor.copyHash("canvas1");
  first.resolve();
  await old;
  assert.equal(a.element("statusMessage").textContent, "");
  second.reject(new Error("denied"));
  await latest;
  assert.equal(a.element("errorMessage").textContent, "error.copyFailed");
});

test("現在のコピーの成功と失敗は表示する", async () => {
  const a = app();
  await a.load();
  await a.ImageProcessor.copyHash("canvas1");
  assert.equal(a.element("statusMessage").textContent, "notice.copied");
  a.navigator.clipboard.writeText = async () => { throw new Error("denied"); };
  await a.ImageProcessor.copyHash("canvas1");
  assert.equal(a.element("errorMessage").textContent, "error.copyFailed");
});

test("PNG生成の同期例外を画面通知にし、再保存で復帰する", async () => {
  const a = app();
  await a.load("canvas1"); await a.load("canvas2");
  await a.ImageProcessor.compareImages();
  a.element("diffCanvas").toBlob = () => { throw new Error("encode failed"); };
  assert.doesNotThrow(() => a.ImageProcessor.saveDiff());
  assert.equal(a.element("errorMessage").textContent, "error.saveFailed");
  a.element("diffCanvas").toBlob = callback => callback({ png: true });
  a.ImageProcessor.saveDiff();
  assert.equal(a.downloads.length, 1);
  assert.equal(a.urls.size, 0);
  assert.equal(a.element("errorMessage").textContent, "");
});

test("画像の一時URLを作れない場合も選び直せる", async () => {
  const a = app(), create = a.URL.createObjectURL;
  a.URL.createObjectURL = () => { throw new Error("allocation failed"); };
  await assert.doesNotReject(a.ImageProcessor.handleFileSelect(a.file, "canvas1"));
  assert.equal(a.element("errorMessage").textContent, "error.loadFailed");
  assert.equal(a.element("canvas1").hidden, true);
  a.URL.createObjectURL = create;
  await a.load();
  assert.equal(a.state("imageStates.canvas1.loaded"), true);
  assert.equal(a.element("errorMessage").textContent, "");
});

test("許容差の再描画で失敗したら前の結果と保存を無効にし、再比較できる", async () => {
  const a = app();
  await a.load("canvas1"); await a.load("canvas2");
  await a.ImageProcessor.compareImages();
  const ctx = a.element("diffCanvas").getContext(), create = ctx.createImageData;
  assert.ok(a.element("diffRate").textContent);
  ctx.createImageData = () => { throw new Error("allocation failed"); };
  a.element("tolerance").value = "12";
  assert.doesNotThrow(() => a.ImageProcessor.renderComparison());
  a.ImageProcessor.renderTexts();
  for (const id of ["diffRate", "hashResult", "comparisonScope", "canvas1RegionText"]) {
    assert.equal(a.element(id).textContent, "");
  }
  assert.equal(a.element("diffCanvas").hidden, true);
  assert.equal(a.element("saveDiff").disabled, true);
  assert.equal(a.element("errorMessage").textContent, "error.compareFailed");
  a.ImageProcessor.saveDiff();
  assert.equal(a.downloads.length, 0);
  ctx.createImageData = create;
  await a.ImageProcessor.compareImages();
  assert.match(a.element("diffRate").textContent, /diff.tolerance/);
  assert.equal(a.element("saveDiff").disabled, false);
  assert.equal(a.element("errorMessage").textContent, "");
});

test("非同期のPNGダウンロード開始に失敗してもリンクとURLを解放し、再保存できる", async () => {
  const a = app();
  await a.load("canvas1"); await a.load("canvas2");
  await a.ImageProcessor.compareImages();
  let finish, removed = false;
  const create = a.document.createElement;
  a.element("diffCanvas").toBlob = callback => { finish = callback; };
  a.document.createElement = () => ({
    click() { throw new Error("download failed"); },
    remove() { removed = true; }
  });
  a.ImageProcessor.saveDiff();
  assert.doesNotThrow(() => finish({ png: true }));
  assert.ok(removed);
  assert.equal(a.urls.size, 0);
  assert.equal(a.element("errorMessage").textContent, "error.saveFailed");
  a.document.createElement = create;
  a.ImageProcessor.saveDiff();
  finish({ png: true });
  assert.equal(a.downloads.length, 1);
  assert.equal(a.element("errorMessage").textContent, "");
});

test("古いPNG生成の失敗は変更後の結果に通知しない", async () => {
  const a = app();
  await a.load("canvas1"); await a.load("canvas2");
  await a.ImageProcessor.compareImages();
  let finish;
  a.element("diffCanvas").toBlob = callback => { finish = callback; };
  a.ImageProcessor.saveDiff();
  a.element("tolerance").value = "5";
  a.ImageProcessor.renderComparison();
  finish(null);
  assert.equal(a.element("errorMessage").textContent, "");
});

test("PNG保存要求はクリアしてもクリック時のスナップショットを保存する", async () => {
  const a = app();
  await a.load("canvas1"); await a.load("canvas2");
  await a.ImageProcessor.compareImages();
  let finish;
  a.element("diffCanvas").toBlob = callback => { finish = callback; };
  a.ImageProcessor.saveDiff();
  a.ImageProcessor.clearImage("image1", "canvas1");
  finish({ png: true });
  assert.equal(a.downloads.length, 1);
  assert.equal(a.urls.size, 0);
});

test("ファイル名の方向制御・不可視文字を可視化し、元寸法と比較用寸法を保持する", async () => {
  const a = app();
  a.file.name = '<img>旅行\u202Egpj\u200B\u000A.png';
  await a.load("canvas1", 4097, 1);
  assert.equal(a.element("canvas1Name").textContent, "<img>旅行[RLO U+202E]gpj[ZWSP U+200B][LF U+000A].png");
  const info = JSON.parse(a.state("JSON.stringify(imageStates.canvas1.info)"));
  assert.deepEqual([info.originalWidth, info.originalHeight, info.width, info.height], [4097, 1, 4096, 1]);
  assert.equal(a.element("canvas1Info").hidden, false);
  a.ImageProcessor.clearImage("image1", "canvas1");
  assert.equal(a.element("canvas1Info").hidden, true);
  assert.equal(a.element("canvas1Name").textContent, "");
});

for (const scaled of [false, true]) {
  test(`全体比較の範囲と${scaled ? "縮小後" : "原寸"}の一致説明を区別する`, async () => {
    const a = app();
    await a.load("canvas1", scaled ? 4097 : 4, 1);
    await a.load("canvas2", scaled ? 4096 : 4, 1);
    a.state('imageStates.canvas2.hash = "different"');
    await a.ImageProcessor.compareImages();
    assert.equal(a.element("comparisonScope").textContent, scaled ? "scope.fullScaled" : "scope.full");
    assert.equal(a.element("canvas1Region").hidden, true);
    assert.equal(a.state("resultState.hash.extraKey"), scaled ? "hash.scopedEqual" : "hash.metaOnly");
    a.element("tolerance").value = "5";
    a.ImageProcessor.renderComparison();
    assert.equal(a.state("resultState.hash.extraKey"), scaled ? "hash.scopedTolerance" : "hash.metaOnlyTolerance");
  });
}

async function prepareCrop(a, largeNumber = 1) {
  await a.load("canvas" + largeNumber, 8, 6);
  await a.load("canvas" + (3 - largeNumber), 4, 3);
  const large = new Uint8ClampedArray(8 * 6 * 4), small = new Uint8ClampedArray(4 * 3 * 4);
  let seed = 123;
  for (let i = 0; i < large.length; i += 4) {
    seed = Math.imul(seed, 1664525) + 1013904223 | 0;
    large[i] = large[i + 1] = large[i + 2] = seed >>> 24;
    large[i + 3] = 255;
  }
  for (let y = 0; y < 3; y++) small.set(large.subarray(((y + 3) * 8 + 4) * 4, ((y + 3) * 8 + 8) * 4), y * 16);
  for (const [number, data] of [[largeNumber, large], [3 - largeNumber, small]]) {
    const ctx = a.element("canvas" + number).getContext();
    ctx.getImageData = () => ({ data });
    ctx.strokeRect = ctx.putImageData = ctx.drawImage = () => { throw new Error("source pixels must not be changed"); };
  }
  return { large, small };
}

for (const largeNumber of [1, 2]) {
  test(`画像${largeNumber}の右下端の切り出しを、元画素に描かず正しい割合の枠で示す`, async () => {
    const a = app();
    const { large, small } = await prepareCrop(a, largeNumber);
    const before = [large.slice(), small.slice()];
    await a.ImageProcessor.compareImages();
    const scope = JSON.parse(a.state("JSON.stringify(comparisonScope)"));
    assert.deepEqual(scope.regions[largeNumber - 1], { x: 4, y: 3, width: 4, height: 3 });
    assert.deepEqual(scope.regions[2 - largeNumber], { x: 0, y: 0, width: 4, height: 3 });
    const overlay = a.element("canvas" + largeNumber + "Region");
    assert.equal(overlay.hidden, false);
    assert.deepEqual(overlay.style, { left: "50%", top: "50%", width: "50%", height: "50%" });
    assert.equal(a.element("canvas" + (3 - largeNumber) + "Region").hidden, true);
    assert.equal(scope.estimated, false);
    assert.equal(a.state("resultState.diffCount"), 0);
    assert.deepEqual([large, small], before);
    a.ImageProcessor.clearImage("image1", "canvas1");
    assert.equal(overlay.hidden, true);
    assert.equal(a.element("comparisonScope").textContent, "");
  });
}

test("低スコアでも小さい画像の全体を推定とは呼ばず、探索した大画像の領域だけに付ける", async () => {
  const a = app();
  await prepareCrop(a, 2);
  a.state('matchConfidence = () => "low"');
  await a.ImageProcessor.compareImages();
  assert.equal(a.element("canvas1RegionText").textContent, "region.compared");
  assert.equal(a.element("canvas2RegionText").textContent, "region.estimated");
  assert.equal(a.element("matchWarning").textContent, "match.lowScore");
});

for (const rejects of [false, true]) {
  test(`中止後の旧${rejects ? "失敗" : "完了"}は再比較中の状態と通知を上書きしない`, async () => {
    const a = app();
    await prepareCrop(a);
    a.state("globalThis.waits = []; yieldForPaint = () => new Promise((resolve, reject) => waits.push({resolve, reject}))");
    const old = a.ImageProcessor.compareImages();
    assert.equal(a.element("cancelCompare").hidden, false);
    a.ImageProcessor.cancelComparison();
    assert.equal(a.element("compareButton").disabled, false);
    assert.equal(a.document.activeElement, a.element("compareButton"));
    assert.equal(a.element("statusMessage").textContent, "status.cancelled");
    const latest = a.ImageProcessor.compareImages();
    a.state(rejects ? 'waits[0].reject(new Error("old failed"))' : "waits[0].resolve()");
    await old;
    assert.equal(a.element("compareButton").disabled, true);
    assert.equal(a.element("image1").disabled, true);
    assert.equal(a.element("cancelCompare").hidden, false);
    assert.equal(a.element("statusMessage").textContent, "status.preparing");
    assert.equal(a.element("errorMessage").textContent, "");
    a.state("yieldForPaint = async () => {}; waits[1].resolve()");
    await latest;
    assert.equal(a.element("compareButton").disabled, false);
    assert.equal(a.element("cancelCompare").hidden, true);
    assert.equal(a.state("resultState.diffCount"), 0);
  });
}

test("中止後にクリア・再選択でき、古い結果は新しい画像に戻らない", async () => {
  const a = app();
  await prepareCrop(a);
  a.state("globalThis.resume = null; yieldForPaint = () => new Promise(resolve => { resume = resolve; })");
  const old = a.ImageProcessor.compareImages();
  a.ImageProcessor.cancelComparison();
  a.ImageProcessor.clearImage("image1", "canvas1");
  a.element("canvas1").getContext().drawImage = () => {};
  await a.load("canvas1", 4, 3);
  a.state("resume()");
  await old;
  assert.equal(a.state("imageStates.canvas1.loaded"), true);
  assert.equal(a.state("lastComparison"), null);
  assert.equal(a.element("canvas1Region").hidden, true);
  assert.equal(a.element("errorMessage").textContent, "");
});

test("サンプルは両方の旧画像と結果を先に消し、2枚の完了後も自動比較しない", async () => {
  const a = app();
  await a.load("canvas1"); await a.load("canvas2");
  await a.ImageProcessor.compareImages();
  a.ImageProcessor.loadSample("document");
  const [first, second] = a.images.slice(-2);
  assert.equal(a.state("imageStates.canvas1.loaded || imageStates.canvas2.loaded"), false);
  assert.equal(a.state("lastComparison"), null);
  assert.equal(a.element("saveDiff").disabled, true);
  assert.equal(a.element("sampleStatus").textContent, "sample.loading");
  await second.onload();
  assert.equal(a.state("sampleLoad.loaded"), 1);
  assert.equal(a.element("sampleStatus").textContent, "sample.loading");
  await first.onload();
  assert.equal(a.element("sampleStatus").textContent, "sample.ready");
  assert.equal(a.element("canvas1Name").textContent, "doc_original.png");
  assert.equal(a.element("canvas2Name").textContent, "doc_edited.png");
  assert.equal(a.element("canvas1Source").textContent, "sample.source");
  assert.equal(a.state("lastComparison"), null);
  assert.equal(a.urls.size, 0);
});

test("片側のサンプル読込失敗は近くに通知し、他方の完了で成功表示へ戻さない", async () => {
  const a = app();
  a.ImageProcessor.loadSample("qr");
  const [first, second] = a.images.slice(-2);
  first.onerror();
  await second.onload();
  assert.equal(a.element("sampleError").textContent, "sample.failed");
  assert.equal(a.element("sampleStatus").textContent, "");
  assert.equal(a.state("imageStates.canvas1.loaded"), false);
  assert.equal(a.state("imageStates.canvas2.loaded"), true);
  a.ImageProcessor.loadSample("flyer");
  await a.images.at(-1).onload(); await a.images.at(-2).onload();
  assert.equal(a.element("sampleError").textContent, "");
  assert.equal(a.element("sampleStatus").textContent, "sample.ready");
  assert.equal(a.element("canvas1Name").textContent, "flyer_before.png");
  assert.equal(a.urls.size, 0);
});

test("サンプルを連続で読み込んでも古いonloadとonerrorは新しいペアを変更しない", async () => {
  const a = app();
  a.ImageProcessor.loadSample("document");
  const old = a.images.slice(-2);
  a.ImageProcessor.loadSample("qr");
  await a.images.at(-2).onload(); await a.images.at(-1).onload();
  await old[0].onload(); old[1].onerror();
  assert.equal(a.element("canvas1Name").textContent, "qr_legit.png");
  assert.equal(a.element("canvas2Name").textContent, "qr_fake.png");
  assert.equal(a.element("sampleStatus").textContent, "sample.ready");
  assert.equal(a.element("sampleError").textContent, "");
  assert.equal(a.element("errorMessage").textContent, "");
  assert.equal(a.urls.size, 0);
});

for (const action of ["clear", "select"]) {
  for (const rejected of [false, true]) {
    test(`サンプルの遅いhash${rejected ? "失敗" : "完了"}は${action}後の状態に戻らない`, async () => {
      const a = app(), hash = deferred();
      a.crypto.subtle.digest = () => hash.promise;
      a.ImageProcessor.loadSample("document");
      const [first, second] = a.images.slice(-2);
      const pending = first.onload();
      a.crypto.subtle.digest = async () => new Uint8Array(32).buffer;
      if (action === "clear") a.ImageProcessor.clearImage("image1", "canvas1");
      else await a.load("canvas1");
      if (rejected) hash.reject(new Error("late digest failure")); else hash.resolve(new Uint8Array(32).buffer);
      await pending; await second.onload();
      assert.equal(a.state("sampleLoad"), null);
      assert.equal(a.element("sampleStatus").textContent, "");
      assert.equal(a.element("sampleError").textContent, "");
      assert.equal(a.element("canvas1Name").textContent, action === "select" ? "fixture.png" : "");
      assert.equal(a.element("canvas1Source").textContent, "");
      assert.equal(a.state("imageStates.canvas2.loaded"), false);
      assert.equal(a.urls.size, 0);
    });
  }
}

test("比較中はサンプル入口とAPIを止め、中止直後には読み込める", async () => {
  const a = app();
  await prepareCrop(a);
  a.state("globalThis.resume = null; yieldForPaint = () => new Promise(resolve => { resume = resolve; })");
  const pending = a.ImageProcessor.compareImages();
  assert.equal(a.element("loadSample").disabled, true);
  assert.equal(a.element("sampleSelect").disabled, true);
  const count = a.images.length;
  a.ImageProcessor.loadSample("qr");
  assert.equal(a.images.length, count);
  a.ImageProcessor.cancelComparison();
  assert.equal(a.element("loadSample").disabled, false);
  a.ImageProcessor.loadSample("qr");
  assert.equal(a.images.length, count + 2);
  a.state("resume()");
  await pending;
  assert.equal(a.element("sampleStatus").textContent, "sample.loading");
  assert.equal(a.state("lastComparison"), null);
});

for (const unavailable of ["missing", "rejected"]) {
  test(`SHA-256が${unavailable}でもサンプル2枚の読込は完了し、画素を比較できる`, async () => {
    const a = app();
    if (unavailable === "missing") a.crypto.subtle = undefined;
    else a.crypto.subtle.digest = async () => { throw new Error("digest unavailable"); };
    a.ImageProcessor.loadSample("document");
    await a.images.at(-2).onload(); await a.images.at(-1).onload();
    assert.equal(a.element("sampleStatus").textContent, "sample.ready");
    assert.equal(a.state("imageStates.canvas1.loaded && imageStates.canvas2.loaded"), true);
    assert.equal(a.state("imageStates.canvas1.hash || imageStates.canvas2.hash"), null);
    assert.equal(a.element("canvas1Copy").disabled, true);
    await a.ImageProcessor.compareImages();
    assert.equal(a.state("resultState.diffCount"), 0);
    assert.equal(a.urls.size, 0);
  });
}
