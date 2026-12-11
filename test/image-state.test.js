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
      const node = { value: "0", width: 2, height: 2, hidden: false, disabled: false, textContent: "", title: "" };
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
    Uint8ClampedArray, Uint8Array, Date
  };
  sandbox.window = sandbox;
  sandbox.I18n = { t: key => key };
  const context = vm.createContext(sandbox);
  for (const file of ["js/core/hash.js", "js/core/pixel-diff.js", "js/core/template-match.js",
    "js/ui-controller.js", "js/image-processor.js"]) {
    vm.runInContext(readFileSync(join(__dirname, "..", file), "utf8"), context, { filename: file });
  }
  const file = { type: "image/png", arrayBuffer: async () => new ArrayBuffer(1) };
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
