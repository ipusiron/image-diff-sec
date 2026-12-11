const test = require("node:test");
const assert = require("node:assert/strict");
const match = require("../js/core/template-match");
const { comparePixels, cropRegion } = require("../js/core/pixel-diff");
const { doc, photo, noise, synth, tamper } = require("./support/patterns");

test("B-2: 包含関係6例", () => {
  const cases = [
    [[400, 300, 200, 150], { large: 1 }], [[200, 150, 400, 300], { large: 2 }],
    [[400, 300, 400, 300], { same: true }], [[400, 100, 100, 400], { error: "no-containment" }],
    [[400, 300, 400, 150], { large: 1 }], [[300, 300, 400, 300], { large: 2 }]
  ];
  for (const [args, expected] of cases) assert.deepEqual(match.chooseLargeSmall(...args), expected);
});

const cases = [
  ["周期1", doc, 400, 300, 37, 41, 200, 150, null, 0, "1.0000"],
  ["周期2", doc, 400, 300, 40, 28, 200, 150, null, 0, "1.0000"],
  ["写真", photo, 400, 300, 37, 41, 200, 150, null, 0, "1.0000"],
  ["赤", photo, 400, 300, 37, 41, 200, 150, "red", 211, "0.9971"],
  ["黄ばみ", photo, 400, 300, 37, 41, 200, 150, "yellow", 2466, "0.9929"],
  ["ノイズ", noise, 400, 400, 123, 77, 200, 200, null, 0, "1.0000"],
  ["100万画素", photo, 1000, 1000, 123, 321, 500, 500, null, 0, "1.0000"]
];
for (const [name, pattern, W, H, x, y, w, h, change, count, score] of cases) {
  test("B-5: " + name, () => {
    const large = synth(W, H, pattern);
    const small = synth(w, h, (dx, dy) => tamper(dx, dy, pattern(dx + x, dy + y), change));
    const L = match.toLuma(large), S = match.toLuma(small);
    const savedL = L.slice(), savedS = S.slice();
    const result = match.findBestMatch(L, W, H, S, w, h);
    if (pattern !== doc) assert.deepEqual([result.x, result.y], [x, y]);
    else assert.ok(result.score >= 0.999999);
    assert.equal(result.score.toFixed(4), score);
    assert.equal(comparePixels(cropRegion(large, W, result.x, result.y, w, h), small, w, h).diffCount, count);
    assert.deepEqual(L, savedL);
    assert.deepEqual(S, savedS);
  });
}

test("段階API、単色、縮小率、端数と信頼度", () => {
  assert.ok(match.isFlat(new Uint16Array([5, 5, 5])));
  assert.ok(!match.isFlat(new Uint16Array([5, 5, 6])));
  for (const [args, value] of [
    [[400, 300, 200, 150], 4], [[1000, 1000, 500, 500], 8],
    [[400, 400, 20, 20], 2], [[100, 100, 10, 10], 1]
  ]) assert.equal(match.coarsestFactor(...args), value);
  assert.equal(match.matchConfidence(0.9), "high");
  assert.equal(match.matchConfidence(0.8999), "low");
  const reduced = match.downsample(new Uint16Array([1, 2, 99, 3, 4, 99, 99, 99, 99]), 3, 3, 2);
  assert.deepEqual(reduced, { data: new Float64Array([2.5]), width: 1, height: 1 });
  const L = match.toLuma(synth(100, 100, photo)), S = match.toLuma(synth(30, 30, (x, y) => photo(x + 20, y + 30)));
  const levels = match.buildLevels(L, 100, 100, S, 30, 30);
  let candidates = match.searchCoarsest(levels[0]);
  for (const level of levels.slice(1)) candidates = match.refineLevel(level, candidates);
  assert.deepEqual({ ...candidates[0], levels: levels.length }, match.findBestMatch(L, 100, 100, S, 30, 30));
});

function finishSteps(iterator) {
  let result, yields = 0;
  while (!(result = iterator.next()).done) yields++;
  return { candidates: result.value, yields };
}

test("段内分割は全段の候補順・座標・スコアを同期APIと完全に一致させる", () => {
  for (const [pattern, W, H, x, y, w, h] of [
    [photo, 73, 61, 17, 12, 32, 25],
    [noise, 64, 49, 30, 17, 34, 32],
    [doc, 64, 49, 0, 0, 31, 16],
    [() => [20, 20, 20], 18, 17, 0, 0, 16, 16]
  ]) {
    const L = match.toLuma(synth(W, H, pattern));
    const S = match.toLuma(synth(w, h, (dx, dy) => pattern(dx + x, dy + y)));
    const savedL = L.slice(), savedS = S.slice();
    const levels = match.buildLevels(L, W, H, S, w, h);
    for (const budget of [1, 127, 262144]) {
      let sync = match.searchCoarsest(levels[0]);
      let stepped = finishSteps(match.searchCoarsestSteps(levels[0], budget)).candidates;
      assert.deepEqual(stepped, sync);
      for (const level of levels.slice(1)) {
        const savedCandidates = structuredClone(stepped);
        sync = match.refineLevel(level, sync);
        const next = finishSteps(match.refineLevelSteps(level, stepped, budget)).candidates;
        assert.deepEqual(stepped, savedCandidates);
        assert.deepEqual(next, sync);
        stepped = next;
      }
    }
    assert.deepEqual(L, savedL);
    assert.deepEqual(S, savedS);
  }
});

test("段内分割は1候補のNCC計算中にも指定画素数以内で制御を返す", () => {
  let reads = 0;
  const tracked = Array.from({ length: 64 }, (_, i) => i);
  const data = new Proxy(tracked, {
    get(target, key, receiver) {
      if (/^\d+$/.test(String(key))) reads++;
      return Reflect.get(target, key, receiver);
    }
  });
  const level = match.buildLevels(new Uint16Array(tracked), 8, 8, new Uint16Array(tracked), 8, 8)[0];
  level.L.data = data;
  for (const makeIterator of [
    () => match.searchCoarsestSteps(level, 7),
    () => match.refineLevelSteps(level, [{ x: 0, y: 0, score: 1 }], 7)
  ]) {
    reads = 0;
    const iterator = makeIterator();
    let previous = 0, result, yields = 0;
    do {
      result = iterator.next();
      assert.ok(reads - previous <= 7);
      previous = reads;
      if (!result.done) yields++;
    } while (!result.done);
    assert.equal(reads, 64);
    assert.equal(yields, 9);
    assert.deepEqual(result.value, [{ x: 0, y: 0, score: 1 }]);
  }
});

test("段内分割の既定値・空候補・無効な処理量", () => {
  const L = match.toLuma(synth(17, 9, photo));
  const S = match.toLuma(synth(5, 4, photo));
  const level = match.buildLevels(L, 17, 9, S, 5, 4)[0];
  assert.deepEqual(finishSteps(match.searchCoarsestSteps(level)).candidates, match.searchCoarsest(level));
  assert.deepEqual(finishSteps(match.refineLevelSteps(level, [])).candidates, []);
  for (const budget of [0, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => match.searchCoarsestSteps(level, budget).next(), RangeError);
    assert.throws(() => match.refineLevelSteps(level, [], budget).next(), RangeError);
  }
});

test("小さな切り出しでも候補の整列を一度に処理しすぎない", () => {
  let reads = 0;
  const data = Uint16Array.from({ length: 200 * 20 }, (_, i) => i % 766);
  const level = match.buildLevels(data, 200, 20, new Uint16Array([0, 1]), 2, 1)[0];
  const expected = match.searchCoarsest(level);
  level.L.data = new Proxy(data, {
    get(target, key) {
      if (/^\d+$/.test(String(key))) reads++;
      return Reflect.get(target, key, target);
    }
  });
  const iterator = match.searchCoarsestSteps(level);
  let previous = 0, result, yields = 0;
  do {
    result = iterator.next();
    assert.ok(reads - previous <= 2048);
    previous = reads;
    if (!result.done) yields++;
  } while (!result.done);
  assert.equal(yields, 3);
  assert.deepEqual(result.value, expected);
});

test("段内分割でも既存7例の切り出し・改変・100万画素の固定期待値を保つ", () => {
  for (const [, pattern, W, H, x, y, w, h, change, count, score] of cases) {
    const large = synth(W, H, pattern);
    const small = synth(w, h, (dx, dy) => tamper(dx, dy, pattern(dx + x, dy + y), change));
    const levels = match.buildLevels(match.toLuma(large), W, H, match.toLuma(small), w, h);
    let candidates = finishSteps(match.searchCoarsestSteps(levels[0])).candidates;
    for (const level of levels.slice(1)) {
      candidates = finishSteps(match.refineLevelSteps(level, candidates)).candidates;
    }
    const result = candidates[0];
    if (pattern !== doc) assert.deepEqual([result.x, result.y], [x, y]);
    else assert.ok(result.score >= 0.999999);
    assert.equal(result.score.toFixed(4), score);
    assert.equal(comparePixels(cropRegion(large, W, result.x, result.y, w, h), small, w, h).diffCount, count);
  }
});
