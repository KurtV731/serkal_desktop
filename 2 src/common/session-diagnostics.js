"use strict";

const fs = require("node:fs");
const path = require("node:path");

function createSessionDiagnostics(directory, version) {
    const current = path.join(directory, "diagnostics-current.jsonl");
    const previous = path.join(directory, "diagnostics-previous.jsonl");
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
                if (fs.existsSync(current)) {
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
        report(usePrevious) {
            return fs.readFileSync(usePrevious ? previous : current, "utf8");
        }
    };
}

module.exports = { createSessionDiagnostics };
