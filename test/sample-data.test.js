const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const samples = require("../js/sample-data");
const { buildSampleData } = require("../scripts/build-samples");

test("同梱データの6枚は元PNGと全バイトが一致し、欠落・重複がない", () => {
  const expected = {
    document: ["doc_original.png", "doc_edited.png"], qr: ["qr_legit.png", "qr_fake.png"],
    flyer: ["flyer_before.png", "flyer_after.png"]
  };
  assert.deepEqual(Object.keys(samples), Object.keys(expected));
  for (const [id, names] of Object.entries(expected)) {
    assert.deepEqual(samples[id].map(item => item.name), names);
    for (const item of samples[id]) {
      assert.deepEqual(Buffer.from(item.base64, "base64"), readFileSync(join(__dirname, "..", "samples", item.name)));
    }
  }
});

test("同梱データは再生成スクリプトから同じ内容を作れる", () => {
  assert.equal(readFileSync(join(__dirname, "..", "js", "sample-data.js"), "utf8").replace(/\r\n/g, "\n"), buildSampleData());
});
