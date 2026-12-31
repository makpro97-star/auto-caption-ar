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

test("progressive style emits cumulative cues synced to each word", () => {
  const words = [
    { word: "هلا", start: 0.0, end: 0.4 },
    { word: "شباب", start: 0.45, end: 0.9 },
    { word: "شلونكم؟", start: 0.95, end: 1.5 }
  ];
  const cues = SrtUtils.regroupWordsToCaptions(words, { style: "progressive", maxWordsPerCue: 7 });
  assert.deepEqual(cues.map(c => c.text), ["هلا", "هلا شباب", "هلا شباب شلونكم؟"]);
  assert.deepEqual(cues.map(c => [c.start, c.end]), [[0, 0.45], [0.45, 0.95], [0.95, 1.5]]);
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i].start >= cues[i-1].end);
  const srt = SrtUtils.buildSrt(cues, { addRtlMarks: true });
  assert.ok(srt.includes("هلا شباب شلونكم؟"));
});

test("progressive falls back to whole sentence without word timestamps; sentence style unchanged", () => {
  const noTimes = [
    { word: "هلا", start: NaN, end: NaN },
    { word: "شباب", start: NaN, end: NaN }
  ];
  const cues = SrtUtils.regroupWordsToCaptions(noTimes, { style: "progressive" });
  assert.equal(cues.length, 1);
  assert.equal(cues[0].text, "هلا شباب");
  const words = [
    { word: "هلا", start: 0, end: 0.4 },
    { word: "شباب", start: 0.45, end: 0.9 }
  ];
  const whole = SrtUtils.regroupWordsToCaptions(words, { style: "sentence" });
  assert.equal(whole.length, 1);
  assert.equal(whole[0].text, "هلا شباب");
});

test("progressive splits long sentences into phrases first", () => {
  const words = Array.from({length: 10}, (_, i) => ({ word: "كلمة" + i, start: i * 0.5, end: i * 0.5 + 0.4 }));
  const cues = SrtUtils.regroupWordsToCaptions(words, { style: "progressive", maxWordsPerCue: 4, maxCharsPerLine: 80 });
  // phrases of 4,4,2 words -> 4+4+2 cumulative cues, none exceeds 4 words
  assert.equal(cues.length, 10);
  assert.ok(cues.every(c => c.text.split(" ").length <= 4));
  for (let i = 0; i < cues.length; i++) {
    assert.ok(cues[i].end > cues[i].start);
    if (i) assert.ok(cues[i].start >= cues[i-1].end);
  }
});

test("phrase style emits short phrase chunks alone like the reference", () => {
  const seq = [
    ["استاذ",0,0.4],["مصطفى",0.45,0.9],
    ["اشتريت",1.4,1.8],["سيارة",1.85,2.2],["قبل",2.25,2.5],["سنة",2.55,2.9],
    ["وهسه",3.0,3.3],["انحجزت",3.35,3.9],
    ["ليش؟",4.4,4.8],
    ["خاف",5.3,5.6],["ما",5.65,5.8],["محولها",5.85,6.3],["باسمك؟",6.35,6.9],
    ["بس",7.4,7.6],["عندي",7.65,7.95],["مكاتبة",8.0,8.5],["بيها",8.55,8.9],
    ["المكاتبة",9.4,9.9],["وفق",9.95,10.2],["القانون",10.25,10.8],
    ["عقد",11.3,11.6],["باطل",11.65,12.1],
    ["مطلوب",12.6,13.2]
  ];
  const words = seq.map(([word,start,end]) => ({word,start,end}));
  const cues = SrtUtils.regroupWordsToCaptions(words, { style: "phrase", maxWordsPerCue: 7 });
  assert.deepEqual(cues.map(c => c.text), [
    "استاذ مصطفى","اشتريت سيارة قبل سنة","وهسه انحجزت","ليش؟",
    "خاف ما محولها باسمك؟","بس عندي مكاتبة بيها","المكاتبة وفق القانون","عقد باطل","مطلوب"
  ]);
  for (let i = 0; i < cues.length; i++) {
    assert.ok(cues[i].end > cues[i].start, "positive duration");
    assert.ok(cues[i].text.split(" ").length <= 5);
    if (i) assert.ok(cues[i].start >= cues[i-1].end, "no overlap");
  }
  // not cumulative: second cue does not contain first phrase
  assert.ok(!cues[1].text.includes("مصطفى"));
});

test("phrase style caps at 5 words without pauses", () => {
  const words = Array.from({length: 12}, (_, i) => ({ word: "كلمة" + i, start: i * 0.3, end: i * 0.3 + 0.25 }));
  const cues = SrtUtils.regroupWordsToCaptions(words, { style: "phrase" });
  assert.ok(cues.every(c => c.text.split(" ").length <= 5));
  assert.equal(cues.map(c => c.text).join(" "), words.map(w => w.word).join(" "));
});
