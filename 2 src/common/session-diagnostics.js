"use strict";

const fs = require("node:fs");
const path = require("node:path");

function createSessionDiagnostics(directory, version) {
    const versionKey = String(version || "unknown").trim().replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
    const current = path.join(directory, `diagnostics-${versionKey}-current.jsonl`);
    const previous = path.join(directory, `diagnostics-${versionKey}-previous.jsonl`);
    let active = false;
    let interrupted = false;

    function record(event, level = "INFO") {
        if (!active || !/^[A-Z_]{1,32}$/.test(event)) return;
        try {
            if (fs.statSync(current).size >= 262144) return;
            fs.appendFileSync(current, JSON.stringify({
                time: new Date().toISOString(), event, level
            }) + "\n");
        } catch (_) {}
    }

    return {
        start() {
            try {
                fs.mkdirSync(directory, { recursive:true });
                if (fs.existsSync(current) && !fs.existsSync(previous)) {
                    fs.copyFileSync(current, previous);
                    interrupted = true;
                }
                fs.writeFileSync(current, JSON.stringify({
                    time:new Date().toISOString(), event:"APP_START", version,
                    platform:process.platform, os:require("node:os").release()
                }) + "\n");
                active = true;
            } catch (_) {}
            return interrupted;
        },
        record,
        end() {
            if (!active) return;
            try { fs.unlinkSync(current); } catch (_) {}
            active = false;
        },
        report() {
            if (!fs.existsSync(previous)) fs.copyFileSync(current, previous, fs.constants.COPYFILE_EXCL);
            return fs.readFileSync(previous, "utf8");
        },
        clearReport(report) {
            if (fs.existsSync(previous) && fs.readFileSync(previous, "utf8") === report) fs.unlinkSync(previous);
        }
    };
}

module.exports = { createSessionDiagnostics };
