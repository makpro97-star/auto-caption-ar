/*
 * Auto Caption AR - Premiere Pro ExtendScript Host
 * Compatible with Adobe Premiere Pro 2020–2026 (ES3 syntax).
 */

var AutoCaptionHost = (function () {
    var TICKS_PER_SECOND = 254016000000;

    // Minimal ES3-safe JSON serializer
    function jsonEscape(str) {
        return String(str)
            .replace(/\\/g, "\\\\")
            .replace(/"/g, '\\"')
            .replace(/\r/g, "\\r")
            .replace(/\n/g, "\\n")
            .replace(/\t/g, "\\t");
    }

    function toJSON(val) {
        if (val === null || typeof val === "undefined") {
            return "null";
        }
        var t = typeof val;
        if (t === "number") {
            return isFinite(val) ? String(val) : "null";
        }
        if (t === "boolean") {
            return val ? "true" : "false";
        }
        if (t === "string") {
            return '"' + jsonEscape(val) + '"';
        }
        if (val instanceof Array) {
            var arrParts = [];
            for (var i = 0; i < val.length; i++) {
                arrParts.push(toJSON(val[i]));
            }
            return "[" + arrParts.join(",") + "]";
        }
        if (t === "object") {
            var objParts = [];
            for (var k in val) {
                if (val.hasOwnProperty(k)) {
                    objParts.push('"' + jsonEscape(k) + '":' + toJSON(val[k]));
                }
            }
            return "{" + objParts.join(",") + "}";
        }
        return "null";
    }

    function ok(data) {
        return toJSON({ ok: true, data: data });
    }

    function fail(message) {
        return toJSON({ ok: false, error: String(message) });
    }

    function getProjectDir() {
        try {
            if (app.project && app.project.path) {
                var f = new File(app.project.path);
                if (f.parent && f.parent.exists) {
                    return f.parent.fsName;
                }
            }
        } catch (e) {}
        return "";
    }

    function getTimeSeconds(timeObj) {
        if (!timeObj) {
            return 0;
        }
        if (typeof timeObj.seconds === "number") {
            return timeObj.seconds;
        }
        if (timeObj.ticks) {
            return parseFloat(timeObj.ticks) / TICKS_PER_SECOND;
        }
        return 0;
    }

    function isTrackMuted(track) {
        try {
            if (typeof track.isMuted === "function") {
                return track.isMuted();
            }
        } catch (e) {}
        return false;
    }

    function getActiveSequenceInfo() {
        if (!app.project || !app.project.activeSequence) {
            return fail("لا يوجد Sequence مفتوح حالياً في بريمير.");
        }
        var seq = app.project.activeSequence;
        var projectDir = getProjectDir();
        var playheadSec = 0;
        try {
            playheadSec = getTimeSeconds(seq.getPlayerPosition());
        } catch (e) {}

        var inSec = -1;
        var outSec = -1;
        try {
            var seqIn = seq.getInPointAsTime();
            var seqOut = seq.getOutPointAsTime();
            if (seqIn && seqOut) {
                var iVal = getTimeSeconds(seqIn);
                var oVal = getTimeSeconds(seqOut);
                if (oVal > iVal && oVal > 0) {
                    inSec = iVal;
                    outSec = oVal;
                }
            }
        } catch (e) {}

        var audioTracks = [];
        try {
            if (seq.audioTracks) {
                for (var t = 0; t < seq.audioTracks.numTracks; t++) {
                    var tr = seq.audioTracks[t];
                    audioTracks.push({
                        index: t,
                        name: tr.name || ("A" + (t + 1)),
                        muted: isTrackMuted(tr),
                        clipCount: tr.clips ? tr.clips.numItems : 0
                    });
                }
            }
        } catch (e) {}

        var selectedCount = 0;
        try {
            var sel = seq.getSelection();
            selectedCount = sel ? sel.length : 0;
        } catch (e) {}

        return ok({
            name: seq.name,
            id: seq.sequenceID || "",
            projectPath: app.project.path || "",
            projectDir: projectDir,
            playhead: playheadSec,
            end: getTimeSeconds(seq.end),
            inPoint: inSec,
            outPoint: outSec,
            selectedCount: selectedCount,
            audioTracks: audioTracks
        });
    }

    function collectClipInfo(clip, trackIndex) {
        if (!clip || !clip.projectItem) {
            return null;
        }
        var mediaPath = "";
        try {
            mediaPath = clip.projectItem.getMediaPath();
        } catch (e) {}
        if (!mediaPath) {
            return null;
        }

        var speed = 1;
        try {
            if (typeof clip.getSpeed === "function") {
                speed = clip.getSpeed() || 1;
            }
        } catch (e) {}

        return {
            name: clip.name || "",
            mediaPath: mediaPath,
            trackIndex: trackIndex,
            start: getTimeSeconds(clip.start),
            end: getTimeSeconds(clip.end),
            inPoint: getTimeSeconds(clip.inPoint),
            outPoint: getTimeSeconds(clip.outPoint),
            speed: speed
        };
    }

    function getSelectedClipMedia() {
        if (!app.project || !app.project.activeSequence) {
            return fail("لا يوجد Sequence مفتوح حالياً في بريمير.");
        }
        var seq = app.project.activeSequence;
        var sel = [];
        try {
            sel = seq.getSelection();
        } catch (e) {
            return fail("تعذّر قراءة الكليب المحدد: " + e.message);
        }
        if (!sel || sel.length === 0) {
            return fail("الرجاء تحديد كليب صوت أو فيديو في التايملاين أولاً.");
        }

        for (var i = 0; i < sel.length; i++) {
            var info = collectClipInfo(sel[i], -1);
            if (info && info.mediaPath) {
                var f = new File(info.mediaPath);
                if (f.exists) {
                    info.sequenceName = seq.name;
                    info.projectDir = getProjectDir();
                    return ok(info);
                }
            }
        }
        return fail("الكليب المحدد لا يحتوي على مسار ملف وسائط متاح على القرص.");
    }

    function getSequenceAudioClips(optionsJson) {
        if (!app.project || !app.project.activeSequence) {
            return fail("لا يوجد Sequence مفتوح حالياً في بريمير.");
        }
        var seq = app.project.activeSequence;
        var trackIndex = -1;
        var useInOut = false;

        if (optionsJson) {
            try {
                // Safe parse using eval only for simple trusted JSON generated by panel
                var opts = eval("(" + optionsJson + ")");
                if (typeof opts.trackIndex === "number") {
                    trackIndex = opts.trackIndex;
                }
                if (opts.useInOut === true) {
                    useInOut = true;
                }
            } catch (e) {}
        }

        var rangeStart = 0;
        var rangeEnd = getTimeSeconds(seq.end);
        if (useInOut) {
            try {
                var sIn = getTimeSeconds(seq.getInPointAsTime());
                var sOut = getTimeSeconds(seq.getOutPointAsTime());
                if (sOut > sIn) {
                    rangeStart = sIn;
                    rangeEnd = sOut;
                }
            } catch (e) {}
        }

        var clips = [];
        var seenAudioTracks = seq.audioTracks;
        if (!seenAudioTracks || seenAudioTracks.numTracks === 0) {
            return fail("التايملاين النشط لا يحتوي على تراكات صوت.");
        }

        for (var t = 0; t < seenAudioTracks.numTracks; t++) {
            if (trackIndex >= 0 && t !== trackIndex) {
                continue;
            }
            var track = seenAudioTracks[t];
            if (trackIndex < 0 && isTrackMuted(track)) {
                continue;
            }
            if (!track.clips) {
                continue;
            }
            for (var c = 0; c < track.clips.numItems; c++) {
                var clip = track.clips[c];
                if (clip.disabled) {
                    continue;
                }
                var info = collectClipInfo(clip, t);
                if (!info) {
                    continue;
                }
                if (useInOut && (info.end <= rangeStart || info.start >= rangeEnd)) {
                    continue;
                }
                var fileObj = new File(info.mediaPath);
                if (fileObj.exists) {
                    clips.push(info);
                }
            }
        }

        if (clips.length === 0) {
            return fail("لم يتم العثور على كليبات صوت فعّالة في النطاق المحدد.");
        }

        return ok({
            sequenceName: seq.name,
            projectDir: getProjectDir(),
            rangeStart: rangeStart,
            rangeEnd: rangeEnd,
            duration: Math.max(0, rangeEnd - rangeStart),
            clips: clips
        });
    }

    function exportSequenceAudioDirect(outputPath, eprPath, useInOut) {
        if (!app.project || !app.project.activeSequence) {
            return fail("لا يوجد Sequence مفتوح حالياً في بريمير.");
        }
        var seq = app.project.activeSequence;
        var presetFile = new File(eprPath);
        if (!eprPath || !presetFile.exists) {
            return fail("PRESET_MISSING");
        }
        try {
            // 0 = entire sequence, 1 = in to out
            var workAreaType = useInOut ? 1 : 0;
            var res = seq.exportAsMediaDirect(outputPath, eprPath, workAreaType);
            var outFile = new File(outputPath);
            if (outFile.exists && outFile.length > 0) {
                return ok({ path: outFile.fsName, result: res });
            }
            return fail("فشل تصدير الصوت عبر بريمير (رمز: " + res + ").");
        } catch (e) {
            return fail("خطأ أثناء تصدير الصوت: " + e.message);
        }
    }

    function setPlayheadSeconds(seconds) {
        if (!app.project || !app.project.activeSequence) {
            return fail("لا يوجد Sequence مفتوح.");
        }
        try {
            var sec = parseFloat(seconds);
            if (isNaN(sec) || sec < 0) {
                sec = 0;
            }
            var ticks = String(Math.round(sec * TICKS_PER_SECOND));
            app.project.activeSequence.setPlayerPosition(ticks);
            return ok({ seconds: sec, ticks: ticks });
        } catch (e) {
            return fail("تعذّر تحريك مؤشر التشغيل: " + e.message);
        }
    }

    function importSrtToProject(srtPath) {
        if (!app.project) {
            return fail("لا يوجد مشروع مفتوح في بريمير.");
        }
        var f = new File(srtPath);
        if (!f.exists) {
            return fail("ملف SRT غير موجود: " + srtPath);
        }
        try {
            var imported = app.project.importFiles([f.fsName], true, app.project.rootItem, false);
            if (imported) {
                return ok({ path: f.fsName });
            }
            return fail("تعذّر استيراد ملف SRT إلى المشروع.");
        } catch (e) {
            return fail("خطأ أثناء استيراد SRT: " + e.message);
        }
    }

    return {
        getActiveSequenceInfo: getActiveSequenceInfo,
        getSelectedClipMedia: getSelectedClipMedia,
        getSequenceAudioClips: getSequenceAudioClips,
        exportSequenceAudioDirect: exportSequenceAudioDirect,
        setPlayheadSeconds: setPlayheadSeconds,
        importSrtToProject: importSrtToProject
    };
})();
