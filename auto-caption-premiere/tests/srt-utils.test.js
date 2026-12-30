const test = require("node:test");
const assert = require("node:assert/strict");
const SrtUtils = require("../js/srt-utils.js");

test("formatSrtTime and parseSrtTime round-trip cleanly", () => {
  assert.equal(SrtUtils.formatSrtTime(0), "00:00:00,000");
  assert.equal(SrtUtils.formatSrtTime(65.432), "00:01:05,432");
  assert.equal(SrtUtils.formatSrtTime(3723.009), "01:02:03,009");
  assert.equal(SrtUtils.parseSrtTime("01:02:03,009"), 3723.009);
  assert.equal(SrtUtils.parseSrtTime("00:00:12.500"), 12.5);
  assert.equal(SrtUtils.parseSrtTime("bad-time"), null);
});

test("buildSrt formats Arabic captions with optional RTL marks and BOM", () => {
  const cues = [
    { id: 1, start: 0, end: 2.5, text: "هلا شباب شلونكم؟", words: [] },
    { id: 2, start: 2.7, end: 4.1, text: "Welcome to Premiere", words: [] }
  ];
  const srt = SrtUtils.buildSrt(cues, { addRtlMarks: true, bom: true });
  assert.ok(srt.startsWith("\uFEFF1\n00:00:00,000 --> 00:00:02,500\n"));
  assert.ok(srt.includes("\u202Bهلا شباب شلونكم؟\u200F\u202C"));
  // Pure English line should stay clean without RTL wrapping
  assert.ok(srt.includes("\nWelcome to Premiere\n"));

  // Round-trip parse strips directional marks cleanly
  const parsed = SrtUtils.parseSrt(srt);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].text, "هلا شباب شلونكم؟");
  assert.equal(parsed[1].text, "Welcome to Premiere");
  assert.equal(parsed[0].end, 2.5);
});

test("regroupWordsToCaptions splits by maxWords, pause gap, and punctuation", () => {
  const words = [
    { word: "السلام", start: 0.0, end: 0.4 },
    { word: "عليكم", start: 0.45, end: 0.9 },
    { word: "شلونكم؟", start: 0.95, end: 1.4 },
    { word: "اليوم", start: 2.5, end: 2.8 },
    { word: "راح", start: 2.85, end: 3.1 },
    { word: "نشرح", start: 3.15, end: 3.5 },
    { word: "المونتاج", start: 3.55, end: 4.1 }
  ];
  const cues = SrtUtils.regroupWordsToCaptions(words, {
    maxWordsPerCue: 5,
    maxCharsPerLine: 25,
    maxLines: 2,
    maxGapSec: 0.7
  });
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "السلام عليكم شلونكم؟");
  assert.equal(cues[0].start, 0.0);
  assert.equal(cues[0].end, 1.4);
  assert.equal(cues[1].start, 2.5);
  assert.equal(cues[1].end, 4.1);
});

test("splitCaption uses word timestamps when available and falls back proportionally", () => {
  const cueWithWords = {
    id: 1,
    start: 10.0,
    end: 14.0,
    text: "كلمة أولى كلمة ثانية",
    words: [
      { word: "كلمة", start: 10.0, end: 10.8 },
      { word: "أولى", start: 10.8, end: 11.4 },
      { word: "كلمة", start: 12.1, end: 13.0 },
      { word: "ثانية", start: 13.0, end: 14.0 }
    ]
  };
  const split = SrtUtils.splitCaption(cueWithWords, 10);
  assert.ok(split);
  assert.equal(split[0].text, "كلمة أولى");
  assert.equal(split[1].text, "كلمة ثانية");
  assert.equal(split[0].end, 12.1);
  assert.equal(split[1].start, 12.1);

  const plainCue = { id: 2, start: 0.0, end: 4.0, text: "مرحبا بالعالم", words: [] };
  const plainSplit = SrtUtils.splitCaption(plainCue, 5);
  assert.ok(plainSplit);
  assert.equal(plainSplit[0].text, "مرحبا");
  assert.equal(plainSplit[1].text, "بالعالم");
  assert.ok(plainSplit[0].end > 0 && plainSplit[0].end < 4.0);
});

test("mergeCaptions, shiftCaptions, and normalizeArabicSpacing", () => {
  const merged = SrtUtils.mergeCaptions(
    { id: 1, start: 1, end: 2, text: "السطر الأول", words: [{ word: "السطر", start: 1, end: 1.5 }] },
    { id: 2, start: 2.2, end: 3.5, text: "السطر الثاني", words: [{ word: "الثاني", start: 2.2, end: 3.5 }] }
  );
  assert.equal(merged.start, 1);
  assert.equal(merged.end, 3.5);
  assert.equal(merged.text, "السطر الأول\nالسطر الثاني");
  assert.equal(merged.words.length, 2);

  const shifted = SrtUtils.shiftCaptions([merged], -2);
  assert.equal(shifted[0].start, 0);
  assert.equal(shifted[0].end, 2.5);

  assert.equal(SrtUtils.normalizeArabicSpacing("هلا   ،شلونك ؟ تمام !"), "هلا، شلونك؟ تمام!");
});
