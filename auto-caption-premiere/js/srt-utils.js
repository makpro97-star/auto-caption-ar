/*
 * Auto Caption AR - Pure SRT & Arabic Caption Utilities
 * Works in browser/CEP panels and Node.js test environments.
 */
(function (root, factory) {
  // CEP --mixed-context exposes Node globals (module/exports) AND window.
  // Always set the window global main.js reads; also export for Node tests.
  var api = factory();
  root.SrtUtils = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var RLE = "\u202B";
  var PDF = "\u202C";
  var RLM = "\u200F";
  var BOM = "\uFEFF";
  var ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

  function pad(num, size) {
    var s = String(Math.floor(Math.abs(num)));
    while (s.length < size) {
      s = "0" + s;
    }
    return s;
  }

  function clampNonNeg(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 0) {
      return 0;
    }
    return n;
  }

  function formatSrtTime(seconds) {
    var totalMs = Math.round(clampNonNeg(seconds) * 1000);
    var hours = Math.floor(totalMs / 3600000);
    var mins = Math.floor((totalMs % 3600000) / 60000);
    var secs = Math.floor((totalMs % 60000) / 1000);
    var ms = totalMs % 1000;
    return pad(hours, 2) + ":" + pad(mins, 2) + ":" + pad(secs, 2) + "," + pad(ms, 3);
  }

  function parseSrtTime(timeStr) {
    if (typeof timeStr !== "string") {
      return null;
    }
    var trimmed = timeStr.trim().replace(".", ",");
    var match = /^(\d{1,3}):(\d{2}):(\d{2}),(\d{1,3})$/.exec(trimmed);
    if (!match) {
      return null;
    }
    var hours = parseInt(match[1], 10);
    var mins = parseInt(match[2], 10);
    var secs = parseInt(match[3], 10);
    var msStr = match[4];
    while (msStr.length < 3) {
      msStr += "0";
    }
    var ms = parseInt(msStr, 10);
    if (mins >= 60 || secs >= 60) {
      return null;
    }
    return hours * 3600 + mins * 60 + secs + ms / 1000;
  }

  function stripBidiMarks(text) {
    return String(text || "").replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");
  }

  function hasArabic(text) {
    return ARABIC_RE.test(String(text || ""));
  }

  function normalizeArabicSpacing(text) {
    return String(text || "")
      .replace(/[ \t]+/g, " ")
      .replace(/ +([،؟!.,:؛])/g, "$1")
      .replace(/([،؟؛])([^\s\d"'»)\]])/g, "$1 $2")
      .trim();
  }

  function applyRtlMarks(text) {
    var lines = String(text || "").split(/\r?\n/);
    return lines
      .map(function (line) {
        var clean = stripBidiMarks(line).trim();
        if (!clean) {
          return "";
        }
        if (hasArabic(clean)) {
          return RLE + clean + RLM + PDF;
        }
        return clean;
      })
      .join("\n");
  }

  function wrapLines(text, maxCharsPerLine, maxLines) {
    var maxChars = Math.max(10, parseInt(maxCharsPerLine, 10) || 42);
    var lineLimit = Math.max(1, parseInt(maxLines, 10) || 2);
    var clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) {
      return "";
    }
    if (clean.length <= maxChars || lineLimit === 1) {
      return clean;
    }

    var words = clean.split(" ");
    if (lineLimit === 2 && words.length >= 2) {
      // Choose balanced split point close to midpoint so Arabic subtitles look tidy
      var bestIdx = 1;
      var bestScore = Infinity;
      for (var i = 1; i < words.length; i++) {
        var left = words.slice(0, i).join(" ");
        var right = words.slice(i).join(" ");
        var overflowPenalty =
          (left.length > maxChars ? (left.length - maxChars) * 10 : 0) +
          (right.length > maxChars ? (right.length - maxChars) * 10 : 0);
        var diff = Math.abs(left.length - right.length);
        var score = overflowPenalty + diff;
        if (score < bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      return words.slice(0, bestIdx).join(" ") + "\n" + words.slice(bestIdx).join(" ");
    }

    var lines = [];
    var current = "";
    for (var w = 0; w < words.length; w++) {
      var candidate = current ? current + " " + words[w] : words[w];
      if (current && candidate.length > maxChars && lines.length < lineLimit - 1) {
        lines.push(current);
        current = words[w];
      } else {
        current = candidate;
      }
    }
    if (current) {
      lines.push(current);
    }
    return lines.join("\n");
  }

  function parseSrt(content) {
    var raw = String(content || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    var blocks = raw.split(/\n{2,}/);
    var result = [];
    var nextId = 1;

    for (var i = 0; i < blocks.length; i++) {
      var lines = blocks[i].split("\n").map(function (l) {
        return l.trimEnd();
      });
      while (lines.length && !lines[0].trim()) {
        lines.shift();
      }
      while (lines.length && !lines[lines.length - 1].trim()) {
        lines.pop();
      }
      if (!lines.length) {
        continue;
      }

      var timeLineIdx = 0;
      if (lines[0].indexOf("-->") === -1 && lines.length > 1 && lines[1].indexOf("-->") !== -1) {
        timeLineIdx = 1;
      }
      var timeLine = lines[timeLineIdx];
      if (!timeLine || timeLine.indexOf("-->") === -1) {
        continue;
      }

      var parts = timeLine.split("-->");
      var start = parseSrtTime(parts[0]);
      var end = parseSrtTime(parts[1]);
      if (start === null || end === null) {
        continue;
      }
      var textLines = lines.slice(timeLineIdx + 1).map(stripBidiMarks);
      result.push({
        id: nextId++,
        start: Number(start.toFixed(3)),
        end: Number(Math.max(start + 0.05, end).toFixed(3)),
        text: textLines.join("\n").trim(),
        words: []
      });
    }
    return result;
  }

  function buildSrt(captions, options) {
    var opts = options || {};
    var eol = opts.crlf ? "\r\n" : "\n";
    var useRtlMarks = Boolean(opts.addRtlMarks);
    var useBom = Boolean(opts.bom);
    var normalizePunct = Boolean(opts.normalizeArabicPunctuation);

    var valid = (Array.isArray(captions) ? captions : [])
      .map(function (c) {
        var text = String(c.text || "").trim();
        if (normalizePunct) {
          text = text
            .split(/\r?\n/)
            .map(normalizeArabicSpacing)
            .join("\n");
        }
        if (useRtlMarks) {
          text = applyRtlMarks(text);
        }
        var start = clampNonNeg(c.start);
        var end = Math.max(start + 0.1, clampNonNeg(c.end));
        return { start: start, end: end, text: text };
      })
      .filter(function (c) {
        return c.text.length > 0;
      });

    var blocks = valid.map(function (c, idx) {
      var textOut = c.text.replace(/\r?\n/g, eol);
      return [
        String(idx + 1),
        formatSrtTime(c.start) + " --> " + formatSrtTime(c.end),
        textOut
      ].join(eol);
    });

    var body = blocks.join(eol + eol) + (blocks.length ? eol : "");
    return useBom ? BOM + body : body;
  }

  function regroupWordsToCaptions(words, options) {
    var opts = options || {};
    var maxWords = Math.max(1, parseInt(opts.maxWordsPerCue, 10) || 7);
    var maxCharsPerLine = Math.max(10, parseInt(opts.maxCharsPerLine, 10) || 38);
    var maxLines = Math.max(1, parseInt(opts.maxLines, 10) || 2);
    var maxCharsTotal = maxCharsPerLine * maxLines;
    var maxGapSec = typeof opts.maxGapSec === "number" ? opts.maxGapSec : 0.75;
    var maxDurationSec = typeof opts.maxDurationSec === "number" ? opts.maxDurationSec : 5.5;
    var progressive = opts.style === "progressive" || opts.progressive === true;
    var phrase = opts.style === "phrase";
    if (phrase) {
      // Reference style: short phrase chunks shown alone, synced to speech.
      maxWords = Math.min(maxWords, 5);
      if (typeof opts.maxGapSec !== "number") maxGapSec = 0.35;
      if (typeof opts.maxDurationSec !== "number") maxDurationSec = 2.6;
    }

    var cleanWords = (Array.isArray(words) ? words : []).filter(function (w) {
      return w && String(w.word || "").trim().length > 0;
    });
    if (!cleanWords.length) {
      return [];
    }

    var cues = [];
    var bucket = [];
    var nextId = 1;

    function flush() {
      if (!bucket.length) {
        return;
      }
      var joined = normalizeArabicSpacing(bucket
        .map(function (w) {
          return String(w.word).trim();
        })
        .join(" "));
      var start = Number(clampNonNeg(bucket[0].start).toFixed(3));
      var end = Number(Math.max(start + 0.15, clampNonNeg(bucket[bucket.length - 1].end)).toFixed(3));
      var hasWordTimes = bucket.every(function (w) {
        return isFinite(Number(w.start)) && isFinite(Number(w.end)) && Number(w.end) >= Number(w.start);
      });
      if (progressive && hasWordTimes && bucket.length > 1) {
        // Cumulative cues synced to speech: word1, word1 word2, ...
        for (var k = 0; k < bucket.length; k++) {
          var cueStart = Number(clampNonNeg(bucket[k].start).toFixed(3));
          var cueEnd;
          if (k < bucket.length - 1) {
            cueEnd = Number(clampNonNeg(bucket[k + 1].start).toFixed(3));
            if (cueEnd <= cueStart) {
              continue; // same timestamp: next cumulative cue covers it
            }
          } else {
            cueEnd = Math.max(end, Number((cueStart + 0.15).toFixed(3)));
          }
          var partial = normalizeArabicSpacing(bucket
            .slice(0, k + 1)
            .map(function (w) { return String(w.word).trim(); })
            .join(" "));
          cues.push({
            id: nextId++,
            start: cueStart,
            end: cueEnd,
            text: wrapLines(partial, maxCharsPerLine, maxLines),
            words: bucket.slice(0, k + 1)
          });
        }
      } else {
        cues.push({
          id: nextId++,
          start: start,
          end: end,
          text: wrapLines(joined, maxCharsPerLine, maxLines),
          words: bucket.slice()
        });
      }
      bucket = [];
    }

    for (var i = 0; i < cleanWords.length; i++) {
      var w = cleanWords[i];
      var wText = String(w.word).trim();

      if (bucket.length > 0) {
        var prev = bucket[bucket.length - 1];
        var gap = clampNonNeg(w.start) - clampNonNeg(prev.end);
        var projectedText =
          bucket
            .map(function (x) {
              return String(x.word).trim();
            })
            .join(" ") +
          " " +
          wText;
        var projectedDuration = clampNonNeg(w.end) - clampNonNeg(bucket[0].start);
        var prevEndedSentence = /[.؟!?؛،]$/.test(String(prev.word).trim());
        var bareNext = wText.replace(/[.؟!?؛،:]+$/, "");
        var phraseBreak = false;
        if (phrase && bucket.length >= 2) {
          // New clause/question/conjunction starts a fresh short phrase.
          if (/^(بس|لكن|يعني|ليش|شلون|شنو|وين|منو|متى|وهسه|وبعدين|وبعدها|وبعد)$/.test(bareNext)) phraseBreak = true;
          else if (bucket.length >= 3 && /^و[^\s]{2,}$/.test(bareNext)) phraseBreak = true;
          else if (bucket.length >= 4 && gap > 0.12) phraseBreak = true;
        }

        if (
          gap > maxGapSec ||
          bucket.length >= maxWords ||
          projectedText.length > maxCharsTotal ||
          projectedDuration > maxDurationSec ||
          prevEndedSentence ||
          phraseBreak
        ) {
          flush();
        }
      }
      bucket.push(w);
    }
    flush();

    if (phrase) {
      // Each phrase stays until the next phrase (capped after long pauses),
      // never overlapping, with a minimum readable duration.
      for (var c = 0; c < cues.length; c++) {
        var nextStart = c < cues.length - 1 ? cues[c + 1].start : null;
        var desired = Math.max(cues[c].end, cues[c].start + 0.35);
        if (nextStart !== null) {
          desired = Math.min(Math.max(desired, Math.min(nextStart, cues[c].end + 0.5)), nextStart);
          if (desired <= cues[c].start) desired = Math.min(nextStart, cues[c].start + 0.1);
        }
        cues[c].end = Number(desired.toFixed(3));
      }
    }

    return cues;
  }

  function extractAllWords(captions) {
    var words = [];
    (Array.isArray(captions) ? captions : []).forEach(function (c) {
      if (Array.isArray(c.words) && c.words.length) {
        c.words.forEach(function (w) {
          words.push(w);
        });
      }
    });
    return words;
  }

  function splitCaption(caption, splitPos) {
    var text = String(caption.text || "");
    var trimmed = text.trim();
    if (!trimmed) {
      return null;
    }

    var pos = typeof splitPos === "number" ? splitPos : Math.floor(text.length / 2);
    if (pos <= 0 || pos >= text.length) {
      // Fallback: split at middle word boundary
      var allTokens = trimmed.split(/\s+/);
      if (allTokens.length < 2) {
        return null;
      }
      var midWord = Math.ceil(allTokens.length / 2);
      var leftAuto = allTokens.slice(0, midWord).join(" ");
      var rightAuto = allTokens.slice(midWord).join(" ");
      pos = text.indexOf(leftAuto) + leftAuto.length;
      if (pos <= 0 || !rightAuto) {
        return null;
      }
    }

    var leftText = text.slice(0, pos).trim();
    var rightText = text.slice(pos).trim();
    if (!leftText || !rightText) {
      return null;
    }

    var start = clampNonNeg(caption.start);
    var end = Math.max(start + 0.2, clampNonNeg(caption.end));
    var leftWords = [];
    var rightWords = [];
    var splitTime;

    if (Array.isArray(caption.words) && caption.words.length >= 2) {
      var targetWordCount = leftText.split(/\s+/).length;
      var splitIdx = Math.max(1, Math.min(caption.words.length - 1, targetWordCount));
      leftWords = caption.words.slice(0, splitIdx);
      rightWords = caption.words.slice(splitIdx);
      splitTime = rightWords[0].start;
      if (splitTime <= start || splitTime >= end) {
        splitTime = start + (end - start) * (leftText.length / (leftText.length + rightText.length));
      }
    } else {
      var ratio = leftText.length / (leftText.length + rightText.length);
      ratio = Math.max(0.15, Math.min(0.85, ratio));
      splitTime = start + (end - start) * ratio;
    }

    splitTime = Number(splitTime.toFixed(3));
    return [
      {
        id: caption.id,
        start: Number(start.toFixed(3)),
        end: splitTime,
        text: leftText,
        words: leftWords
      },
      {
        id: caption.id + 0.1,
        start: splitTime,
        end: Number(end.toFixed(3)),
        text: rightText,
        words: rightWords
      }
    ];
  }

  function mergeCaptions(first, second) {
    var words = []
      .concat(Array.isArray(first.words) ? first.words : [])
      .concat(Array.isArray(second.words) ? second.words : []);
    return {
      id: first.id,
      start: Number(clampNonNeg(Math.min(first.start, second.start)).toFixed(3)),
      end: Number(clampNonNeg(Math.max(first.end, second.end)).toFixed(3)),
      text: [String(first.text || "").trim(), String(second.text || "").trim()]
        .filter(Boolean)
        .join("\n"),
      words: words
    };
  }

  function shiftCaptions(captions, deltaSec) {
    var delta = Number(deltaSec) || 0;
    return (Array.isArray(captions) ? captions : []).map(function (c) {
      var start = clampNonNeg(c.start + delta);
      var duration = Math.max(0.1, clampNonNeg(c.end) - clampNonNeg(c.start));
      var end = Number((start + duration).toFixed(3));
      var words = Array.isArray(c.words)
        ? c.words.map(function (w) {
            return {
              word: w.word,
              start: Number(clampNonNeg(w.start + delta).toFixed(3)),
              end: Number(clampNonNeg(w.end + delta).toFixed(3))
            };
          })
        : [];
      return {
        id: c.id,
        start: Number(start.toFixed(3)),
        end: end,
        text: c.text,
        words: words
      };
    });
  }

  function reindexCaptions(captions) {
    return (Array.isArray(captions) ? captions : []).map(function (c, idx) {
      return {
        id: idx + 1,
        start: Number(clampNonNeg(c.start).toFixed(3)),
        end: Number(Math.max(clampNonNeg(c.start) + 0.05, clampNonNeg(c.end)).toFixed(3)),
        text: c.text,
        words: Array.isArray(c.words) ? c.words : []
      };
    });
  }

  return {
    formatSrtTime: formatSrtTime,
    parseSrtTime: parseSrtTime,
    stripBidiMarks: stripBidiMarks,
    hasArabic: hasArabic,
    normalizeArabicSpacing: normalizeArabicSpacing,
    applyRtlMarks: applyRtlMarks,
    wrapLines: wrapLines,
    parseSrt: parseSrt,
    buildSrt: buildSrt,
    regroupWordsToCaptions: regroupWordsToCaptions,
    extractAllWords: extractAllWords,
    splitCaption: splitCaption,
    mergeCaptions: mergeCaptions,
    shiftCaptions: shiftCaptions,
    reindexCaptions: reindexCaptions
  };
});
