/*
===============================================================================
 SERKAL Desktop
-------------------------------------------------------------------------------
 Datei      : main.js
 Version    : 1.0002
 Aufgabe    : Startet Electron, verwaltet lokale Grundeinstellungen,
              oeffnet den Kalender, stellt die TMDB-/SERKAL-Suche bereit
              und portiert das SERKAL-2.5-Archiv auf lokale TXT-Dateien.
===============================================================================
*/

const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const crypto = require("node:crypto");
const { app, BrowserWindow, ipcMain, shell, dialog, screen, safeStorage } = require("electron");
const backendI18n = require(path.join(__dirname, "../common/backend-i18n.js"));
const tmdbTitle = require(path.join(__dirname, "../common/tmdb-title.js"));

const sharedArchive = require(path.join(__dirname, "../common/shared-archive.js"));
const sharedKey = require(path.join(__dirname, "../common/shared-key.js"));

let activeLanguage_ = "de";
let sessionDiagnostics_;
let rendererInterrupted_ = false;
const diagnosticTags_ = new Set(["SYSTEM", "SYNC", "KAL", "TMDB", "WARTUNG", "EXIT", "PIPELINE"]);
let diagnosticPrompt_ = false;
let diagnosticSending_ = false;
function diagnosticReplyAddress_() {
    for (const resolvePath of [googleOauthTokenPath_, googleSharedKeyTokenFile_]) {
        try {
            const token = JSON.parse(fs.readFileSync(resolvePath(), "utf8"));
            const payload = JSON.parse(Buffer.from(String(token.id_token || "").split(".")[1] || "", "base64url").toString("utf8"));
            if (payload.email_verified === true && typeof payload.email === "string" && payload.email.includes("@")) {
                return payload.email;
            }
        } catch (_) {}
    }
    return "";
}
function diagnosticPreview_() {
    const report = sessionDiagnostics_.report();
    const fingerprint = require("node:crypto").createHash("sha256").update(report).digest("hex");
    return {report, fingerprint};
}
async function sendDiagnosticReport_(options) {
    if (diagnosticSending_) return {ok:false};
    diagnosticSending_ = true;
    try {
        const { report, fingerprint } = diagnosticPreview_();
        if (options.fingerprint !== fingerprint) return {ok:false};
        const response = await fetch("https://serkal.de/serkal-diagnose.php", {
            method:"POST", redirect:"error", signal:AbortSignal.timeout(25000),
            headers:{"Content-Type":"application/json"},
            body:JSON.stringify({platform:"Desktop", report, format:options.format,
                comment:options.comment, reply:options.reply})
        });
        if (response.status !== 202 || (await response.json()).ok !== true) return {ok:false};
        try { sessionDiagnostics_.clearReport(report); } catch (_) {}
        sessionDiagnostics_?.record("DIAGNOSTIC_REPORT_SENT");
        return {ok:true};
    } catch (_) {
        return {ok:false};
    } finally {
        diagnosticSending_ = false;
    }
}
function bt_(key, values, language) {
    return backendI18n.text(language || activeLanguage_, key, values);
}

// SESSION-33: isolated rehearsal; legacy production flow remains below for comparison.
const sessionSettings_ = require('../../serkal-session-test.json');
const sessionMode_ = sessionSettings_.session===true;
const sessionTest_ = sessionSettings_.enabled
    ? require('../common/session-test-profile').prepare(app.getPath('appData')) : null;
const calendarLab_ = !sessionTest_ && String(process.env.SERKAL_CALENDAR_LAB || "") === "1"
    ? require("../common/calendar-lab.js").prepare(app.getPath("appData")) : null;
const GOOGLE_CALENDAR_NAME = calendarLab_ ? calendarLab_.calendarName : "SerKal";
const SERKAL_PROTOCOL = "serkal";
const serkalSquirrelUninstall_ = process.argv.includes("--squirrel-uninstall");

function maintainSerkalProtocol_() {
    if (sessionTest_ || calendarLab_ || process.platform !== "win32" || !app.isPackaged) return false;
    try {
        if (serkalSquirrelUninstall_) {
            return app.removeAsDefaultProtocolClient(SERKAL_PROTOCOL);
        }
        return app.setAsDefaultProtocolClient(SERKAL_PROTOCOL);
    } catch (err) {
        console.error("SERKAL URL-Protokoll:", err);
        return false;
    }
}

// Vor der Squirrel-Behandlung registrieren bzw. bei Deinstallation entfernen.
// Bei jedem normalen Start wird die Zuordnung vorsorglich erneut repariert.
maintainSerkalProtocol_();

// Squirrel-Ereignisse bei Installation, Update und Deinstallation sofort behandeln.
// Dadurch werden die dauerhaften Desktop- und Startmenue-Verknuepfungen gepflegt.
if (require("electron-squirrel-startup")) return;

function configureSharedUserData_() {
    if(sessionTest_){app.setPath('userData',sessionTest_.root);return;}
    if (calendarLab_) { app.setPath("userData", calendarLab_.root); return; }
    try {
        const appData = app.getPath("appData");
        const previousUserData = app.getPath("userData");
        const target = path.join(appData, "SerKal");
        const candidates = Array.from(new Set([
            previousUserData,
            path.join(appData, "SerKal Desktop"),
            path.join(appData, "serkal_desktop")
        ])).filter(folder => path.resolve(folder) !== path.resolve(target));

        fs.mkdirSync(target, { recursive:true });

        const files = ["settings.json", "tmdb.json", "google_calendar_token.json"];
        /*
         * Alte Ordner werden nur bei einer echten einmaligen Übernahme berücksichtigt.
         * Sobald im gemeinsamen Ziel eine settings.json liegt, ist dieser Zustand absichtlich:
         * insbesondere darf ein Switch-Player-Nullstart fehlende TMDB-/Google-Dateien nicht
         * aus alten Electron-Ordnern wieder auferstehen lassen.
         */
        const canonicalStateExists = fs.existsSync(path.join(target, "settings.json"));
        for (const fileName of (canonicalStateExists ? [] : files)) {
            const targetFile = path.join(target, fileName);
            if (fs.existsSync(targetFile)) continue;

            const available = candidates.map(folder => path.join(folder, fileName)).filter(file => {
                try { return fs.existsSync(file) && fs.statSync(file).isFile(); }
                catch (_err) { return false; }
            });
            if (!available.length) continue;

            available.sort((a, b) => {
                if (fileName === "settings.json") {
                    const score = file => {
                        try {
                            const value = JSON.parse(fs.readFileSync(file, "utf8"));
                            const calendar = value && value.calendar || {};
                            return (String(calendar.googleCalendarId || "").trim() ? 100 : 0) +
                                (String(calendar.mode || "").toLowerCase() === "google" ? 20 : 0) +
                                (value && value.setupDone === true ? 10 : 0);
                        } catch (_err) { return -1; }
                    };
                    const scoreDiff = score(b) - score(a);
                    if (scoreDiff) return scoreDiff;
                }
                return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
            });
            fs.copyFileSync(available[0], targetFile);
        }

        app.setPath("userData", target);
    } catch (err) {
        console.error("SERKAL gemeinsamer Einstellungsordner:", err);
    }
}

configureSharedUserData_();

function serkalDisplayVersion_() {
    const raw = app.getVersion();
    const alpha = /^(\d+)\.(\d+)\.0-alpha\.(\d+)$/.exec(raw);
    if (alpha) return alpha[1] + "." + alpha[2] + " Alpha " + alpha[3].padStart(2, "0");
    const rc = /^(\d+)\.0\.(\d+)$/.exec(raw);
    if (rc && Number(rc[2]) > 0) return rc[1] + "." + rc[2].padStart(4, "0");
    return raw.replace(/\.0$/, "");
}

function serkalWindowTitle_() {
    const title = "SERKAL Desktop " + serkalDisplayVersion_() + (sessionTest_ ? " – SITZUNGSTEST 34 / SESSION TEST" : calendarLab_ ? " – " + bt_("CALENDAR_LAB") : "");
    return app.isPackaged ? title : title + " – ENTWICKLUNG";
}


function defaultArchiveFolder_() {
    if (calendarLab_) return calendarLab_.archive;
    return path.join(app.getPath("documents"), "SerKal", "Archiv");
}

const DEFAULT_SETTINGS = {
    setupDone: false,
    language: "de",
    watchCountry: "DE",
    archive: { folderPath: defaultArchiveFolder_() },
    calendar: { mode: "", googleCalendarId: "" }
};

const SERKAL_GOOGLE_HELP_URL_DE = "https://serkal.de/google-kalender-hilfe.html";
const SERKAL_GOOGLE_HELP_URL_EN = "https://serkal.de/google-calendar-help.html";
const SERKAL_TMDB_HELP_URL_DE = "https://serkal.de/tmdb-hilfe.html";
const SERKAL_TMDB_HELP_URL_EN = "https://serkal.de/tmdb-help.html";

function googleHelpUrl_(lang) {
    return String(lang || "de").toLowerCase() === "en" ?
        SERKAL_GOOGLE_HELP_URL_EN : SERKAL_GOOGLE_HELP_URL_DE;
}

function tmdbHelpUrl_(lang) {
    return String(lang || "de").toLowerCase() === "en" ?
        SERKAL_TMDB_HELP_URL_EN : SERKAL_TMDB_HELP_URL_DE;
}

function googleCalendarPublicFailure_(extra) {
    return Object.assign({
        ok:false,
        code:"GOOGLE_CALENDAR_UNAVAILABLE",
        message:bt_("GOOGLE_UNAVAILABLE"),
        helpUrl:SERKAL_GOOGLE_HELP_URL_DE
    }, extra || {});
}

function settingsPath_() { return path.join(app.getPath("userData"), "settings.json"); }
function tmdbConfigPath_() { return path.join(app.getPath("userData"), "tmdb.json"); }

function normalizeSettings_(raw) {
    const out = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    if (raw && typeof raw === "object") {
        out.setupDone = raw.setupDone === true;
        if (/^[A-Z]{2}$/.test(raw.watchCountry || "")) out.watchCountry = raw.watchCountry;
        out.language = String(raw.language || "de").toLowerCase().startsWith("en") ? "en" : "de";
        activeLanguage_ = out.language;
        if (raw.archive && typeof raw.archive === "object") {
            const folderPath = String(raw.archive.folderPath || "").trim();
            if (folderPath) out.archive.folderPath = folderPath;
        }
        if (raw.calendar && typeof raw.calendar === "object") {
            const mode = String(raw.calendar.mode || "").toLowerCase();
            if (["google", "ics", "none", "auto"].includes(mode)) out.calendar.mode = mode;
            out.calendar.googleCalendarId = String(raw.calendar.googleCalendarId || "").trim();
        }
    }
    if(sessionTest_){out.archive.folderPath=sessionTest_.archive;out.calendar={mode:'none',googleCalendarId:''};}
    return out;
}

function readSettings_() {
    try {
        const file = settingsPath_();
        if (!fs.existsSync(file)) return normalizeSettings_(null);
        return normalizeSettings_(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch (err) {
        console.error("SERKAL settings lesen:", err);
        return normalizeSettings_(null);
    }
}

function writeSettings_(settings) {
    const normalized = normalizeSettings_(settings);
    const file = settingsPath_();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(normalized, null, 2) + "\n", "utf8");
    return normalized;
}

function mergeSettingsPatch_(patch) {
    const current = readSettings_();
    const incoming = patch && typeof patch === "object" ? patch : {};
    return normalizeSettings_(Object.assign({}, current, incoming, {
        archive:Object.assign({}, current.archive || {}, incoming.archive || {}),
        calendar:Object.assign({}, current.calendar || {}, incoming.calendar || {})
    }));
}

function saveSettingsPatch_(patch) {
    return writeSettings_(mergeSettingsPatch_(patch));
}

function readTmdbKey_() {
    try {
        const file = tmdbConfigPath_();
        if (!fs.existsSync(file)) return "";
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        return String(raw && raw.apiKey || "").trim();
    } catch (err) {
        console.error("SERKAL TMDB-Konfiguration lesen:", err);
        return "";
    }
}

function writeTmdbKey_(apiKey) {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error(bt_("TMDB_KEY_MISSING"));
    const file = tmdbConfigPath_();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ apiKey:key }, null, 2) + "\n", "utf8");
    return { ok:true, configured:true };
}

function snapshotLocalFile_(file) {
    return fs.existsSync(file) ? { exists:true, data:fs.readFileSync(file) } : { exists:false, data:null };
}

function restoreLocalFile_(file, snapshot) {
    if (snapshot && snapshot.exists) {
        fs.mkdirSync(path.dirname(file), { recursive:true });
        fs.writeFileSync(file, snapshot.data);
    } else if (fs.existsSync(file)) {
        fs.rmSync(file, { force:true });
    }
}

async function commitFirstSetup_(payload) {
    const input = payload && typeof payload === "object" ? payload : {};
    const useCentral = input.useCentral === true;
    const tmdbKey = useCentral ? "" : input.useStoredKey === true ? readTmdbKey_() : String(input.tmdbKey || "").trim();
    const settings = mergeSettingsPatch_(Object.assign({}, input.settings || {}, { setupDone:true }));

    if (!useCentral && !tmdbKey) {
        return { ok:false, code:"TMDB_KEY_REQUIRED", message:bt_("TMDB_KEY_REQUIRED") };
    }
    const tested = await tmdbRequest_("/configuration", {}, useCentral ? undefined : tmdbKey, useCentral);
    if (!tested.ok) return useCentral ? { ok:false, code:tested.code } : tested;

    const settingsFile = settingsPath_();
    const tmdbFile = tmdbConfigPath_();
    const beforeSettings = snapshotLocalFile_(settingsFile);
    const beforeTmdb = snapshotLocalFile_(tmdbFile);
    const pilotFile = pilotAccessFile_();
    const beforePilot = snapshotLocalFile_(pilotFile);
    const wasPilotActive = useLocalTmdbPilot;

    try {
        writeSettings_(settings);
        if (!useCentral && !input.useStoredKey) writeTmdbKey_(tmdbKey);
        setPilotAccess_(useCentral);
        logWrite_("ACTION", "SETUP", bt_("SETUP_SAVED"), {
            tmdbKonfiguriert:true,
            kalenderModus:String(settings.calendar && settings.calendar.mode || ""),
            googleKalenderIdVorhanden:Boolean(settings.calendar && settings.calendar.googleCalendarId)
        });
        return { ok:true, settings, tmdbConfigured:true };
    } catch (err) {
        useLocalTmdbPilot = wasPilotActive;
        try {
            restoreLocalFile_(settingsFile, beforeSettings);
            restoreLocalFile_(tmdbFile, beforeTmdb);
            restoreLocalFile_(pilotFile, beforePilot);
        } catch (rollbackErr) {
            logWrite_("ERROR", "SETUP", bt_("SETUP_ROLLBACK_FAILED"), {
                fehler:String(err && err.message || err),
                ruecksicherung:String(rollbackErr && rollbackErr.message || rollbackErr)
            });
        }
        return { ok:false, code:"SETUP_SAVE_FAILED", message:bt_("SETUP_SAVE_FAILED", { error:String(err && err.message || err) }) };
    }
}


const LOG_WEEKDAYS = { so:0, mo:1, di:2, mi:3, do:4, fr:5, sa:6 };

function logDateForDay_(day) {
    const key = String(day || "today").trim().toLowerCase();
    const now = new Date();
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (Object.prototype.hasOwnProperty.call(LOG_WEEKDAYS, key)) {
        let diff = date.getDay() - LOG_WEEKDAYS[key];
        if (diff < 0) diff += 7;
        date.setDate(date.getDate() - diff);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
        return key;
    }
    return String(date.getFullYear()) + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" +
        String(date.getDate()).padStart(2, "0");
}

function logFilePath_(day) {
    const folder = archiveFolderPath_();
    if (!folder) throw new Error(bt_("LOG_FOLDER_UNSET"));
    if (!fs.existsSync(folder)) throw new Error(bt_("LOG_FOLDER_MISSING", { folder }));
    return path.join(folder, "!!SERKAL_LOG_" + logDateForDay_(day) + ".txt");
}

function logSafeObject_(value) {
    if (value === undefined || value === null || value === "") return "";
    try { return JSON.stringify(value); }
    catch (_err) { return String(value); }
}

function logWrite_(level, tag, text, object) {
    if (diagnosticTags_.has(tag) && ["TRACE","DEBUG","INFO","WARN","ERROR"].includes(level))
        sessionDiagnostics_?.record(tag, level);
    try {
        const now = new Date();
        const record = {
            zeit:now.toLocaleTimeString("de-DE", { hour12:false }),
            level:String(level || "INFO").toUpperCase(),
            tag:String(tag || "SYSTEM"),
            text:String(text || ""),
            objekt:logSafeObject_(object)
        };
        fs.appendFileSync(logFilePath_("today"), JSON.stringify(record) + "\n", "utf8");
        return { ok:true };
    } catch (err) {
        return { ok:false, message:bt_("LOG_WRITE_FAILED", { error:err.message }) };
    }
}

function logRead_(maxLines, day) {
    try {
        const file = logFilePath_(day);
        if (!fs.existsSync(file)) return { ok:true, lines:[], fileName:path.basename(file) };
        const rawLines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
        const limit = Math.max(1, Math.min(5000, Number(maxLines || 500)));
        const lines = rawLines.slice(-limit).map(line => {
            try {
                const parsed = JSON.parse(line);
                if (parsed && typeof parsed === "object") return parsed;
            } catch (_err) {}
            return { zeit:"", level:"", tag:"", text:String(line), objekt:"" };
        });
        return { ok:true, lines, fileName:path.basename(file), count:lines.length };
    } catch (err) {
        return { ok:false, message:bt_("LOG_READ_FAILED", { error:err.message }), lines:[] };
    }
}

function logSaveText_(day, text) {
    try {
        const file = logFilePath_(day);
        fs.writeFileSync(file, String(text || "").replace(/\r?\n/g, "\n"), "utf8");
        return { ok:true, message:bt_("LOG_SAVED"), fileName:path.basename(file) };
    } catch (err) {
        return { ok:false, message:bt_("LOG_SAVE_FAILED", { error:err.message }) };
    }
}

function logClear_(day) {
    try {
        const file = logFilePath_(day);
        fs.writeFileSync(file, "", "utf8");
        return { ok:true, message:bt_("LOG_CLEARED"), fileName:path.basename(file) };
    } catch (err) {
        return { ok:false, message:bt_("LOG_CLEAR_FAILED", { error:err.message }) };
    }
}

function archiveFolderPath_() {
    if (calendarLab_) return calendarLab_.archive;
    return archiveResolveDriveFolder_(readSettings_().archive.folderPath);
}

function archiveResolveDriveFolder_(folderPath) {
    const configured = String(folderPath || "").trim();
    // Keep an existing configured path authoritative. Only the Drive root
    // label may change; never search for or create another archive.
    if (!configured || fs.existsSync(configured)) return configured;
    const match = /^([a-z]:[\\/])(Meine Ablage|My Drive)([\\/].+)$/i.exec(configured);
    if (!match) return configured;
    const otherRoot = match[2].toLowerCase() === "my drive" ? "Meine Ablage" : "My Drive";
    const candidate = match[1] + otherRoot + match[3];
    try {
        if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch (_err) {}
    return configured;
}

function archiveEnsureFolder_(folder) {
    const target = String(folder || "").trim();
    if (!target) return false;
    if (fs.existsSync(target)) return true;

    // Nur den SerKal-Standardordner eines neuen Benutzers automatisch
    // anlegen. Ein verschwundener, bewusst gewaehlter Fremdpfad bleibt
    // weiterhin ein Fehler und wird nicht stillschweigend neu erzeugt.
    if (path.resolve(target) !== path.resolve(defaultArchiveFolder_())) return false;

    fs.mkdirSync(target, { recursive:true });
    logWrite_("INFO", "ARCHIV", bt_("ARCHIVE_DEFAULT_CREATED"), {
        folderPath:target
    });
    return fs.existsSync(target);
}

function archiveSafeTitle_(value) {
    return String(value || "")
        .replace(/[\\/:*?"<>|]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

function archiveFileName_(title, year) {
    const safeTitle = archiveSafeTitle_(title);
    const safeYear = /^\d{4}$/.test(String(year || "")) ? String(year) : "";
    return safeTitle + (safeYear ? " (" + safeYear + ")" : "") + ".txt";
}

function archiveDataFiles_(folder) {
    return fs.readdirSync(folder).filter(fileName => {
        const lower = String(fileName || "").toLowerCase();
        if (!lower.endsWith(".txt") || lower.startsWith("!!serkal_log_") || lower.startsWith("fanal_")) return false;
        try { return fs.statSync(path.join(folder, fileName)).isFile(); }
        catch (_err) { return false; }
    });
}

function archiveFilesForTmdb_(folder, tmdbId) {
    const wanted = Number(tmdbId || 0);
    if (!wanted) return [];
    return archiveDataFiles_(folder).map(fileName => {
        const fullPath = path.join(folder, fileName);
        const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/).map(x => String(x || "").trim()).filter(Boolean);
        return { fileName, fullPath, lines, matches:lines.some(line => Number(archiveField_(line, "tmdb") || 0) === wanted) };
    }).filter(item => item.matches);
}

function archiveLineScore_(line) {
    return (archiveField_(line, "note") ? 1000 : 0) +
        (Number(archiveField_(line, "manualFlags") || 0) ? 500 : 0) +
        (archiveField_(line, "datesDE") ? 100 : 0) +
        (archiveField_(line, "descDE") ? 20 : 0) +
        (archiveField_(line, "descEN") ? 20 : 0) +
        String(line || "").length / 10000;
}

function archiveMergeLines_(sources) {
    const bySeason = new Map();
    for (const source of sources) {
        for (const line of source.lines || []) {
            const match = String(line || "").match(/^(S\d{1,2})(?:\b|;|\|)/i);
            if (!match) continue;
            const key = String(match[1]).toUpperCase();
            const previous = bySeason.get(key);
            if (!previous || archiveLineScore_(line) > archiveLineScore_(previous)) bySeason.set(key, line);
        }
    }
    return Array.from(bySeason.values());
}

function archiveMoveMergedSource_(folder, sourceFileName) {
    const sourcePath = path.join(folder, sourceFileName);
    if (!fs.existsSync(sourcePath)) return;
    const backupFolder = path.join(folder, "!!SERKAL_DUBLETTEN_SICHERUNG");
    fs.mkdirSync(backupFolder, { recursive:true });
    const parsed = path.parse(sourceFileName);
    let targetPath = path.join(backupFolder, sourceFileName);
    let counter = 1;
    while (fs.existsSync(targetPath)) {
        targetPath = path.join(backupFolder, parsed.name + "_" + counter + parsed.ext);
        counter++;
    }
    fs.renameSync(sourcePath, targetPath);
}

function archiveEncode_(value) {
    return encodeURIComponent(String(value || "").trim());
}

function archiveDecode_(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    try { return decodeURIComponent(raw.replace(/\+/g, "%20")); }
    catch (_err) { return raw; }
}

function archiveField_(line, key) {
    const escaped = String(key || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = String(line || "").match(new RegExp("(?:^|[;|]\\s*)" + escaped + "=([^;|]*)", "i"));
    return match ? String(match[1] || "").trim() : "";
}

function archiveCompactDates_(dates) {
    return (Array.isArray(dates) ? dates : []).map((date) => {
        const match = String(date || "").match(/^\d{4}-(\d{2})-(\d{2})$/);
        return match ? match[2] + "." + match[1] + "." : "";
    }).filter(Boolean);
}

function archiveExpandDates_(tokens, startIso) {
    let year = Number(String(startIso || "").slice(0,4)) || new Date().getFullYear();
    let lastMonth = 0;
    const out = [];
    for (const raw of Array.isArray(tokens) ? tokens : []) {
        const token = String(raw || "").trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(token)) {
            out.push(token);
            lastMonth = Number(token.slice(5,7));
            continue;
        }
        const match = token.match(/^(\d{1,2})\.(\d{1,2})\.?$/);
        if (!match) continue;
        const day = Number(match[1]);
        const month = Number(match[2]);
        if (lastMonth && month < lastMonth) year++;
        lastMonth = month;
        out.push(String(year) + "-" + String(month).padStart(2,"0") + "-" + String(day).padStart(2,"0"));
    }
    return out;
}

function archiveShiftDates_(dates, offsetDays) {
    const offset = Number(offsetDays);
    if (!Number.isFinite(offset)) return [];
    return (Array.isArray(dates) ? dates : []).map(value => {
        const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!match) return "";
        const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
        date.setUTCDate(date.getUTCDate() + offset);
        return date.toISOString().slice(0, 10);
    }).filter(Boolean);
}

function archiveParseNoteRules_(noteText, startOriginal, originalDates) {
    const result = {
        rule:"",
        offsetDE:null,
        termineDECompact:[],
        datesDE:[],
        startDE:""
    };
    const lines = String(noteText || "").split(/\r?\n/);

    for (const rawLine of lines) {
        const line = String(rawLine || "").trim();
        if (!line) continue;

        const offsetMatch = line.match(/^(?:offset(?:\s*de)?|termin\s*offset|de\s*offset|offset\s*deutsch)\s*:?\s*([+-]?\d+)\s*d?\s*$/i);
        if (offsetMatch) {
            result.offsetDE = Number(offsetMatch[1]);
            continue;
        }

        const datesMatch = line.match(/^termine(?:\s*de)?\s*:\s*(.+)$/i);
        if (datesMatch) {
            result.termineDECompact = String(datesMatch[1] || "")
                .split(",").map(value => String(value || "").trim()).filter(Boolean);
        }
    }

    if (result.termineDECompact.length) {
        result.datesDE = archiveExpandDates_(result.termineDECompact, startOriginal || "");
        result.rule = "TermineDE";
    } else if (result.offsetDE !== null && Array.isArray(originalDates) && originalDates.length) {
        result.datesDE = archiveShiftDates_(originalDates, result.offsetDE);
        result.rule = "OffsetDE";
    }
    result.startDE = result.datesDE[0] || "";
    return result;
}

const SERKAL_MANUAL_TITLE = 1;
const SERKAL_MANUAL_DESC_DE = 2;
const SERKAL_MANUAL_DESC_EN = 4;
const SERKAL_MANUAL_START = 8;
const SERKAL_MANUAL_DATES = 16;
const SERKAL_MANUAL_EPISODES = 32;
const SERKAL_MANUAL_POSTER = 64;
const SERKAL_MANUAL_NOTES = 128;
const SERKAL_MANUAL_CALENDAR = SERKAL_MANUAL_START | SERKAL_MANUAL_DATES;

function archiveManualFlags_(line, noteText, startOriginal, originalDates) {
    let flags = Number(archiveField_(line, "manualFlags") || 0) || 0;
    const noteRule = archiveParseNoteRules_(noteText, startOriginal, originalDates);
    if (noteRule.rule) {
        flags |= SERKAL_MANUAL_NOTES;
        flags |= SERKAL_MANUAL_CALENDAR;
    }
    return flags;
}

function archiveStatus_(dates, seen) {
    if (Number(seen || 0) === 1) return 4;
    const list = Array.isArray(dates) ? dates.filter(Boolean) : [];
    if (!list.length) return 0;
    const today = new Date();
    const todayIso = String(today.getFullYear()) + "-" + String(today.getMonth()+1).padStart(2,"0") + "-" + String(today.getDate()).padStart(2,"0");
    if (list[0] > todayIso) return 1;
    if (list[list.length-1] >= todayIso) return 2;
    return 3;
}

function archiveStatusText_(status) {
    return ({0:"warten",1:"geplant",2:"läuft",3:"ungesehen",4:"geschaut",5:"fehler"})[Number(status)] || "warten";
}

function archiveMovieStatus_(date, seen) {
    const status = archiveStatus_(date ? [date] : [], seen);
    return status === 2 ? 3 : status;
}

function archiveInsertMovie_(data) {
    const id = Number(data.tmdbId || data.id);
    const title = String(data.titel || data.title || data.name || "").trim();
    if (!title || !Number.isInteger(id) || id < 1 || id > 9999999999) {
        return {ok:false, message:bt_("ENTRY_INCOMPLETE")};
    }
    const folder = archiveFolderPath_();
    if (!folder || !archiveEnsureFolder_(folder)) {
        return {ok:false, message:bt_("ARCHIVE_FOLDER_MISSING", {folder})};
    }

    // A movie uses its own ID field so older series clients cannot match it.
    const fileName = "Film - " + id + ".txt";
    const fullPath = path.join(folder, fileName);
    if (fs.existsSync(fullPath)) {
        const existing = fs.readFileSync(fullPath, "utf8").trim();
        if (existing.startsWith("F;") && Number(archiveField_(existing, "movieId")) === id) {
            return {ok:true, unchanged:true, fileName};
        }
        throw new Error(bt_("ARCHIVE_FILENAME_INVALID"));
    }

    const year = /^\d{4}$/.test(String(data.year || data.jahr || "")) ? (data.year || data.jahr) : "";
    const start = require(path.join(__dirname,"../common/season-policy")).validDate(data.start) ? data.start : "";
    const fields = {
        movieId:id, title:archiveEncode_(title), year, startOriginal:start,
        titleDE:archiveEncode_(data.titleDE), titleEN:archiveEncode_(data.titleEN),
        descDE:archiveEncode_(data.descDE), descEN:archiveEncode_(data.descEN),
        posterPath:archiveEncode_(data.posterPath), seen:0
    };
    const line = ["F", ...Object.entries(fields).map(([key,value]) => key + "=" + value)].join("; ");
    const tempPath = fullPath + ".serkal-tmp";
    fs.writeFileSync(tempPath, line + "\n", "utf8");
    fs.renameSync(tempPath, fullPath);
    return {ok:true, fileName};
}

function archiveEntryFromLine_(fileName, stats, line) {
    if (/^F;/i.test(line) && /^Film - \d+\.txt$/i.test(fileName)) {
        const id = Number(archiveField_(line, "movieId"));
        const title = archiveDecode_(archiveField_(line, "title"));
        if (!id || !title) return null;
        const year = Number(archiveField_(line, "year")) || null;
        const start = archiveField_(line, "startOriginal");
        const seen = Number(archiveField_(line, "seen")) === 1 ? 1 : 0;
        const status = archiveMovieStatus_(start, seen);
        return {
            fileName, name:title, id:fileName, mediaType:"movie", tmdbId:id,
            titel:title, title, jahr:year, year, staffelLabel:"", seasonLabel:"",
            start, startDate:start, endDate:start, startOriginal:start,
            seen, buttonPressed:seen, status, statusText:archiveStatusText_(status),
            titleDE:archiveDecode_(archiveField_(line, "titleDE")),
            titleEN:archiveDecode_(archiveField_(line, "titleEN")),
            descDE:archiveDecode_(archiveField_(line, "descDE")),
            descEN:archiveDecode_(archiveField_(line, "descEN")),
            posterPath:archiveDecode_(archiveField_(line, "posterPath")),
            note:archiveDecode_(archiveField_(line, "note")),
            updatedMs:stats?.mtime?.getTime() || 0
        };
    }
    const labelMatch = String(line || "").match(/^(S\d{1,2})(?:\b|;|\|)/i);
    if (!labelMatch) return null;
    const base = fileName.replace(/\.txt$/i, "");
    const titleYear = base.match(/^(.*)\s\((\d{4})\)$/);
    const title = titleYear ? String(titleYear[1] || "").trim() : base;
    const year = titleYear ? Number(titleYear[2]) : null;
    const startOriginal = archiveField_(line,"startOriginal") || archiveField_(line,"start");
    const startDE = archiveField_(line,"startDE");
    const datesOriginal = archiveExpandDates_(archiveField_(line,"dates").split(",").filter(Boolean),startOriginal);
    const datesDE = archiveExpandDates_(archiveField_(line,"datesDE").split(",").filter(Boolean),startDE);
    const activeDates = datesDE.length ? datesDE : (datesOriginal.length ? datesOriginal : (startDE ? [startDE] : (startOriginal ? [startOriginal] : [])));
    const seen = Number(archiveField_(line,"seen") || archiveField_(line,"buttonPressed") || 0) || 0;
    const noteText = archiveDecode_(archiveField_(line,"note"));
    const manualFlags = archiveManualFlags_(line, noteText, startOriginal, datesOriginal);
    const announcementOnly=archiveField_(line,"announcementOnly")==="1";
    const status = announcementOnly && !seen ? 1 : archiveStatus_(activeDates,seen);
    const updated = stats && stats.mtime ? stats.mtime : new Date(0);
    return {
        fileName, name:fileName, id:fileName, url:"", titel:title, title, jahr:year, year,
        staffelLabel:String(labelMatch[1]).toUpperCase(), seasonLabel:String(labelMatch[1]).toUpperCase(), staffel:String(labelMatch[1]).toUpperCase(),
        tmdbId:Number(archiveField_(line,"tmdb") || 0) || null,
        start:activeDates[0] || "", startDate:activeDates[0] || "", endDate:activeDates[activeDates.length-1] || "",
        startOriginal, originalStartDate:startOriginal, startDE, deStartDate:startDE,
        episoden:Number(archiveField_(line,"eps") || 0) || 0, eps:Number(archiveField_(line,"eps") || 0) || 0,
        termindaten:activeDates, dates:activeDates, datesOriginal, datesDE, activeDates, termCount:activeDates.length,
        descDE:archiveDecode_(archiveField_(line,"descDE") || archiveField_(line,"ov_de")),
        descEN:archiveDecode_(archiveField_(line,"descEN") || archiveField_(line,"ov_en")),
        announcements:require(path.join(__dirname,"../common/watch-providers")).parse(archiveDecode_(archiveField_(line,"announcements")))||[],
        announcementOnly,
        continuationStatus:archiveField_(line,"continuationStatus"),
        pressStatus:require(path.join(__dirname,"../common/watch-providers")).parse(archiveDecode_(archiveField_(line,"pressStatus"))),
        pressOverride:archiveField_(line,"pressOverride"),
        calendarLanguage:archiveField_(line,"calendarLanguage")||"de",
        watchProviders:require(path.join(__dirname,"../common/watch-providers")).parse(archiveDecode_(archiveField_(line,"watchProviders"))),
        providerText:require(path.join(__dirname,"../common/watch-providers")).text(require(path.join(__dirname,"../common/watch-providers")).parse(archiveDecode_(archiveField_(line,"watchProviders"))),noteText,activeLanguage_==="en"),
        titleDE:archiveDecode_(archiveField_(line,"titleDE")), titleEN:archiveDecode_(archiveField_(line,"titleEN")),
        note:noteText, flags:Number(archiveField_(line,"flags") || 0) || 0,
        manualFlags,
        manualTitle:Boolean(manualFlags & SERKAL_MANUAL_TITLE),
        manualDescDE:Boolean(manualFlags & SERKAL_MANUAL_DESC_DE),
        manualDescEN:Boolean(manualFlags & SERKAL_MANUAL_DESC_EN),
        manualStart:Boolean(manualFlags & SERKAL_MANUAL_START),
        manualDates:Boolean(manualFlags & SERKAL_MANUAL_DATES),
        manualEpisodes:Boolean(manualFlags & SERKAL_MANUAL_EPISODES),
        manualPoster:Boolean(manualFlags & SERKAL_MANUAL_POSTER),
        manualNotes:Boolean(manualFlags & SERKAL_MANUAL_NOTES),
        buttonPressed:seen, seen, status, statusText:archiveStatusText_(status), raw:String(line || ""),
        updated:updated.toISOString(), updatedMs:updated.getTime(), updatedText:updated.toLocaleString("de-DE")
    };
}

function archiveLoad_() {
    const folder = archiveFolderPath_();
    if (!folder) return { ok:false, message:bt_("ARCHIVE_FOLDER_UNSET"), daten:{entries:[],meta:{source:"no-folder"}}, count:0 };
    try {
        if (!archiveEnsureFolder_(folder)) return { ok:false, message:bt_("ARCHIVE_FOLDER_MISSING", { folder }), daten:{entries:[],meta:{source:"missing-folder"}}, count:0 };
        const entries = [];
        for (const fileName of archiveDataFiles_(folder)) {
            const fullPath = path.join(folder,fileName);
            const stats = fs.statSync(fullPath);
            const lines = fs.readFileSync(fullPath,"utf8").split(/\r?\n/).map(x=>String(x||"").trim()).filter(Boolean);
            for (const line of lines) {
                const entry = archiveEntryFromLine_(fileName,stats,line);
                if (entry) entries.push(entry);
            }
        }
        entries.sort((a,b) => (a.startDate && b.startDate && a.startDate !== b.startDate) ? a.startDate.localeCompare(b.startDate) : b.updatedMs-a.updatedMs);
        return { ok:true, daten:{entries,meta:{source:"local-rebuild",generatedAt:new Date().toISOString(),count:entries.length,folderPath:folder}}, count:entries.length };
    } catch (err) {
        return { ok:false, message:bt_("ARCHIVE_READ_FAILED", { error:err.message }), daten:{entries:[],meta:{source:"load-error"}}, count:0 };
    }
}

function archiveInsert_(payload) {
    try {
        const data = payload || {};
        if (data.mediaType === "movie") return archiveInsertMovie_(data);
        const title = String(data.titel || data.title || data.name || "").trim();
        const year = String(data.jahr || data.year || "").trim();
        const seasonNumber = Number(data.staffelNummer || data.seasonNumber || String(data.staffelLabel || data.seasonLabel || "").replace(/\D/g,""));
        const episodeCount = Number(data.episoden ?? data.episodes ?? data.episodeCount ?? 0) || 0;
        const tmdbId = Number(data.tmdbId || data.id || 0) || null;
        const dates = (Array.isArray(data.termindaten) ? data.termindaten : (Array.isArray(data.episodeDates) ? data.episodeDates : []))
            .map(x=>String(x||"")).filter(x=>/^\d{4}-\d{2}-\d{2}$/.test(x));
        if (!title) return { ok:false, message:bt_("TITLE_MISSING") };
        const provisional=!!data.announcementOnly || data.dateFlag==="ANNOUNCED";
        const announcedStart=require(path.join(__dirname,"../common/season-policy")).validDate(data.announcedStart||data.seasonStart)?String(data.announcedStart||data.seasonStart):"";
        if (!seasonNumber || (!provisional && (!dates.length && !episodeCount))) return { ok:false, message:bt_("ENTRY_INCOMPLETE") };
        const folder = archiveFolderPath_();
        if (!folder) return { ok:false, message:bt_("ARCHIVE_FOLDER_UNSET") };
        if (!archiveEnsureFolder_(folder)) return { ok:false, message:bt_("ARCHIVE_FOLDER_MISSING", { folder }) };
        const desiredFileName = archiveFileName_(title,year);
        const tmdbMatches = archiveFilesForTmdb_(folder, tmdbId);
        const desiredPath = path.join(folder, desiredFileName);
        const desiredLines = fs.existsSync(desiredPath)
            ? fs.readFileSync(desiredPath,"utf8").split(/\r?\n/).map(x=>String(x||"").trim()).filter(Boolean)
            : [];
        if (desiredLines.some(line => /^F;/i.test(line))) {
            return {ok:false, message:bt_("ARCHIVE_FILENAME_INVALID")};
        }
        const desiredHasOtherTmdb = desiredLines.some(line => {
            const lineId = Number(archiveField_(line,"tmdb") || 0);
            return lineId && tmdbId && lineId !== tmdbId;
        });
        const fileName = desiredHasOtherTmdb && tmdbMatches.length ? tmdbMatches[0].fileName : desiredFileName;
        const fullPath = path.join(folder,fileName);
        const label = "S" + String(seasonNumber).padStart(2,"0");
        const sources = tmdbMatches.slice();
        if (fs.existsSync(fullPath) && !sources.some(item => path.resolve(item.fullPath) === path.resolve(fullPath))) {
            sources.push({ fileName, fullPath, lines:fs.readFileSync(fullPath,"utf8").split(/\r?\n/).map(x=>String(x||"").trim()).filter(Boolean) });
        }
        const oldLines = archiveMergeLines_(sources);
        const oldLine = oldLines.find(x=>new RegExp("^"+label+"(?:\\b|;|\\|)","i").test(x)) || "";
        let flags = Number(archiveField_(oldLine,"flags") || 0) || 0;
        const manualFlags = Number(archiveField_(oldLine,"manualFlags") || 0) || 0;
        if(oldLine && (manualFlags & (SERKAL_MANUAL_CALENDAR | SERKAL_MANUAL_EPISODES))) return {ok:true,unchanged:true,archiv:archiveLoad_()};
        if(provisional && oldLine && archiveField_(oldLine,"announcementOnly")!=="1")return {ok:true,unchanged:true,archiv:archiveLoad_()};
        if(!provisional && oldLine && dates.length<archiveExpandDates_(archiveField_(oldLine,"dates").split(","),archiveField_(oldLine,"startOriginal")).length)return {ok:true,unchanged:true,archiv:archiveLoad_()};
        const oldNote = archiveField_(oldLine,"note");
        const oldStartDE = archiveField_(oldLine,"startDE");
        const oldDatesDE = archiveField_(oldLine,"datesDE");
        const oldOffsetDE = archiveField_(oldLine,"offsetDE");
        const descDE = String(data.descDE || "").trim();
        const descEN = String(data.descEN || "").trim();
        if (descDE && descEN) flags |= 32;
        const parts = [label];
        if(provisional)parts.push("startOriginal="+(announcedStart||archiveField_(oldLine,"startOriginal")));
        else if (dates.length) parts.push("startOriginal="+dates[0]);
        if (episodeCount) parts.push("eps="+(provisional?Math.max(episodeCount,Number(archiveField_(oldLine,"eps")||0)):episodeCount));
        if(provisional || archiveField_(oldLine,"announcementOnly")) parts.push("announcementOnly="+(provisional?"1":"0"));
        if (tmdbId) parts.push("tmdb="+tmdbId);
        parts.push("titleOriginal="+archiveEncode_(title));
        if (!provisional && dates.length) parts.push("dates="+archiveCompactDates_(dates).join(","));
        if (descDE) parts.push("descDE="+archiveEncode_(descDE));
        if (descEN) parts.push("descEN="+archiveEncode_(descEN));
        if (oldStartDE) parts.push("startDE="+oldStartDE);
        if (oldDatesDE) parts.push("datesDE="+oldDatesDE);
        if (oldOffsetDE !== "") parts.push("offsetDE="+oldOffsetDE);
        if (oldNote) parts.push("note="+oldNote);
        parts.push("flags="+flags);
        if (manualFlags) parts.push("manualFlags="+manualFlags);
        for (const field of ["watchProviders","titleDE","titleEN","announcements","continuationStatus","pressStatus","pressOverride","calendarLanguage","seen","buttonPressed"]) { const old=archiveField_(oldLine,field); if(old)parts.push(field+"="+old); }
        if(provisional){
            const parsed=require(path.join(__dirname,"../common/watch-providers")).parse(archiveDecode_(archiveField_(oldLine,"announcements")));
            const list=Array.isArray(parsed)?parsed:[];
            const old=list.find(a=>Number(a.season)===seasonNumber);
            const date=announcedStart||old?.date||"";
            const next={season:seasonNumber,date,title,language:activeLanguage_,episodeCount:Math.max(episodeCount,Number(archiveField_(oldLine,"eps")||0)),history:old?.history||[]};
            if(!old||old.date!==date)next.history=[...next.history,{capturedAt:new Date().toISOString().slice(0,10),from:old?.date||"",to:date}];
            const updated=list.filter(a=>Number(a.season)!==seasonNumber).concat(next);
            const at=parts.findIndex(x=>x.startsWith("announcements="));if(at>=0)parts.splice(at,1);
            parts.push("announcements="+archiveEncode_(JSON.stringify(updated)));
        }
        const newLine = parts.join("; ");
        const kept = oldLines.filter(x=>!new RegExp("^"+label+"(?:\\b|;|\\|)","i").test(x));
        kept.push(newLine);
        kept.sort((a,b)=>(Number((a.match(/^S(\d+)/i)||[])[1])||9999)-(Number((b.match(/^S(\d+)/i)||[])[1])||9999));
        const tempPath = fullPath+".serkal-tmp";
        fs.writeFileSync(tempPath,kept.join("\n")+"\n","utf8");
        fs.renameSync(tempPath,fullPath);
        const mergedFiles = [];
        for (const source of tmdbMatches) {
            if (path.resolve(source.fullPath) === path.resolve(fullPath)) continue;
            archiveMoveMergedSource_(folder, source.fileName);
            mergedFiles.push(source.fileName);
        }
        return { ok:true, message:bt_("ARCHIVE_SAVED", { file:fileName, season:label }), fileName, staffelLabel:label, mergedFiles, archiv:archiveLoad_() };
    } catch (err) {
        return { ok:false, message:bt_("ARCHIVE_SAVE_FAILED", { error:err.message }) };
    }
}


async function archiveDeleteSeries_(payload) {
    try {
        const data = payload || {};
        const fileName = String(data.fileName || "").trim();
        const selectedSeasonLabel = String(data.staffelLabel || data.seasonLabel || "").trim().toUpperCase();
        if (!fileName || path.basename(fileName) !== fileName || !fileName.toLowerCase().endsWith(".txt")) {
            return { ok:false, message:bt_("ARCHIVE_FILENAME_INVALID") };
        }
        if (selectedSeasonLabel && !/^S\d{1,2}$/.test(selectedSeasonLabel)) {
            return { ok:false, message:bt_("SEASON_LABEL_INVALID") };
        }

        const folder = archiveFolderPath_();
        if (!folder || !archiveEnsureFolder_(folder)) {
            return { ok:false, message:bt_("ARCHIVE_FOLDER_MISSING", { folder }) };
        }

        const fullPath = path.join(folder, fileName);
        if (!fs.existsSync(fullPath)) {
            return { ok:false, message:bt_("ARCHIVE_FILE_MISSING", { file:fileName }) };
        }

        const stats = fs.statSync(fullPath);
        if (!stats.isFile()) return { ok:false, message:bt_("ARCHIVE_NOT_FILE", { file:fileName }) };

        const lines = fs.readFileSync(fullPath, "utf8")
            .split(/\r?\n/)
            .map(line => String(line || "").trim())
            .filter(Boolean);
        const entries = lines
            .map(line => archiveEntryFromLine_(fileName, stats, line))
            .filter(Boolean);

        if (entries.length === 1 && entries[0].mediaType === "movie") {
            if (data.mediaType !== "movie") return {ok:false, message:bt_("ARCHIVE_FILENAME_INVALID")};
            fs.unlinkSync(fullPath);
            return {ok:true, fileName};
        }
        if (data.mediaType === "movie") return {ok:false, message:bt_("ARCHIVE_FILENAME_INVALID")};

        // The archive stores a whole series in one file. When the user deletes
        // one displayed season, preserve the newest other season in memory so
        // the existing whole-series calendar cleanup can still be reused.
        if (selectedSeasonLabel && !entries.some(entry => entry.staffelLabel === selectedSeasonLabel)) {
            return { ok:false, message:bt_("SEASON_NOT_FOUND", { value:selectedSeasonLabel }) };
        }
        const retainedEntry = selectedSeasonLabel
            ? entries
                .filter(entry => entry.staffelLabel !== selectedSeasonLabel)
                .sort((a,b) => Number(String(b.staffelLabel).replace(/\D/g,"")) - Number(String(a.staffelLabel).replace(/\D/g,"")))[0] || null
            : null;

        const settings = readSettings_();
        const calendarMode = String(settings.calendar.mode || "").toLowerCase();
        let calendarDeleted = 0;

        /*
         * Dieselbe Jahresgrenze wie beim Eintragen:
         * Nur Staffeln mit mindestens einem echten Termin und einem letzten Termin
         * im aktuellen Jahr oder spaeter konnten von SerKal in einen Kalender
         * geschrieben worden sein. Alte Serien duerfen beim Loeschen weder Google
         * noch einen ICS-Hinweis ausloesen.
         */
        const currentYear = new Date().getFullYear();
        const calendarEntries = entries.filter(entry => {
            const dates = Array.isArray(entry.activeDates) ? entry.activeDates : [];
            let lastDate = null;
            for (const iso of dates) {
                const parsed = new Date(String(iso || "") + "T00:00:00");
                if (Number.isNaN(parsed.getTime())) continue;
                if (!lastDate || parsed.getTime() > lastDate.getTime()) lastDate = parsed;
            }
            return Boolean(lastDate && lastDate.getFullYear() >= currentYear);
        });

        if (calendarEntries.length === 0 && (calendarMode === "google" || calendarMode === "ics")) {
            logWrite_("INFO", "DELETE", bt_("DELETE_NO_DATES"), {
                fileName,
                calendarMode,
                entryCount:entries.length
            });
        }

        if (calendarEntries.length > 0 && calendarMode === "ics" && !sessionMode_) {
            return {
                ok:false,
                message:bt_("DELETE_ICS_UNSUPPORTED")
            };
        }

        if (calendarEntries.length > 0 && calendarMode === "google" && !(typeof copyLocalMode_!=="undefined" && copyLocalMode_)) {
            const resolvedCalendar = await googleResolveSerkalCalendar_();
            const calendarId = String(resolvedCalendar.id || "").trim();

            for (const entry of calendarEntries) {
                const seasonNumber = Number(String(entry.staffelLabel || "").replace(/\D/g, ""));
                const dates = Array.isArray(entry.activeDates) ? entry.activeDates : [];
                const blocks = calendarBlocks_(dates);
                const actualEvents = new Map();

                /*
                 * 1.007f1: Nicht mehr bis zu zehn nur berechnete Event-IDs pro
                 * Termin ausprobieren. Google behaelt geloeschte IDs als
                 * Grabsteine; die alte Schleife erzeugte dadurch 404/410-Bursts
                 * und schliesslich ein 403 Rate Limit. Stattdessen werden zuerst
                 * die wirklich vorhandenen SerKal-Termine ermittelt.
                 */
                const managedEvents = await googleCalendarManagedSeasonEvents_(
                    calendarId,
                    entry.tmdbId,
                    seasonNumber
                );
                for (const event of managedEvents) {
                    const eventId = String(event && event.id || "");
                    if (eventId) actualEvents.set(eventId, event);
                }

                for (const block of blocks) {
                    const seasonLabel = "S" + calendarPad2_(seasonNumber);
                    const summary = String(entry.title || entry.titel || "") + " (" +
                        String(entry.year || entry.jahr || "") + ") " + seasonLabel + "E" +
                        calendarPad2_(block.eFrom) +
                        (block.eTo !== block.eFrom ? ("–E" + calendarPad2_(block.eTo)) : "");
                    const legacyEvents = await googleCalendarFindSummaryAnywhere_(calendarId, summary);
                    for (const event of legacyEvents) {
                        const eventId = String(event && event.id || "");
                        if (eventId) actualEvents.set(eventId, event);
                    }
                }

                for (const eventId of actualEvents.keys()) {
                    const result = await googleCalendarApi_("DELETE", calendarId, eventId, null);
                    if (result.ok) {
                        calendarDeleted++;
                        continue;
                    }
                    // Zwischen Suche und DELETE bereits entfernt = Zielzustand erreicht.
                    if (result.status === 404 || result.status === 410) continue;
                    const detail = result.data && (result.data.error && result.data.error.message || result.data.error_description);
                    logWrite_("ERROR", "GOOGLE", bt_("DELETE_GOOGLE_EVENT_FAILED"), {
                        fileName,
                        httpStatus:Number(result.status || 0),
                        googleMessage:String(detail || "")
                    });
                    return googleCalendarPublicFailure_({
                        action:"delete",
                        message:bt_("DELETE_GOOGLE_UNAVAILABLE")
                    });
                }

                logWrite_("INFO", "DELETE", bt_("DELETE_GOOGLE_IDS_DONE"), {
                    fileName,
                    staffel:String(entry.staffelLabel || ""),
                    gefunden:actualEvents.size
                });
            }
        }

        if (retainedEntry) {
            // No backup file is created. The retained archive row is held only
            // in memory while the old calendar events are removed, then the
            // same series file is rewritten with that one newest remaining row.
            fs.writeFileSync(fullPath, String(retainedEntry.raw || "").trim() + "\n", "utf8");
        } else {
            fs.unlinkSync(fullPath);
        }

        let calendarRestored = null;
        if (retainedEntry && calendarMode === "google" && !copyLocalMode_ &&
            Array.isArray(retainedEntry.activeDates) && retainedEntry.activeDates.length) {
            calendarRestored = await googleCalendarInsertSeason_({
                titel:retainedEntry.title || retainedEntry.titel,
                jahr:retainedEntry.year || retainedEntry.jahr,
                staffelLabel:retainedEntry.staffelLabel,
                tmdbId:retainedEntry.tmdbId,
                episoden:retainedEntry.episoden,
                termindaten:retainedEntry.activeDates
            });
        }
        const loaded = archiveLoad_();
        return {
            ok:true,
            message:retainedEntry
                ? bt_("SEASON_DELETED_RETAINED", { season:retainedEntry.staffelLabel })
                : bt_("SERIES_DELETED", { file:fileName }),
            fileName,
            deletedSeasonLabel:selectedSeasonLabel || "",
            retainedSeasonLabel:retainedEntry ? retainedEntry.staffelLabel : "",
            calendarMode:calendarMode || "none",
            calendarDeleted,
            calendarRestored,
            daten:loaded.daten,
            count:loaded.count
        };
    } catch (err) {
        const technical = String(err && err.message || err);
        if (/google|oauth|calendar|client.?id|google_oauth_client\.json/i.test(technical)) {
            logWrite_("ERROR", "GOOGLE", bt_("DELETE_GOOGLE_FAILED"), {
                fehler:technical,
                fileName:String(payload && payload.fileName || "")
            });
            return googleCalendarPublicFailure_({
                action:"delete",
                message:bt_("DELETE_GOOGLE_UNAVAILABLE")
            });
        }
        return { ok:false, message:bt_("DELETE_FAILED", { error:technical }) };
    }
}

function archiveSetField_(line, key, value) {
    const escaped = String(key || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("((?:^|[;|]\\s*)" + escaped + "=)[^;|]*", "i");
    if (re.test(line)) return String(line).replace(re, "$1" + String(value));
    const delimiter = String(line).includes(";") ? "; " : " | ";
    return String(line).trim() + delimiter + String(key) + "=" + String(value);
}

async function archiveSaveChanges_(dirtyMap) {
    try {
        const changes = dirtyMap && typeof dirtyMap === "object" ? Object.values(dirtyMap) : [];
        if (!changes.length) return { ok:true, savedCount:0, daten:archiveLoad_().daten };

        const folder = archiveFolderPath_();
        if (!folder || !archiveEnsureFolder_(folder)) return { ok:false, message:bt_("ARCHIVE_FOLDER_MISSING", { folder }) };

        let savedCount = 0;
        const byFile = new Map();
        for (const patch of changes) {
            const fileName = String(patch && patch.fileName || "").trim();
            const staffelLabel = String(patch && patch.staffelLabel || "").trim().toUpperCase();
            if (!fileName || path.basename(fileName) !== fileName || !fileName.toLowerCase().endsWith(".txt")) {
                return { ok:false, message:bt_("ARCHIVE_FILENAME_INVALID") };
            }
            if (patch?.mediaType !== "movie" && !/^S\d{1,2}$/.test(staffelLabel)) return { ok:false, message:bt_("SEASON_LABEL_INVALID") };
            if (!byFile.has(fileName)) byFile.set(fileName, []);
            byFile.get(fileName).push(Object.assign({}, patch, { staffelLabel }));
        }

        for (const [fileName, patches] of byFile.entries()) {
            const fullPath = path.join(folder, fileName);
            if (!fs.existsSync(fullPath)) return { ok:false, message:bt_("ARCHIVE_FILE_MISSING", { file:fileName }) };
            const original = fs.readFileSync(fullPath, "utf8");
            const hadFinalNewline = /\r?\n$/.test(original);
            const lines = original.split(/\r?\n/);
            let changed = false;

            for (const patch of patches) {
                const movie = patch.mediaType === "movie";
                const lineIndex = movie
                    ? lines.findIndex(line => archiveEntryFromLine_(fileName, null, line)?.mediaType === "movie")
                    : lines.findIndex(line => new RegExp("^" + patch.staffelLabel + "(?:\\b|;|\\|)", "i").test(String(line || "").trim()));
                if (lineIndex < 0) return { ok:false, message:bt_("SEASON_NOT_FOUND", { value:fileName + " / " + patch.staffelLabel }) };

                let line = String(lines[lineIndex] || "").trim();
                const previousEntry = archiveEntryFromLine_(fileName, fs.statSync(fullPath), line);
                if (Object.prototype.hasOwnProperty.call(patch, "seen")) {
                    line = archiveSetField_(line, "seen", Number(patch.seen) === 1 ? "1" : "0");
                }
                if (["A","V","E","O",""].includes(patch.pressOverride)) {
                    line = archiveSetField_(line,"pressOverride",patch.pressOverride);
                }
                if (patch.pressStatus && ["A","V","E"].includes(patch.pressStatus.code) &&
                    /^\d{4}-\d{2}-\d{2}$/.test(patch.pressStatus.date) &&
                    serienjunkiesUrl_(patch.pressStatus.url)) {
                    line = archiveSetField_(line,"pressStatus",archiveEncode_(JSON.stringify(patch.pressStatus)));
                }
                if (movie) {
                    if (Object.prototype.hasOwnProperty.call(patch, "note")) {
                        line = archiveSetField_(line, "note", archiveEncode_(patch.note || ""));
                    }
                    if (line !== lines[lineIndex].trim()) {
                        lines[lineIndex] = line;
                        changed = true;
                        savedCount++;
                    }
                    continue;
                }
                if (Object.prototype.hasOwnProperty.call(patch, "note")) {
                    const noteText = String(patch.note || "");
                    line = archiveSetField_(line, "note", archiveEncode_(noteText));

                    /*
                     * Nur ausdrücklich erkannte Steuerzeilen werden fachlich
                     * ausgewertet. Beliebiger übriger Notiztext bleibt frei.
                     */
                    const startOriginal = archiveField_(line, "startOriginal") || archiveField_(line, "start");
                    const datesOriginal = archiveExpandDates_(
                        archiveField_(line, "dates").split(",").filter(Boolean),
                        startOriginal
                    );
                    const noteRule = archiveParseNoteRules_(noteText, startOriginal, datesOriginal);
                    let manualFlags = Number(archiveField_(line, "manualFlags") || 0) || 0;
                    manualFlags |= SERKAL_MANUAL_NOTES;
                    if (noteRule.rule) {
                        manualFlags |= SERKAL_MANUAL_CALENDAR;
                        line = archiveSetField_(line, "datesDE", archiveCompactDates_(noteRule.datesDE).join(","));
                        line = archiveSetField_(line, "startDE", noteRule.startDE);
                        if (noteRule.rule === "OffsetDE") {
                            line = archiveSetField_(line, "offsetDE", String(noteRule.offsetDE));
                        } else {
                            line = archiveSetField_(line, "offsetDE", "");
                        }
                        line = archiveSetField_(line, "manualFlags", String(manualFlags));
                        logWrite_("INFO", "NOTES", bt_("NOTES_RULE_EVALUATED"), {
                            fileName,
                            staffelLabel:patch.staffelLabel,
                            regel:noteRule.rule,
                            offsetDE:noteRule.offsetDE,
                            termineDE:noteRule.datesDE.length
                        });
                    } else {
                        // Removing an offset restores the original dates; ordinary notes
                        // must not retain an invisible, previously applied offset.
                        if (archiveField_(line, "offsetDE") !== "") {
                            line = archiveSetField_(line, "datesDE", "");
                            line = archiveSetField_(line, "startDE", "");
                            line = archiveSetField_(line, "offsetDE", "");
                            manualFlags &= ~SERKAL_MANUAL_CALENDAR;
                        }
                        line = archiveSetField_(line, "manualFlags", String(manualFlags));
                    }
                }
                if (line !== String(lines[lineIndex] || "").trim()) {
                    const nextEntry = archiveEntryFromLine_(fileName, fs.statSync(fullPath), line);
                    if (previousEntry && nextEntry &&
                        JSON.stringify(previousEntry.termindaten) !== JSON.stringify(nextEntry.termindaten)) {
                        const calendar = (typeof copyLocalMode_!=="undefined" && copyLocalMode_) ? {ok:true,queued:true} : await maintenanceSyncCalendar_({ payload:{
                            titel:nextEntry.titel, jahr:nextEntry.jahr,
                            staffelNummer:Number(nextEntry.staffelLabel.replace(/\D/g, "")),
                            tmdbId:nextEntry.tmdbId, episoden:nextEntry.episoden,
                            termindaten:nextEntry.termindaten
                        } });
                        if (calendar && (calendar.protected || Number(calendar.protectedEvents || 0))) {
                            throw new Error(bt_("MAINT_MANUAL_PROTECTED"));
                        }
                    }
                    lines[lineIndex] = line;
                    changed = true;
                    savedCount++;
                }
            }

            if (changed) {
                const text = lines.join("\n").replace(/\n+$/, "") + (hadFinalNewline ? "\n" : "");
                const tempPath = fullPath + ".serkal-tmp";
                fs.writeFileSync(tempPath, text, "utf8");
                fs.renameSync(tempPath, fullPath);
            }
        }

        const loaded = archiveLoad_();
        if (!loaded.ok) return loaded;
        return { ok:true, savedCount, daten:loaded.daten, count:loaded.count };
    } catch (err) {
        return { ok:false, message:bt_("ARCHIVE_CHANGES_FAILED", { error:err.message }) };
    }
}

const legacyTmdbPilot = process.env.SERKAL_LOCAL_TMDB_PILOT === "1";
let useLocalTmdbPilot = false;
function pilotAccessFile_() {
    return path.join(app.getPath("userData"), "serkal-access.json");
}

function restorePilotAccess_() {
    try {
        useLocalTmdbPilot = JSON.parse(fs.readFileSync(pilotAccessFile_(), "utf8")).active === true;
    } catch (error) {
        if (error.code !== "ENOENT" || process.platform !== "win32" || !safeStorage.isEncryptionAvailable()) return;
        try {
            const oldFile = path.join(app.getPath("userData"), "serkal-pilot-access.bin");
            const saved = JSON.parse(safeStorage.decryptString(fs.readFileSync(oldFile)));
            useLocalTmdbPilot = saved.active === true;
        } catch {}
    }
}

function setPilotAccess_(active) {
    const file = pilotAccessFile_();
    fs.mkdirSync(path.dirname(file), { recursive:true });
    fs.writeFileSync(file + ".tmp", JSON.stringify({ active }), "utf8");
    fs.renameSync(file + ".tmp", file);
    useLocalTmdbPilot = active;
}

function hostedPilotRequest_(pathname, params) {
    const url = new URL("https://serkal.de/serkal-tmdb.php");
    const movieDetails = /^\/movie\/(\d+)$/.exec(pathname);
    const tv = /^\/tv\/(\d+)(?:(?:\/season\/(\d+))|(\/watch\/providers))?$/.exec(pathname);
    if (pathname === "/configuration") {
        url.searchParams.set("route", "search");
        url.searchParams.set("query", "The White Lotus");
    } else if (pathname === "/search/tv" || pathname === "/search/movie") {
        const movie = pathname === "/search/movie";
        url.searchParams.set("route", movie ? "search_movie" : "search");
        url.searchParams.set("query", params.query);
        if (params.page) url.searchParams.set("page", params.page);
        const yearKey = movie ? "year" : "first_air_date_year";
        if (params[yearKey]) url.searchParams.set(yearKey, params[yearKey]);
    } else if (movieDetails) {
        url.searchParams.set("route", "movie");
        url.searchParams.set("id", movieDetails[1]);
    } else if (tv) {
        url.searchParams.set("route", tv[3] ? "providers" : tv[2] === undefined ? "series" : "season");
        url.searchParams.set("id", tv[1]);
        if (tv[2] !== undefined) url.searchParams.set("season", tv[2]);
    } else {
        return null;
    }
    if (params.language) url.searchParams.set("language", params.language);
    return url;
}

async function tmdbRequest_(pathname, params, apiKeyOverride, usePilot = useLocalTmdbPilot) {
    const throughPilot = usePilot && apiKeyOverride === undefined;
    const hosted = throughPilot && !legacyTmdbPilot;
    const externalPilot = throughPilot && !hosted && legacyTmdbPilot;
    const apiKey = throughPilot ? "" : String(apiKeyOverride || readTmdbKey_()).trim();
    if (!hosted && !externalPilot && !apiKey) return { ok:false, code:"TMDB_KEY_MISSING", message:bt_("TMDB_NOT_CONFIGURED") };

    const url = hosted ? hostedPilotRequest_(pathname, params || {}) :
        new URL((externalPilot ? "http://127.0.0.1:8787" : "https://api.themoviedb.org/3") + pathname);
    if (!url) return { ok:false, code:"TMDB_PILOT_UNSUPPORTED", message:"TMDB route unavailable in the SerKal pilot." };

    const tmdbHeaders = { accept:"application/json" };
    if (!hosted) {
        if (/^[a-fA-F0-9]{32}$/.test(apiKey)) url.searchParams.set("api_key", apiKey);
        else if (apiKey) tmdbHeaders.Authorization = "Bearer " + apiKey;
        for (const [key, value] of Object.entries(params || {})) {
            if (value !== undefined && value !== null && String(value) !== "") url.searchParams.set(key, String(value));
        }
    }

    try {
        const response = await fetch(url, { headers:tmdbHeaders, signal:AbortSignal.timeout(20000), redirect:"error" });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            const code = (response.status === 401) ? "TMDB_KEY_INVALID" : "TMDB_HTTP";
            return { ok:false, code, status:response.status, message:(data && data.status_message) || "TMDB-Anfrage fehlgeschlagen." };
        }
        if (hosted && (!data || typeof data !== "object" || Array.isArray(data) ||
            (pathname === "/configuration" && !Array.isArray(data.results)))) {
            return { ok:false, code:"TMDB_HTTP", message:"Invalid response from the SerKal pilot." };
        }
        return { ok:true, data };
    } catch (_err) {
        return { ok:false, code:"NETWORK", message:bt_("NETWORK_TMDB") };
    }
}

function tmdbLang_(lang) {
    return String(lang || "").toLowerCase().startsWith("en") ? "en-US" : "de-DE";
}

function normTitle_(value) {
    return String(value || "")
        .toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function parseYear_(value) {
    const m = String(value == null ? "" : value).trim().match(/^(\d{4})$/);
    return m ? m[1] : "";
}

function yearFromDate_(value) {
    const m = String(value || "").match(/^(\d{4})/);
    return m ? m[1] : "";
}

function parseSeason_(value) {
    const m = String(value == null ? "" : value).trim().match(/^(?:S)?\s*0*([1-9]\d*)$/i);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function parseIdMode_(value) {
    const m = String(value || "").trim().match(/^(?:#\s*(\d{1,10})|(\d{5,8}))\s*(?:[,;\s]+(?:S)?\s*0*([1-9]\d*))?\s*$/i);
    if (!m) return null;
    const id = Number(m[1] || m[2]);
    if (!Number.isFinite(id) || id <= 0) return null;
    const season = m[3] ? Number(m[3]) : null;
    return { id, season:(season && Number.isFinite(season) && season > 0) ? season : null };
}

function pad2_(n) { return String(Number(n || 0)).padStart(2, "0"); }

function dateInt_(value) {
    const m = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? Number(m[1] + m[2] + m[3]) : 0;
}

function todayInt_() {
    const d = new Date();
    return Number(String(d.getFullYear()) + String(d.getMonth()+1).padStart(2,"0") + String(d.getDate()).padStart(2,"0"));
}

async function tmdbTvDetails_(id, lang) {
    return tmdbRequest_("/tv/" + encodeURIComponent(String(id)), {
        language:tmdbLang_(lang),
        append_to_response:"translations,alternative_titles"
    });
}

async function tmdbSeasonDetails_(id, seasonNumber, lang) {
    return tmdbRequest_("/tv/" + encodeURIComponent(String(id)) + "/season/" + encodeURIComponent(String(seasonNumber)), { language:tmdbLang_(lang) });
}

async function tmdbPoster_(id, lang) {
    const tvId = Number(id || 0);
    if (!Number.isFinite(tvId) || tvId <= 0) return { ok:false, nopic:true, message:bt_("TMDB_ID_MISSING") };

    const details = await tmdbTvDetails_(tvId, lang);
    if (!details.ok) return details;

    const posterPath = String(details.data && details.data.poster_path || "").trim();
    if (!posterPath) return { ok:true, nopic:true, tmdbId:tvId };

    try {
        const url = "https://image.tmdb.org/t/p/w342" + posterPath;
        const response = await fetch(url, { headers:{ accept:"image/*" } });
        if (!response.ok) return { ok:false, nopic:true, message:bt_("TMDB_POSTER_FAILED") };
        const mime = String(response.headers.get("content-type") || "image/jpeg").split(";")[0];
        const bytes = Buffer.from(await response.arrayBuffer());
        return {
            ok:true,
            nopic:false,
            tmdbId:tvId,
            posterPath,
            dataUrl:"data:" + mime + ";base64," + bytes.toString("base64")
        };
    } catch (_err) {
        return { ok:false, nopic:true, message:bt_("TMDB_IMAGE_NETWORK") };
    }
}

function analyseSeason_(seasonJson, metadata={}) {
    return require(path.join(__dirname,"../common/season-policy")).evaluate(seasonJson || {}, metadata);
}

function seasonEpisodeCount_(seasons, seasonNumber) {
    const row = (Array.isArray(seasons) ? seasons : []).find(s => s && Number(s.season_number) === Number(seasonNumber));
    return row ? Number(row.episode_count || 0) : 0;
}

async function pickSeasonWithDates_(tvId, seasons, seasonOverride, lang) {
    const seasonMeta = (Array.isArray(seasons) ? seasons : [])
        .map(s => ({
            seasonNumber:Number(s && s.season_number || 0),
            episodeCount:Number(s && s.episode_count || 0),
            airDate:String(s && s.air_date || "")
        }))
        .filter(s => Number.isFinite(s.seasonNumber) && s.seasonNumber > 0)
        .sort((a,b) => a.seasonNumber - b.seasonNumber);

    const newestSeason = seasonMeta.length ? seasonMeta[seasonMeta.length-1].seasonNumber : 1;
    const requested = Number(seasonOverride || 0);
    const target=requested>0?requested:newestSeason;
    const meta=(Array.isArray(seasons)?seasons:[]).find(s=>Number(s.season_number)===target)||{};
    const seasonRes=await tmdbSeasonDetails_(tvId,target,lang);
    const a=analyseSeason_(seasonRes.ok?seasonRes.data:{},meta);
    const picked={...a,seasonNumber:target,seasonLabel:"S"+pad2_(target)};

    const futureSeasons = seasonMeta
        .filter(s => s.seasonNumber > Number(picked.seasonNumber || 0))
        .map(s => ({
            seasonNumber:s.seasonNumber,
            seasonLabel:"S" + pad2_(s.seasonNumber),
            status:"ANNOUNCED",
            episodeCount:Number.isFinite(s.episodeCount) ? s.episodeCount : 0,
            airDate:s.airDate || ""
        }));

    picked.maxSeasonNumber = newestSeason;
    picked.futureSeasonsCount = futureSeasons.length;
    picked.futureSeasons = futureSeasons;
    picked.operatingSeasonNumber = picked.seasonNumber;
    return picked;
}

function rankForDates_(seasonStart, episodeDates) {
    const today = todayInt_();
    let nextFuture = 0;
    let lastSeen = 0;
    for (const date of Array.isArray(episodeDates) ? episodeDates : []) {
        const di = dateInt_(date);
        if (!di) continue;
        if (di >= today && (!nextFuture || di < nextFuture)) nextFuture = di;
        if (di > lastSeen) lastSeen = di;
    }
    const startInt = dateInt_(seasonStart);
    if (!nextFuture && startInt && startInt >= today) nextFuture = startInt;
    if (!lastSeen && startInt) lastSeen = startInt;
    return { group:nextFuture ? 0 : 1, key:nextFuture ? nextFuture : (99999999-lastSeen) };
}

async function buildHit_(id, fallback, detDE, detEN, seasonOverride, searchLang) {
    const seasons = detDE && Array.isArray(detDE.seasons) && detDE.seasons.length ? detDE.seasons : (detEN && Array.isArray(detEN.seasons) ? detEN.seasons : []);
    const pick = await pickSeasonWithDates_(id, seasons, seasonOverride, searchLang);
    const rank = rankForDates_(pick.seasonStart, pick.episodeDates);
    const titles = tmdbTitle.resolve(detDE, detEN, fallback, searchLang);
    const selectedTitle = searchLang === "en" ? titles.en : titles.de;
    return {
        _rankGroup:rank.group,
        _rankKey:rank.key,
        id,
        tmdbId:id,
        name:selectedTitle,
        title:selectedTitle,
        nameDE:titles.de,
        titleDE:titles.de,
        nameEN:titles.en,
        titleEN:titles.en,
        originalName:titles.original,
        year:yearFromDate_((detDE && detDE.first_air_date) || (detEN && detEN.first_air_date) || (fallback && fallback.first_air_date) || ""),
        posterPath:(detDE && detDE.poster_path) || (detEN && detEN.poster_path) || (fallback && fallback.poster_path) || "",
        poster_path:(detDE && detDE.poster_path) || (detEN && detEN.poster_path) || (fallback && fallback.poster_path) || "",
        seasonNumber:pick.seasonNumber,
        staffelNummer:pick.seasonNumber,
        seasonLabel:"S" + pad2_(pick.seasonNumber),
        staffelLabel:"S" + pad2_(pick.seasonNumber),
        seasonStart:pick.seasonStart,
        start:pick.seasonStart,
        episodeCount:pick.episodeCount,
        episodes:pick.episodeCount,
        episoden:pick.episodeCount,
        episodeDates:pick.episodeDates,
        termindaten:pick.episodeDates,
        announcementOnly:pick.announcementOnly,
        announcedStart:pick.announcedStart,
        dateFlag:pick.dateFlag || "",
        placeholderStart:pick.placeholderStart || "",
        futureSeasonsCount:pick.futureSeasonsCount || 0,
        futureSeasons:Array.isArray(pick.futureSeasons) ? pick.futureSeasons : [],
        maxSeasonNumber:pick.maxSeasonNumber || pick.seasonNumber,
        descDE:String(detDE && detDE.overview || "").trim(),
        descEN:String(detEN && detEN.overview || "").trim()
    };
}

async function serkalSearchComplete_(query, lang, options) {
    const qRaw = String(query || "").trim();
    if (!qRaw) return { ok:false, code:"NO_QUERY", message:bt_("SERIES_TITLE_MISSING") };
    const o = options || {};
    const yearOverride = parseYear_(o.yearOverride || o.year || "");
    const seasonOverride = parseSeason_(o.seasonOverride || o.season || "");
    const searchLang = tmdbLang_(lang).startsWith("en") ? "en" : "de";
    const idMode = parseIdMode_(qRaw);

    if (idMode) {
        const [deRes,enRes] = await Promise.all([tmdbTvDetails_(idMode.id,"de"), tmdbTvDetails_(idMode.id,"en")]);
        if (!deRes.ok && !enRes.ok) return deRes.ok ? enRes : deRes;
        const hit = await buildHit_(idMode.id, null, deRes.data || null, enRes.data || null, idMode.season || seasonOverride, searchLang);
        return { ok:true, anzahl:1, results:[hit], treffer:[hit], daten:[hit] };
    }

    const searchRes = await tmdbRequest_("/search/tv", { query:qRaw, language:tmdbLang_(searchLang), include_adult:"false", page:"1" });
    if (!searchRes.ok) return searchRes;
    let hits = Array.isArray(searchRes.data && searchRes.data.results) ? searchRes.data.results : [];

    const qNorm = normTitle_(qRaw);
    const exact = hits.filter(h => normTitle_(h && h.name) === qNorm);
    if (exact.length) hits = exact;
    else {
        const begins = hits.filter(h => {
            const n = normTitle_(h && h.name);
            return n === qNorm || n.startsWith(qNorm + " ");
        });
        if (begins.length) hits = begins;
    }

    if (yearOverride) hits = hits.filter(h => yearFromDate_(h && h.first_air_date) === yearOverride);

    const candidateLimit = Math.min(hits.length, 12);
    const detailed = [];
    for (let i=0; i<candidateLimit; i++) {
        const h = hits[i];
        if (!h || !h.id) continue;
        const [deRes,enRes] = await Promise.all([tmdbTvDetails_(h.id,"de"), tmdbTvDetails_(h.id,"en")]);
        if (!deRes.ok && !enRes.ok) continue;
        const detDE = deRes.data || null;
        const detEN = enRes.data || null;
        if (yearOverride) {
            const y = yearFromDate_((detDE && detDE.first_air_date) || (detEN && detEN.first_air_date) || h.first_air_date || "");
            if (y !== yearOverride) continue;
        }
        detailed.push(await buildHit_(h.id, h, detDE, detEN, seasonOverride, searchLang));
    }

    detailed.sort((a,b) => {
        if (a._rankGroup !== b._rankGroup) return a._rankGroup - b._rankGroup;
        if (a._rankKey !== b._rankKey) return a._rankKey - b._rankKey;
        return Number(b.year || 0) - Number(a.year || 0);
    });

    const out = detailed.slice(0,3).map(x => {
        const copy = Object.assign({}, x);
        delete copy._rankGroup;
        delete copy._rankKey;
        return copy;
    });
    return { ok:true, anzahl:out.length, results:out, treffer:out, daten:out };
}

function matchesMovieSubtitle_(query, candidate) {
    const normalizeSubtitle = value => normTitle_(String(value || "").replace(/:\s*the\s+/i, ": ")).split(" ");
    const wanted = normalizeSubtitle(query);
    const actual = normalizeSubtitle(candidate);
    if (wanted.length !== actual.length || wanted[0] !== actual[0]) return false;

    return wanted.every((word, index) => {
        const other = actual[index];
        if (word === other) return true;
        if (Math.max(word.length, other.length) < 4 || Math.abs(word.length - other.length) > 2) return false;
        let previous = Array.from({ length:other.length + 1 }, (_, column) => column);
        for (let row = 1; row <= word.length; row++) {
            const next = [row];
            for (let column = 1; column <= other.length; column++) {
                next[column] = Math.min(next[column - 1] + 1, previous[column] + 1,
                    previous[column - 1] + Number(word[row - 1] !== other[column - 1]));
            }
            previous = next;
        }
        return previous[other.length] <= 2;
    });
}

async function searchDesktopMedia_(mediaType, params, year, pageLimit = 500) {
    const title = params.query;
    const movie = mediaType === "movie";
    const path = "/search/" + mediaType;
    const filters = { ...params, [movie ? "year" : "first_air_date_year"]:year };
    let first = await tmdbRequest_(path, { ...filters, page:"1" });
    if (!first.ok) return first;

    // Try the English catalogue when the translated title search finds nothing.
    if (movie && filters.language !== "en-US" && Array.isArray(first.data?.results) && !first.data.results.length) {
        filters.language = "en-US";
        first = await tmdbRequest_(path, { ...filters, page:"1" });
        if (!first.ok) return first;
    }

    let narrowMovieMatches = false;
    const subtitleSeparator = title.indexOf(":");
    if (movie && Array.isArray(first.data?.results) && !first.data.results.length && subtitleSeparator > 0) {
        filters.query = title.slice(0, subtitleSeparator).trim();
        if (filters.query) {
            narrowMovieMatches = true;
            first = await tmdbRequest_(path, { ...filters, page:"1" });
            if (!first.ok) return first;
        }
    }

    if (movie && pageLimit === 1 && Array.isArray(first.data?.results) && !first.data.results.length) {
        const firstWord = title.split(/[\s:]+/, 1)[0];
        if (firstWord.length >= 2 && firstWord !== filters.query) {
            filters.query = firstWord;
            narrowMovieMatches = false;
            first = await tmdbRequest_(path, { ...filters, page:"1" });
            if (!first.ok) return first;
        }
    }

    const hits = new Map();
    function collect(data) {
        for (const row of Array.isArray(data?.results) ? data.results : []) {
            const id = Number(row?.id);
            const name = movie ? row?.title || row?.original_title : row?.name || row?.original_name;
            const start = movie ? row?.release_date : row?.first_air_date;
            const hitYear = yearFromDate_(start);
            if (!id || !name || hits.has(id) || (year && hitYear !== year)) continue;
            if (narrowMovieMatches && pageLimit !== 1 && ![row.title, row.original_title].some(candidate =>
                matchesMovieSubtitle_(title, candidate))) continue;
            hits.set(id, {
                id, tmdbId:id, mediaType, name, title:name, year:hitYear, start,
                originalName:movie ? row.original_title : row.original_name,
                descDE:filters.language === "de-DE" ? row.overview || "" : "",
                descEN:filters.language === "en-US" ? row.overview || "" : "",
                posterPath:row.poster_path || "",
                needsSeriesDetails:!movie
            });
        }
    }
    collect(first.data);
    const pages = Math.min(pageLimit, Number(first.data?.total_pages) || 1);
    let incomplete = false;
    for (let page = 2; page <= pages; page += 4) {
        const batch = await Promise.all(Array.from({ length:Math.min(4, pages - page + 1) }, (_, index) =>
            tmdbRequest_(path, { ...filters, page:String(page + index) })));
        for (const response of batch) {
            if (response.ok) collect(response.data);
            else incomplete = true;
        }
    }
    return { ok:true, results:[...hits.values()], incomplete };
}

async function searchDesktopTitles_(query, lang, options = {}) {
    const title = String(query || "").trim();
    const movieId = options.includeMovies && /^movie:([1-9]\d{0,9})$/.exec(title);
    if (movieId) {
        const movie = await tmdbMovieDetails_(Number(movieId[1]), lang);
        if (!movie.ok) return movie;
        return { ok:true, results:[movie.result] };
    }
    if (!title || parseIdMode_(title) || !options.includeMovies) {
        return serkalSearchComplete_(query, lang, options);
    }

    const year = parseYear_(options.yearOverride || options.year);
    const params = { query:title, language:tmdbLang_(lang), include_adult:"false" };

    if (options.mediaType === "tv" || options.mediaType === "movie") {
        return searchDesktopMedia_(options.mediaType, params, year);
    }

    const [series, movies] = await Promise.all([
        searchDesktopMedia_("tv", params, year), searchDesktopMedia_("movie", params, year)
    ]);
    if (!series.ok && !movies.ok) return series;
    const out = [...(series.results || []), ...(movies.results || [])];
    return { ok:true, anzahl:out.length, results:out, treffer:out, daten:out,
        incomplete:!series.ok || !movies.ok || series.incomplete || movies.incomplete };
}

async function tmdbMovieDetails_(id, lang) {
    if (!Number.isInteger(id) || id < 1 || id > 9999999999) return { ok:false };
    const language = tmdbLang_(lang);
    const path = "/movie/" + id;
    const response = await tmdbRequest_(path, { language, append_to_response:"translations" });
    if (!response.ok) return response;
    const row = response.data;
    const translations = row?.translations?.translations;
    const overviewFor = locale => {
        const [code, country] = locale.split("-");
        const localized = (Array.isArray(translations) ? translations : []).filter(item =>
            item.iso_639_1 === code && String(item.data?.overview || "").trim());
        return (localized.find(item => item.iso_3166_1 === country) || localized[0])?.data.overview ||
            (code === row?.original_language ? row?.overview || "" : "");
    };
    const name = row?.title || row?.original_title;
    if (!name) return { ok:false };
    return { ok:true, result:{
        id, tmdbId:id, mediaType:"movie", name, title:name,
        titleDE:language === "de-DE" ? name : "", titleEN:language === "en-US" ? name : "",
        year:yearFromDate_(row.release_date), start:row.release_date,
        descDE:overviewFor("de-DE"), descEN:overviewFor("en-US"),
        posterPath:row.poster_path || "", hasMovieDetails:true
    } };
}

async function tmdbSuggestDesktop_(query, lang, mediaType) {
    const title = String(query || "").trim();
    if (title.length < 2) return { ok:true, results:[] };
    const [tv, movies] = await Promise.all([
        mediaType === "movie" ? { ok:true, results:[] } : tmdbSuggestTv_(title, lang),
        mediaType === "tv" ? { ok:true, results:[] } :
            searchDesktopMedia_("movie", { query:title, language:tmdbLang_(lang), include_adult:"false" }, "", 1)
    ]);
    if (!tv.ok && (mediaType === "tv" || !movies.ok)) return tv;
    if (!movies.ok && mediaType === "movie") return movies;
    const series = tv.results || [];
    const films = movies.results || [];
    const queryText = normTitle_(title);
    const rank = item => {
        const titles = [item.name, item.originalName];
        if (titles.some(name => normTitle_(name) === queryText)) return 0;
        if (titles.some(name => normTitle_(name).startsWith(queryText) || matchesMovieSubtitle_(title, name))) return 1;
        return 2;
    };
    films.sort((a, b) => rank(a) - rank(b));
    const tvSlots = Math.max(3, 6 - films.length);
    const filmSlots = Math.max(3, 6 - series.length);
    return { ok:true, results:[...series.slice(0, tvSlots), ...films.slice(0, filmSlots)] };
}

async function tmdbSuggestTv_(query, lang) {
    const qRaw = String(query || "").trim();
    if (qRaw.length < 2) return { ok:true, results:[] };
    const searchRes = await tmdbRequest_("/search/tv", {
        query:qRaw, language:tmdbLang_(lang), include_adult:"false", page:"1"
    });
    if (!searchRes.ok) return searchRes;
    const rows = Array.isArray(searchRes.data && searchRes.data.results) ? searchRes.data.results.slice() : [];
    // Weitere Treffer berücksichtigen, bevor die sichtbare Liste gekürzt wird.
    const pages = Math.min(3, Number(searchRes.data && searchRes.data.total_pages || 1));
    const more = await Promise.all(Array.from({ length:Math.max(0, pages - 1) }, (_, i) =>
        tmdbRequest_("/search/tv", { query:qRaw, language:tmdbLang_(lang), include_adult:"false", page:String(i + 2) })));
    for (const res of more) if (res.ok && Array.isArray(res.data && res.data.results)) rows.push(...res.data.results);
    if (/\s/.test(qRaw) && new Set(rows.filter(row => row && row.id).map(row => row.id)).size <= 1) {
        const joined = await tmdbRequest_("/search/tv", {
            query:qRaw.replace(/\s+/g, ""), language:tmdbLang_(lang), include_adult:"false", page:"1"
        });
        if (joined.ok && Array.isArray(joined.data && joined.data.results)) rows.push(...joined.data.results);
    }
    const normalize = value => String(value || "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
    const needle = normalize(qRaw);
    const rank = row => {
        const titles = [normalize(row.name), normalize(row.original_name)];
        const wordStarts = [row.name, row.original_name].some(title =>
            String(title || "").split(/\s+/).some((_, i, words) => normalize(words.slice(i).join(" ")).startsWith(needle)));
        return titles.includes(needle) ? 0 : wordStarts ? 1 : 2;
    };
    rows.sort((a, b) => rank(a) - rank(b) ||
        String(b.first_air_date || "").localeCompare(String(a.first_air_date || "")) ||
        Number(b.popularity || 0) - Number(a.popularity || 0));
    const seen = new Set();
    const results = [];
    for (const row of rows) {
        const id = Number(row && row.id || 0);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = String(row && row.name || row && row.original_name || "").trim();
        if (!name) continue;
        results.push({
            id, tmdbId:id, name,
            originalName:String(row && row.original_name || "").trim(),
            year:yearFromDate_(row && row.first_air_date),
            posterPath:String(row && row.poster_path || "")
        });
        if (results.length >= 6) break;
    }
    // Suchantworten können trotz language=de/en nur den Originaltitel liefern.
    // Für diese sichtbaren Vorschläge dieselbe Titelauswahl wie in den Details nutzen.
    await Promise.all(results.map(async item => {
        if (item.name !== item.originalName) return;
        const row = rows.find(candidate => Number(candidate.id) === item.id);
        if (row && ['de', 'en'].includes(String(row.original_language || ''))) return;
        const details = await Promise.all(['de', 'en'].map(language => tmdbRequest_("/tv/" + item.id, {
            language:tmdbLang_(language), append_to_response:"translations,alternative_titles"
        })));
        const titles = tmdbTitle.resolve(details[0].ok ? details[0].data : null,
            details[1].ok ? details[1].data : null, row, lang);
        item.name = String(lang || '').toLowerCase().startsWith('en') ? titles.en : titles.de;
    }));
    return { ok:true, results };
}


function calendarPad2_(value) {
    return String(Number(value || 0)).padStart(2, "0");
}

function calendarBlocks_(termindaten) {
    const blocks = [];
    let lastDate = null;
    let from = 1;
    let to = 1;
    for (let i = 0; i < termindaten.length; i++) {
        const date = String(termindaten[i] || "").trim();
        if (!date) continue;
        const episode = i + 1;
        if (lastDate === null) {
            lastDate = date;
            from = episode;
            to = episode;
        } else if (date === lastDate) {
            to = episode;
        } else {
            blocks.push({ date:lastDate, eFrom:from, eTo:to });
            lastDate = date;
            from = episode;
            to = episode;
        }
    }
    if (lastDate !== null) blocks.push({ date:lastDate, eFrom:from, eTo:to });
    return blocks;
}

function calendarIcsEscape_(value) {
    return String(value == null ? "" : value)
        .replace(/\\/g, "\\\\")
        .replace(/\r?\n/g, "\\n")
        .replace(/,/g, "\\,")
        .replace(/;/g, "\\;");
}

function calendarIcsFold_(line) {
    let text = String(line == null ? "" : line);
    const out = [];
    while (text.length > 73) {
        out.push(text.substring(0, 73));
        text = " " + text.substring(73);
    }
    out.push(text);
    return out.join("\r\n");
}

function calendarIcsNextDay_(iso) {
    const match = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return "";
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    date.setUTCDate(date.getUTCDate() + 1);
    return String(date.getUTCFullYear()) + "-" +
        String(date.getUTCMonth() + 1).padStart(2, "0") + "-" +
        String(date.getUTCDate()).padStart(2, "0");
}

function calendarIcsFileName_(value) {
    return String(value || "SerKal")
        .replace(/[\\/:*?"<>|]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .substring(0, 100) || "SerKal";
}

function calendarUtcStamp_() {
    const date = new Date();
    return String(date.getUTCFullYear()) +
        String(date.getUTCMonth() + 1).padStart(2, "0") +
        String(date.getUTCDate()).padStart(2, "0") + "T" +
        String(date.getUTCHours()).padStart(2, "0") +
        String(date.getUTCMinutes()).padStart(2, "0") +
        String(date.getUTCSeconds()).padStart(2, "0") + "Z";
}

function calendarCreateIcs_(payload) {
    try {
        const data = payload || {};
        const title = String(data.titel || data.title || data.name || "").trim();
        const year = String(data.jahrOverride || data.jahr || data.year || "").trim();
        const seasonNumber = Number(data.staffelOverride || data.staffelNummer || data.seasonNumber ||
            String(data.staffelLabel || data.seasonLabel || "").replace(/\D/g, ""));
        const tmdbId = Number(data.tmdbId || data.id || 0) || 0;
        const provisional=!!data.announcementOnly || data.dateFlag==="ANNOUNCED";
        const dates = (provisional ? [data.announcedStart || data.seasonStart || ""] : (Array.isArray(data.termindaten) ? data.termindaten :
            (Array.isArray(data.episodeDates) ? data.episodeDates : [])))
            .map(value => String(value || "").trim())
            .filter(value => require(path.join(__dirname,"../common/season-policy")).validDate(value));

        if (!title || !/^\d{4}$/.test(year) || !Number.isFinite(seasonNumber) || seasonNumber <= 0) {
            return { ok:false, message:bt_("ICS_FIELDS_MISSING") };
        }
        if (!dates.length) return { ok:false, message:bt_("ICS_NO_DATES") };

        const seasonLabel = "S" + calendarPad2_(seasonNumber);
        const blocks = calendarBlocks_(dates);
        if (!blocks.length) return { ok:false, message:bt_("ICS_NO_BLOCKS") };

        const stamp = calendarUtcStamp_();
        const lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//SerKal Desktop//0.0.5//DE",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            "X-WR-TIMEZONE:Europe/Berlin",
            "X-WR-CALNAME:" + calendarIcsEscape_("SerKal – " + title + " " + seasonLabel)
        ];

        for (const block of blocks) {
            const startCompact = block.date.replace(/-/g, "");
            const endCompact = calendarIcsNextDay_(block.date).replace(/-/g, "");
            const summary = provisional ? bt_("CALENDAR_ANNOUNCED_START") + ": " + title + " " + seasonLabel : title + " (" + year + ") " + seasonLabel + "E" + calendarPad2_(block.eFrom) +
                (block.eTo !== block.eFrom ? ("–E" + calendarPad2_(block.eTo)) : "");
            const uidBase = tmdbId ? ("tmdb-" + tmdbId) :
                calendarIcsFileName_(title + "-" + year).toLowerCase().replace(/[^a-z0-9]+/g, "-");
            const uid = "serkal-desktop-" + uidBase + "-" + seasonLabel.toLowerCase() +
                (provisional ? "-announcement" : "-e" + calendarPad2_(block.eFrom) + "-e" + calendarPad2_(block.eTo)) + "@serkal.de";

            lines.push("BEGIN:VEVENT");
            lines.push("UID:" + uid);
            lines.push("DTSTAMP:" + stamp);
            lines.push("CREATED:" + stamp);
            lines.push("LAST-MODIFIED:" + stamp);
            lines.push("SEQUENCE:0");
            lines.push("DTSTART;VALUE=DATE:" + startCompact);
            lines.push("DTEND;VALUE=DATE:" + endCompact);
            lines.push("SUMMARY:" + calendarIcsEscape_(summary));
            lines.push("DESCRIPTION:"+calendarIcsEscape_(provisional ? bt_("CALENDAR_ANNOUNCED_DETAIL") : "SerKal"));
            lines.push("TRANSP:TRANSPARENT");
            lines.push("END:VEVENT");
        }

        lines.push("END:VCALENDAR");
        const content = lines.map(calendarIcsFold_).join("\r\n") + "\r\n";
        const fileName = calendarIcsFileName_(title) + "_" + year + "_" + seasonLabel + ".ics";
        return {
            ok:true,
            fileName,
            mimeType:"text/calendar;charset=utf-8",
            base64:Buffer.from(content, "utf8").toString("base64"),
            events:blocks.length,
            importUrl:"https://calendar.google.com/calendar/u/0/r/settings/export"
        };
    } catch (err) {
        return { ok:false, message:bt_("ICS_CREATE_FAILED", { error:err.message }) };
    }
}


/* Originalverhalten aus modul5-kalender.gs benötigt:
   Kalender "SerKal" suchen, bei Bedarf anlegen und danach Events verwalten. */
const GOOGLE_CALENDAR_SCOPES = [
    "openid",
    "email",
    // Nur die vorhandene Kalenderliste lesen, damit SerKal seinen Kalender wiederfindet.
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    // Nur von dieser App angelegte Kalender und deren Termine verwalten.
    "https://www.googleapis.com/auth/calendar.app.created"
];

function googleOauthTokenHasRequiredScope_(token) {
    const scopes = new Set(String(token && token.scope || "").split(/\s+/).filter(Boolean).map(scope => scope === "https://www.googleapis.com/auth/userinfo.email" ? "email" : scope));
    const broad = ["calendar", "calendar.events", "calendar.events.owned", "calendar.calendars"];
    return GOOGLE_CALENDAR_SCOPES.every(scope => scopes.has(scope)) &&
        !broad.some(scope => scopes.has("https://www.googleapis.com/auth/" + scope));
}

function googleOauthTokenPath_() {
    return path.join(app.getPath("userData"), "google_calendar_token.json");
}

function googleOauthCredentialsPath_() {
    const candidates = [
        String(process.env.SERKAL_GOOGLE_OAUTH_FILE || "").trim(),
        // In einer installierten Fassung liegt die beim Build beigelegte
        // Desktop-OAuth-Konfiguration direkt im Electron-Ressourcenordner.
        // Persönliche Tokens bleiben weiterhin ausschließlich im Benutzerprofil.
        path.join(process.resourcesPath, "google_oauth_client.json"),
        path.resolve(app.getAppPath(), "..", "serkal_private", "google_oauth_client.json"),
        "C:\\serkal_dev\\serkal_private\\google_oauth_client.json"
    ].filter(Boolean);
    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch (_err) {}
    }
    return candidates[0] || "";
}

function googleOauthClientConfig_() {
    const file = googleOauthCredentialsPath_();
    if (!file || !fs.existsSync(file)) {
        throw new Error(bt_("GOOGLE_OAUTH_MISSING"));
    }
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        if (error.code === "EACCES") throw new Error(bt_("GOOGLE_OAUTH_UNREADABLE"));
        throw error;
    }
    const cfg = raw.installed || raw.web || raw;
    const clientId = String(cfg.client_id || "").trim();
    const clientSecret = String(cfg.client_secret || "").trim();
    if (!clientId) throw new Error(bt_("GOOGLE_CLIENT_ID_MISSING"));
    return { clientId, clientSecret, file };
}

function googleOauthReadToken_() {
    try {
        const file = googleOauthTokenPath_();
        if (!fs.existsSync(file)) return null;
        const token = JSON.parse(fs.readFileSync(file, "utf8"));
        return token && typeof token === "object" ? token : null;
    } catch (_err) {
        return null;
    }
}

function desktopGoogleAccounts_() {
    if (calendarLab_) return [];
    const accounts = [];
    for (const [role, tokenPath] of [["archive", googleSharedKeyTokenFile_], ["calendar", googleOauthTokenPath_]]) {
        try {
            const token = JSON.parse(fs.readFileSync(tokenPath(), "utf8"));
            if (!token.access_token && !token.refresh_token) continue;
            let email = "";
            try {
                const claims = JSON.parse(Buffer.from(String(token.id_token || "").split(".")[1] || "", "base64url").toString("utf8"));
                if (claims.email_verified === true && typeof claims.email === "string" && claims.email.includes("@")) email = claims.email;
            } catch {}
            accounts.push({role, email, valid:Boolean(token.access_token && Number(token.expiry_date) > Date.now())});
        } catch {}
    }
    return accounts;
}

function notifyDesktopAccessChanged_() {
    const contents = serkalMainWindow_?.webContents;
    try {
        if (contents && !contents.isDestroyed()) contents.send("serkal:tmdb:accessChanged");
    } catch {}
}

function googleOauthWriteToken_(token) {
    const file = googleOauthTokenPath_();
    fs.mkdirSync(path.dirname(file), { recursive:true });
    fs.writeFileSync(file, JSON.stringify(token, null, 2) + "\n", "utf8");
    notifyDesktopAccessChanged_();
}

async function googleOauthTokenRequest_(params) {
    const response = await fetch("https://oauth2.googleapis.com/token", {
        signal:sessionRequestSignal_(),
        method:"POST",
        headers:{ "content-type":"application/x-www-form-urlencoded" },
        body:new URLSearchParams(params)
    });
    if(!response.ok)throw await require('../common/google-http-error').googleHttpError(response,{
        url:'https://oauth2.googleapis.com/token',method:'POST',operation:'oauth-token',secrets:Object.values(params)});
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.access_token) {
        throw new Error((data && (data.error_description || data.error)) || bt_("GOOGLE_LOGIN_FAILED"));
    }
    return data;
}

async function googleOauthRefresh_(cfg, token, writeToken = googleOauthWriteToken_) {
    if (!token || !token.refresh_token) return null;
    const data = await googleOauthTokenRequest_({
        client_id:cfg.clientId,
        client_secret:cfg.clientSecret,
        refresh_token:String(token.refresh_token),
        grant_type:"refresh_token"
    });
    const merged = Object.assign({}, token, data, {
        expiry_date:Date.now() + (Number(data.expires_in || 3600) * 1000)
    });
    writeToken(merged);
    return merged;
}

function googleOauthBrowserLogin_(cfg, options = {}) {
    const writeToken = options.writeToken || googleOauthWriteToken_;
    const requestedScopes = options.scopes || GOOGLE_CALENDAR_SCOPES;
    return new Promise((resolve, reject) => {
        const state = crypto.randomBytes(24).toString("hex");
        const verifier = crypto.randomBytes(48).toString("base64url");
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        let finished = false;
        let timeout = null;
        let browserOpened = false;
        let browserReady=false,authorizationUrl="";
        const browserMarker="SerKal Google "+crypto.randomBytes(12).toString("hex");
        const waitingDialog = new AbortController();

        const finish = (err, token, server) => {
            if (finished) return;
            finished = true;
            if (timeout) clearTimeout(timeout);
            waitingDialog.abort();
            try { server.close(); } catch (_closeErr) {}
            if(browserOpened)bringSerkalToFront_();
            if (err) reject(err);
            else resolve(token);
        };

        const server = http.createServer(async (req, res) => {
            try {
                if(finished){res.writeHead(410);res.end();return;}
                const callback = new URL(req.url || "/", "http://127.0.0.1");
                if (callback.searchParams.get("state") !== state) {
                    res.writeHead(400, { "content-type":"text/plain; charset=utf-8" });
                    res.end(bt_("GOOGLE_LOGIN_INVALID"));
                    return;
                }
                if(callback.pathname==="/google-start"){
                    res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});
                    res.end(require("../common/google-auth-window").startPage(browserMarker,authorizationUrl,state));return;
                }
                if(callback.pathname==="/google-ready"){
                    res.writeHead(200,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify({ready:browserReady}));return;
                }
                const oauthError = callback.searchParams.get("error");
                const code = callback.searchParams.get("code");
                if (oauthError || !code) {
                    res.writeHead(400, { "content-type":"text/html; charset=utf-8" });
                    res.end(require("../common/google-auth-window").resultPage(bt_("GOOGLE_CANCEL_PAGE")));
                    finish(new Error(oauthError || "Google hat keinen Anmeldecode geliefert."), null, server);
                    return;
                }

                const redirectUri = "http://127.0.0.1:" + server.address().port;
                const data = await googleOauthTokenRequest_({
                    client_id:cfg.clientId,
                    client_secret:cfg.clientSecret,
                    code,
                    code_verifier:verifier,
                    grant_type:"authorization_code",
                    redirect_uri:redirectUri
                });
                const token = Object.assign({}, data, {
                    expiry_date:Date.now() + (Number(data.expires_in || 3600) * 1000)
                });
                if (requestedScopes === GOOGLE_CALENDAR_SCOPES && !googleOauthTokenHasRequiredScope_(token)) {
                    throw new Error(bt_("GOOGLE_NARROW_SCOPE_REQUIRED"));
                }
                if(finished){res.writeHead(410);res.end();return;}
                writeToken(token);
                res.writeHead(200, { "content-type":"text/html; charset=utf-8" });
                res.end(require("../common/google-auth-window").resultPage(bt_("GOOGLE_SUCCESS_PAGE")));
                finish(null, token, server);
            } catch (err) {
                try {
                    res.writeHead(500, { "content-type":"text/html; charset=utf-8" });
                    res.end(require("../common/google-auth-window").resultPage(bt_("GOOGLE_SIGNIN_FAILED")));
                } catch (_responseErr) {}
                finish(err, null, server);
            }
        });

        server.on("error", err => finish(err, null, server));
        server.listen(0, "127.0.0.1", async () => {
            const redirectUri = "http://127.0.0.1:" + server.address().port;
            const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
            authUrl.searchParams.set("client_id", cfg.clientId);
            authUrl.searchParams.set("redirect_uri", redirectUri);
            authUrl.searchParams.set("response_type", "code");
            authUrl.searchParams.set("scope", requestedScopes.join(" "));
            authUrl.searchParams.set("access_type", "offline");
            authUrl.searchParams.set("include_granted_scopes", "false");
            // Nach einem echten Nullstart muss Google die Kontoauswahl wieder sichtbar zeigen.
            authUrl.searchParams.set("prompt", "select_account consent");
            authUrl.searchParams.set("state", state);
            authUrl.searchParams.set("code_challenge", challenge);
            authUrl.searchParams.set("code_challenge_method", "S256");
            authorizationUrl=authUrl.toString();
            try {
                dialog.showMessageBox(serkalMainWindow_,{
                    type:"info",title:bt_("GOOGLE_WINDOW_TITLE"),message:bt_("GOOGLE_WINDOW_WAIT"),
                    buttons:[bt_("SHAREDKEY_CANCEL")],defaultId:0,cancelId:0,signal:waitingDialog.signal
                }).then(()=>{
                    if(!finished)finish(Object.assign(new Error(bt_("GOOGLE_CANCEL_PAGE")),{code:"SHARED_KEY_CANCELLED"}),null,server);
                }).catch(err=>finish(err,null,server));
                let opened;
                if (process.platform === "linux") {
                    await shell.openExternal(authorizationUrl);
                    opened = {browser:"default"};
                } else {
                    opened = await require("../common/google-auth-window").open(authorizationUrl,{
                        area:screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
                        marker:browserMarker,startUrl:redirectUri+"/google-start?state="+encodeURIComponent(state)
                    });
                }
                if(finished)return;
                browserOpened=true;browserReady=true;
                logWrite_("INFO","GOOGLE","Google sign-in opened in separate browser window",{browser:opened.browser});
            }
            catch (err) {
                if(["GOOGLE_WINDOW_BROWSER_MISSING","GOOGLE_WINDOW_POSITION_FAILED"].includes(err.code))err.message=bt_(err.code);
                finish(err, null, server);
            }
        });

        timeout = setTimeout(() => {
            finish(new Error(bt_(calendarLab_ ? "GOOGLE_LAB_LOGIN_TIMEOUT" : "GOOGLE_LOGIN_TIMEOUT")), null, server);
        }, (calendarLab_ ? 15 : 5) * 60 * 1000);
    });
}


function googleSharedKeyTokenFile_() {
    return path.join(app.getPath("userData"), "google_shared_key_token.json");
}
function googleSharedKeyWriteToken_(token) {
    fs.mkdirSync(app.getPath("userData"), {recursive:true});
    fs.writeFileSync(googleSharedKeyTokenFile_(), JSON.stringify(token, null, 2) + "\n", "utf8");
    notifyDesktopAccessChanged_();
}
let sharedKeySyncRunning_ = false;
async function googleSharedKeySync_(interactive) {
    if (calendarLab_) return {ok:false,code:"CALENDAR_LAB",message:bt_("CALENDAR_LAB_CLOUD_DISABLED")};
    if(sharedKeySyncRunning_) return {ok:false,code:"SHARED_KEY_BUSY"};
    sharedKeySyncRunning_=true;
    try {
        const cfg=googleOauthClientConfig_();
        let token=null;
        try { token=JSON.parse(fs.readFileSync(googleSharedKeyTokenFile_(),"utf8")); } catch(_e) {}
        const scopes=new Set(String(token && token.scope || "").split(/\s+/));
        if(!sharedKey.SCOPES.every(scope=>scopes.has(scope))) token=null;
        if(interactive) token=await googleOauthBrowserLogin_(cfg,{scopes:sharedKey.SCOPES,writeToken:googleSharedKeyWriteToken_});
        else if(token && Number(token.expiry_date || 0)<=Date.now()+60000 && token.refresh_token)
            token=await googleOauthRefresh_(cfg,token,googleSharedKeyWriteToken_);
        if(!token || !token.access_token || Number(token.expiry_date || 0)<=Date.now()+60000)
            return {ok:false,code:"SHARED_KEY_CONNECT"};
        const result=await sharedKey.syncKey({
            accessToken:token.access_token, localKey:readTmdbKey_(),
            validate:async key => (await tmdbRequest_("/configuration",{},key)).ok === true,
            confirmPublish:async user => {
                if(!interactive) return false;
                
                const answer=await dialog.showMessageBox({
                    type:"question", title:bt_("SHAREDKEY_SHARE_TITLE"),
                    message:user.email,
                    detail:bt_("SHAREDKEY_SHARE_DETAIL"),
                    buttons:[bt_("SHAREDKEY_SHARE"),bt_("SHAREDKEY_CANCEL")], defaultId:0,cancelId:1
                });
                return answer.response===0;
            }
        });
        if(result.apiKey) writeTmdbKey_(result.apiKey);
        // Never send credentials to the renderer or log.
        const archive = await googleSharedArchiveSync_();
        return {ok:true,status:result.status,email:result.email,configured:!!result.apiKey,archive};
    } catch(error) {
        logWrite_('ERROR','GOOGLE','Google connection failed',{code:error.code||'',google:error.google||null,message:String(error.message||error)});
        const code=String(error.code || error.message || "");
        const known=/^(SHARED_KEY_|TMDB_KEY_|GOOGLE_HTTP_|GOOGLE_IDENTITY_)[A-Z0-9_]+$/.test(code);
        return {ok:false,code:known ? code : "SHARED_KEY_FAILED",message:String(error.message||error),google:error.google||null};
    } finally { sharedKeySyncRunning_=false; }
}


const copyLocalMode_ = !calendarLab_;
let desktopCopy_;
function copyManager_() {
    if(desktopCopy_)return desktopCopy_;
    if(sessionMode_){
        const {ArchiveSession}=require('../common/archive-session');
        desktopCopy_=new ArchiveSession({folder:archiveFolderPath_,calendar:()=>sessionTest_?({mode:'',id:''}):readSettings_().calendar,
            selectCalendar:calendar=>{if(!sessionTest_){const settings=readSettings_();settings.calendar={mode:calendar.mode||'none',googleCalendarId:calendar.id};writeSettings_(settings);}},
            calendarSync:(record,scopes,remaining)=>sessionTest_?Promise.resolve():copyCalendarSync_(record,false,true,scopes,remaining),
            calendarKey:sessionCalendarKey_,
            calendarProjection:sessionCalendarProjection_,
            calendarPrepare:record=>sessionTest_?Promise.resolve():copyCalendarSync_(record,true),
            confirmedFile:path.join(app.getPath('userData'),'session-confirmed-'+crypto.createHash('sha256').update(path.resolve(archiveFolderPath_()||'.')).digest('hex')+'.json'),
            bootstrap:()=>{const folder=archiveFolderPath_();archiveEnsureFolder_(folder);return require('../common/archive-copy').capture(folder,readSettings_().calendar);},
            connect:async(options={})=>{
                let token;try{token=JSON.parse(fs.readFileSync(googleSharedKeyTokenFile_(),'utf8'));}catch(_){}
                if(token && Number(token.expiry_date||0)<=Date.now()+60000 && token.refresh_token)
                    token=await googleOauthRefresh_(googleOauthClientConfig_(),token,googleSharedKeyWriteToken_);
                if(!token || !token.access_token || Number(token.expiry_date||0)<=Date.now()+60000)
                    throw Object.assign(new Error(bt_('SESSION_CONNECT')),{code:'COPY_CONNECT'});
                return require('../common/archive-session-remote').connect(token.access_token,{name:sessionTest_?require('../common/archive-session-remote').TEST_NAME:require('../common/archive-session-remote').NAME,importLegacy:!sessionTest_,...options});
            },
            onChange:()=>{sharedArchiveRevision_++;},
            onStatus:status=>logWrite_(status.code?'WARN':'INFO','SYNC','Archive session',status)
        });return desktopCopy_;
    }
    const module=require("../common/archive-copy-desktop.js");
    const key=crypto.createHash("sha256").update(path.resolve(archiveFolderPath_()||".")).digest("hex");
    desktopCopy_=new module.DesktopCopy({
        folder:archiveFolderPath_,
        stateFile:path.join(app.getPath("userData"),"archive-copy-"+key+".json"),
        calendar:()=>readSettings_().calendar,
        selectCalendar:calendar=>{const settings=readSettings_();settings.calendar.mode=calendar.mode;settings.calendar.googleCalendarId=calendar.id;writeSettings_(settings);},
        token:async()=>{
            let token;try{token=JSON.parse(fs.readFileSync(googleSharedKeyTokenFile_(),"utf8"));}catch(_){return "";}
            if(Number(token.expiry_date||0)<=Date.now()+60000 && token.refresh_token)
                token=await googleOauthRefresh_(googleOauthClientConfig_(),token,googleSharedKeyWriteToken_);
            return Number(token.expiry_date||0)>Date.now()+60000 ? token.access_token : "";
        },
        bootstrap:async(owner,access)=>{
            const client=require("../common/archive-requests.js").client(access);
            const legacy=await client.list(sharedArchive.NAME);
            if(legacy.length>1)throw Object.assign(new Error("COPY_CONFLICT"),{code:"COPY_CONFLICT"});
            if(legacy.length) {
                const snapshot=sharedArchive.validate(await client.load(legacy[0].id),owner);
                const identity=JSON.parse(fs.readFileSync(path.join(app.getPath("userData"),"shared_archive_publishers.json"),"utf8"));
                if(identity[key]!==snapshot.publisher)throw Object.assign(new Error("COPY_NEEDS_SOURCE"),{code:"COPY_NEEDS_SOURCE"});
                const pending=await client.list("serkal-request-v1-",true),receipts=await client.list("serkal-result-v1-",true);
                const completed=new Set(receipts.map(f=>f.name.replace("serkal-result-v1-","")));
                if(pending.some(f=>!completed.has(f.name.replace("serkal-request-v1-",""))))
                    throw Object.assign(new Error("COPY_LEGACY_PENDING"),{code:"COPY_LEGACY_PENDING"});
            }
        },
        calendarSync:copyCalendarSync_,
        lock:async fn=>{const result=await archiveWithWriteLock_(fn);if(result && result.ok===false)throw Object.assign(new Error(result.code||"ARCHIVE_LOCK_BUSY"),{code:result.code||"ARCHIVE_LOCK_BUSY"});return result;},
        onChange:()=>{sharedArchiveRevision_++;},
        onStatus:status=>logWrite_(status.code?"WARN":"INFO","SYNC",bt_("COPY_SYNC_LOG"),{status:status.status,code:status.code,dirty:status.dirty,progress:status.progress,message:status.message||"",google:status.google||null})
    });
    return desktopCopy_;
}
function sessionCalendarProjection_(record){
    const target=JSON.stringify([record.calendar.mode,record.calendar.id]);
    if(record.calendar.mode!=='google')return {target,groups:{}};
    const entries=record.files.flatMap(f=>f.content.split(/\r?\n/).map(line=>archiveEntryFromLine_(f.name,{mtime:new Date(record.generatedAt)},line)).filter(Boolean));
    return {target,groups:require('../common/archive-calendar-copy').projection(entries)};
}
function sessionCalendarKey_(record){
    if(record.calendar.mode!=='google')return JSON.stringify([record.calendar.mode,record.calendar.id]);
    const entries=record.files.flatMap(f=>f.content.split(/\r?\n/).map(line=>archiveEntryFromLine_(f.name,{mtime:new Date(record.generatedAt)},line)).filter(Boolean));
    const plan=require('../common/archive-calendar-copy').plan(entries,[],'projection',new Date().getFullYear(),true);
    return JSON.stringify([record.calendar.mode,record.calendar.id,plan.map(op=>{const body={...op.body};delete body.id;return JSON.stringify(body);}).sort()]);
}
function sessionRequestSignal_(){
    const deadline=sessionMode_&&desktopCopy_?desktopCopy_.deadline:0;
    if(deadline&&Date.now()>=deadline)throw Object.assign(new Error('SESSION_CLOSE_TIMEOUT'),{code:'SESSION_CLOSE_TIMEOUT'});
    return AbortSignal.timeout(Math.max(1,Math.min(15000,deadline?deadline-Date.now():15000)));
}
let sessionCalendarRequests_=null;
function sessionCalendarRequest_(request,method="GET"){
    return sessionMode_&&sessionCalendarRequests_?sessionCalendarRequests_.run(request,{write:["POST","PUT","PATCH","DELETE"].includes(method)}):request();
}
async function copyCalendarSync_(record,prepareOnly=false,prepared=false,scopes=null,onRemaining=()=>{}) {
    if(record.calendar.mode!=="google")return;
    const manager=copyManager_();
    if(sessionMode_&&!prepared)sessionCalendarRequests_=require("../common/calendar-rate-limit").create({
        deadline:()=>manager.deadline,
        onWait:detail=>{
            const progress=manager.progress||{};
            manager.report(detail.kind==='batch'?"calendar-pause":"calendar-wait",progress.current||0,progress.total||0,{remainingMs:detail.remainingMs});
            if(detail.remainingMs===detail.delayMs)logWrite_(detail.kind==='batch'?"INFO":"WARN","SYNC","Calendar request pause",detail);
        }
    });
    if(!prepared){
    const calendarToken=await googleOauthAccessToken_();
    await require(path.join(__dirname,"../common/google-identity")).verifyCalendarOwner(calendarToken,record.owner);
    manager.report("calendar-check");
    const preferred=String(readSettings_().calendar.googleCalendarId||"");
    if(!record.calendar.id && !preferred){const created=await googleResolveSerkalCalendar_();record.calendar.id=created.id;if(!sessionMode_)manager.save();}
    const target=await require(path.join(__dirname,"../common/copy-calendar-target")).resolve({
        id:record.calendar.id,preferred,
        check:async id=>{
            const result=await googleCalendarJsonRequest_("GET","https://www.googleapis.com/calendar/v3/calendars/"+encodeURIComponent(id)+"/events?maxResults=1");
            logWrite_(result.ok?"TRACE":"WARN","SYNC",bt_("COPY_CALENDAR_CHECK_LOG"),{kalender:googleCalendarIdForLog_(id),httpStatus:result.status,ok:result.ok});
            return result;
        },
        list:async()=>{let items=[],page="";do {
            const response=await googleCalendarJsonRequest_("GET","https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250&showHidden=true&pageToken="+encodeURIComponent(page));
            if(!response.ok)throw Object.assign(new Error("COPY_CALENDAR_LIST_FAILED"),{code:"COPY_CALENDAR_LIST_FAILED",status:response.status});
            items.push(...(response.data.items||[]));page=response.data.nextPageToken||"";
        }while(page);return items;}
    });
    if(target.recovered){
        logWrite_("INFO","SYNC",bt_("COPY_CALENDAR_RECOVERED"),{vorher:googleCalendarIdForLog_(record.calendar.id),kalender:googleCalendarIdForLog_(target.id)});
        record.calendar.id=target.id;if(!sessionMode_)manager.save();const settings=readSettings_();settings.calendar.googleCalendarId=target.id;writeSettings_(settings);
    }
    }
    if(prepareOnly)return;
    manager.report("calendar-read");
    const entries=record.files.flatMap(f=>f.content.split(/\r?\n/).map(line=>archiveEntryFromLine_(f.name,{mtime:new Date(record.generatedAt)},line)).filter(Boolean));
    const events=await googleCalendarManagedEvents_(record.calendar.id,true,true);
    const protocol=require("../common/archive-calendar-copy.js");
    const operations=protocol.plan(entries,events,record.revision,new Date().getFullYear(),sessionMode_,scopes);
    const eventById=new Map(events.map(event=>[event.id,event]));
    const operationGroup=op=>protocol.group(op.body||eventById.get(op.id)||{});
    const remaining=new Map();for(const op of operations){const k=operationGroup(op);remaining.set(k,(remaining.get(k)||0)+1);}
    const planSummary = {scope:scopes===null?"full-target":"changed-series",scopes:scopes===null?null:scopes.length,create:operations.filter(o=>o.method==="POST").length,update:operations.filter(o=>o.method==="PUT").length,delete:operations.filter(o=>o.method==="DELETE").length};
    logWrite_("INFO","SYNC","Calendar plan",planSummary);
    let descriptionOnly = 0;
    onRemaining([...remaining.keys()]);
    let completed=0;manager.report("calendar-write",0,operations.length);
    const execute=async op=>{

        const result=await googleCalendarApi_(op.method,record.calendar.id,op.id,op.body);
        if(result.ok || (op.method==="DELETE" && [404,410].includes(result.status)))return;
        if(op.method==="POST" && result.status===409) {
            const previous=await googleCalendarApi_("GET",record.calendar.id,op.body.id,null);
            if(previous.ok && op.body.extendedProperties?.private?.serkal==="announcement" && previous.data?.status==="cancelled")return;
            if(previous.ok && protocol.signature(previous.data)===protocol.signature(op.body))return;
        }
        throw Object.assign(new Error("COPY_CALENDAR_FAILED\n"+JSON.stringify(result.data||{})),{code:"COPY_CALENDAR_FAILED"});
    };
    for(const op of operations){
        const previous=eventById.get(op.id),target=op.body;
        const changedFields=previous&&target?['summary','description','start','end'].filter(k=>JSON.stringify(previous[k])!==JSON.stringify(target[k])):[];
        logWrite_("TRACE","SYNC","Calendar operation",{method:op.method,scope:operationGroup(op),reason:op.method==='POST'?'missing':op.method==='DELETE'?'removed-or-duplicate':'changed-fields',changedFields});
        await execute(op);
        if (op.method === 'PUT' && changedFields.length === 1 && changedFields[0] === 'description') descriptionOnly++;
        const k=operationGroup(op),left=remaining.get(k)-1;if(left)remaining.set(k,left);else{remaining.delete(k);onRemaining([...remaining.keys()]);}
        manager.report("calendar-write",++completed,operations.length);
    }
    logWrite_("INFO","SYNC","Calendar completed",{...planSummary,completed,descriptionOnly});
}


let sharedArchiveCursor_ = null;
let sharedArchiveView_ = null;
let sharedArchiveObserveBusy_ = false;
let sharedArchiveRevision_ = 0;
async function sharedArchiveObserve_() {
    if(copyLocalMode_){await copyManager_().sync();return;}
    if(calendarLab_ || sharedArchiveObserveBusy_)return;
    sharedArchiveObserveBusy_=true;
    try {
        let token;try{token=JSON.parse(fs.readFileSync(googleSharedKeyTokenFile_(),"utf8"));}catch(_){return;}
        if(!token || !token.access_token)return;
        if(Number(token.expiry_date||0)<=Date.now()+60000 && token.refresh_token)
            token=await googleOauthRefresh_(googleOauthClientConfig_(),token,googleSharedKeyWriteToken_);
        if(Number(token.expiry_date||0)<=Date.now()+60000)return;
        const observed=await require("../common/archive-observer.js").observe({accessToken:token.access_token,previous:sharedArchiveCursor_});
        if(observed.changed){sharedArchiveView_=observed.snapshot;sharedArchiveCursor_=observed.cursor;sharedArchiveRevision_++;}
    } catch(error){ /* Keep last confirmed view during a temporary connection failure. */ }
    finally{sharedArchiveObserveBusy_=false;}
}
function sharedArchiveIsSource_() {
    if(!sharedArchiveView_)return true;
    const key=crypto.createHash("sha256").update(path.resolve(archiveFolderPath_()||".")).digest("hex");
    let publishers={};try{publishers=JSON.parse(fs.readFileSync(path.join(app.getPath("userData"),"shared_archive_publishers.json"),"utf8"));}catch(_){}
    return publishers[key]===sharedArchiveView_.publisher;
}
function archiveUiView_() {
    if(!sharedArchiveView_ || sharedArchiveIsSource_())return archiveLoad_();
    const entries=sharedArchiveView_.entries.map(e=>{
        const dates=e.dates.slice(),fileName=e.mediaType === "movie" ? "Film - " + e.tmdbId + ".txt" : archiveFileName_(e.title,e.year);
        return {...e,titel:e.title,jahr:e.year,fileName,name:fileName,id:fileName,staffelLabel:e.seasonLabel,
            episoden:e.eps,termindaten:dates,activeDates:dates,datesOriginal:dates,
            start:dates[0]||"",startDate:dates[0]||"",endDate:dates[dates.length-1]||"",
            status:e.mediaType === "movie" ? archiveMovieStatus_(dates[0], e.seen) : archiveStatus_(dates,e.seen),updatedMs:Date.parse(sharedArchiveView_.generatedAt),manualFlags:0};
    });
    return {ok:true,daten:{entries,meta:{source:"shared-google",generatedAt:sharedArchiveView_.generatedAt}},count:entries.length};
}

let archiveRequestsRunning_ = false;
async function archiveRequestsPoll_() {
    if (calendarLab_ || archiveRequestsRunning_) return;
    archiveRequestsRunning_ = true;
    try {
        const sync = await googleSharedArchiveSync_();
        if (!["published", "ready"].includes(sync.status)) return;
        const token=JSON.parse(fs.readFileSync(googleSharedKeyTokenFile_(),"utf8"));
        const protocol=require("../common/archive-requests.js"), client=protocol.client(token.access_token);
        const user=await client.identify();
        const sources=await client.list(sharedArchive.NAME);
        if(sources.length!==1) return;
        let snapshot=sharedArchive.validate(await client.load(sources[0].id),user.sub);
        const folderKey=crypto.createHash("sha256").update(path.resolve(archiveFolderPath_())).digest("hex");
        const publishers=JSON.parse(fs.readFileSync(path.join(app.getPath("userData"),"shared_archive_publishers.json"),"utf8"));
        if(publishers[folderKey]!==snapshot.publisher) return;
        const journalFile=path.join(app.getPath("userData"),"archive_request_journal.json");
        let journal={};if(fs.existsSync(journalFile))journal=JSON.parse(fs.readFileSync(journalFile,"utf8"));
        const save=()=>{fs.writeFileSync(journalFile+".tmp",JSON.stringify(journal),"utf8");fs.renameSync(journalFile+".tmp",journalFile);};
        const files=await client.list(protocol.PREFIX,true);
        for(const file of files.filter(f => { const id=String(f.name).slice(protocol.PREFIX.length,-5); return !(journal[id] && journal[id].delivered); }).slice(0,100)) {
            if(!/^serkal-request-v1-[a-f0-9-]{36}\.json$/.test(file.name))continue;
            const request=await client.load(file.id);
            if(request.owner!==user.sub || request.publisher!==snapshot.publisher)continue;
            try {
                const result=await archiveWithWriteLock_(()=>protocol.processOne({request,snapshot,journal,save,
                    apply:archiveApplyRequest_,publish:googleSharedArchiveSync_}));
                if(result && result.schema===1) {
                    await client.receipt(result);journal[request.id].delivered=true;save();
                    snapshot=sharedArchive.validate(await client.load(sources[0].id),user.sub);
                }
            } catch(error) {logWrite_("WARN","ARCHIV",bt_("REQUEST_PROCESS_FAILED"),{code:String(error.code||"REQUEST_FAILED")});}
        }
    } catch(error) {logWrite_("WARN","ARCHIV",bt_("REQUEST_PROCESS_FAILED"),{code:String(error.code||"REQUEST_FAILED")});}
    finally { archiveRequestsRunning_=false; }
}
async function archiveApplyRequest_(request) {
    const p=request.payload;
    if(request.action==="insert") {
        const inserted=archiveInsert_(p);if(!inserted.ok)return inserted;
        if(readSettings_().calendar.mode==="google")return await googleCalendarInsertSeason_(p);
        return inserted;
    }
    const loaded=archiveLoad_();
    if(!loaded.ok)return loaded;
    const entry=loaded.daten.entries.find(e=>e.tmdbId===p.tmdbId && e.staffelLabel===p.seasonLabel);
    if(!entry)return request.action==="delete" ? {ok:true} : {ok:false,code:"REQUEST_ENTRY_MISSING"};
    if(request.action==="delete")return await archiveDeleteSeries_({fileName:entry.fileName});
    const changed=await archiveSaveChanges_({request:{fileName:entry.fileName,staffelLabel:entry.staffelLabel,note:p.note}});
    return changed;
}

let sharedArchiveRunning_ = false;
let sharedArchiveTimer_;
function scheduleSharedArchive_() {
    if(sessionMode_)return; // No upload on edits and no delayed background transfer.
    clearTimeout(sharedArchiveTimer_);
    sharedArchiveTimer_=setTimeout(() => { googleSharedArchiveSync_().catch(()=>{}); }, 1500);
}
async function googleSharedArchiveSync_() {
    if (calendarLab_) return {status:"disabled"};
    if(copyLocalMode_){
        const result=await copyManager_().sync();
        const loaded=archiveLoad_();
        if(!loaded.ok||!Number.isSafeInteger(loaded.count)||loaded.count<0)return {status:"failed",code:"ARCHIVE_READ_FAILED"};
        return {status:result.status==="saved"?"ready":result.status==="pending"?"busy":"failed",code:result.code,count:loaded.count,session:sessionMode_};
    }
    if(sharedArchiveRunning_) { scheduleSharedArchive_(); return {status:"busy"}; }
    sharedArchiveRunning_=true;
    try {
        let token; try { token=JSON.parse(fs.readFileSync(googleSharedKeyTokenFile_(),"utf8")); } catch(_e) {}
        if(!token || !token.access_token) return {status:"connect"};
        if(Number(token.expiry_date || 0)<=Date.now()+60000 && token.refresh_token)
            token=await googleOauthRefresh_(googleOauthClientConfig_(),token,googleSharedKeyWriteToken_);
        if(Number(token.expiry_date || 0)<=Date.now()+60000) return {status:"connect"};
        const identityFile=path.join(app.getPath("userData"),"shared_archive_publishers.json");
        const folderKey=crypto.createHash("sha256").update(path.resolve(archiveFolderPath_() || ".")).digest("hex");
        let publishers={}; try { publishers=JSON.parse(fs.readFileSync(identityFile,"utf8")); } catch(_e) {}
        let publisher=publishers[folderKey];
        if(!publisher) { publisher=crypto.randomUUID(); publishers[folderKey]=publisher; fs.mkdirSync(app.getPath("userData"),{recursive:true}); fs.writeFileSync(identityFile,JSON.stringify(publishers),"utf8"); }
        return await sharedArchive.sync({accessToken:token.access_token,publisher,archive:archiveLoad_()});
    } catch(error) { return {status:"failed",code:String(error.code || "SHARED_ARCHIVE_FAILED")}; }
    finally { sharedArchiveRunning_=false; }
}

async function googleOauthAccessToken_() {
    const cfg = googleOauthClientConfig_();
    let token = googleOauthReadToken_();

    // Alte breite Berechtigungen dürfen den Test der engeren Rechte nicht verdecken.
    if (token && !googleOauthTokenHasRequiredScope_(token)) {
        logWrite_("INFO", "GOOGLE",
            bt_("GOOGLE_SCOPE_RELOGIN"),
            { vorhandeneScopes:String(token.scope || "") });
        token = null;
    }

    if (token && token.access_token && Number(token.expiry_date || 0) > Date.now() + 60000) {
        return String(token.access_token);
    }
    if (token && token.refresh_token) {
        try {
            token = await googleOauthRefresh_(cfg, token);
            if (!googleOauthTokenHasRequiredScope_(token)) throw new Error(bt_("GOOGLE_NARROW_SCOPE_REQUIRED"));
            return String(token.access_token);
        } catch (err) {
            console.warn("SERKAL Google-Token erneuern:", err);
        }
    }
    if(sessionMode_&&desktopCopy_?.deadline)throw Object.assign(new Error(bt_('SESSION_CALENDAR_CONNECT')),{code:'SESSION_CALENDAR_CONNECT'});
    token = await googleOauthBrowserLogin_(cfg);
    return String(token.access_token);
}

async function googleResponseData_(response, url, method, accessToken) {
    if(response.ok)return response.json().catch(()=>null);
    const error=await require('../common/google-http-error').googleHttpError(response,{url,method,operation:'calendar',secrets:[accessToken]});
    logWrite_('ERROR','GOOGLE','Google HTTP error',error.google);
    try{return JSON.parse(error.google.responseText);}catch(_){return {error:{message:error.google.responseText}};}
}

async function googleCalendarJsonRequest_(method, url, body) {
    return sessionCalendarRequest_(()=>googleCalendarJsonRequestRaw_(method,url,body),method);
}
async function googleCalendarJsonRequestRaw_(method, url, body) {
    if(sessionTest_)throw new Error('Calendar access is disabled in the isolated archive test.');
    const accessToken = await googleOauthAccessToken_();
    const response = await fetch(url, {
        signal:sessionRequestSignal_(),
        method,
        headers:{
            authorization:"Bearer " + accessToken,
            "content-type":"application/json"
        },
        body:body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await googleResponseData_(response,url,method,accessToken);
    return { ok:response.ok, status:response.status, data, retryAfterMs:Math.max(0,Number(response.headers?.get("retry-after"))||0)*1000 };
}

let calendarRebuildRunning_ = false;
function calendarRebuildPath_() { return path.join(app.getPath("userData"), "calendar-rebuild.json"); }
function calendarRebuildRead_() {
    const file = calendarRebuildPath_();
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}
function calendarRebuildSave_(state) {
    const file = calendarRebuildPath_();
    fs.writeFileSync(file + ".tmp", JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(file + ".tmp", file);
}
async function calendarRebuildRun_() {
    const settings = readSettings_();
    if (calendarLab_ || settings.calendar.mode !== "google") throw new Error(bt_("CALENDAR_REBUILD_MODE"));
    const loaded = archiveLoad_();
    if (!loaded.ok || !loaded.daten.entries.length) throw new Error(loaded.message || bt_("CALENDAR_REBUILD_EMPTY"));
    const payloads = loaded.daten.entries.filter(entry => {
        if (entry.mediaType === "movie") return false;
        const dates = entry.termindaten || [];
        return dates.some(date => Number(String(date).slice(0, 4)) >= new Date().getFullYear());
    }).map(entry => ({titel:entry.titel, jahr:entry.jahr, tmdbId:entry.tmdbId,
        staffelNummer:Number(String(entry.staffelLabel).replace(/\D/g, "")),
        episoden:entry.episoden, termindaten:entry.termindaten}));
    if (!payloads.length) throw new Error(bt_("CALENDAR_REBUILD_EMPTY"));
    if (payloads.some(p => !p.titel || !/^\d{4}$/.test(String(p.jahr)) || !p.tmdbId || !p.staffelNummer)) {
        throw new Error(bt_("CALENDAR_ENTRY_INCOMPLETE"));
    }
    const answer = await dialog.showMessageBox({type:"question", title:bt_("CALENDAR_REBUILD_TITLE"),
        message:bt_("CALENDAR_REBUILD_CONFIRM", {count:payloads.length}),
        buttons:[bt_("SHAREDKEY_CANCEL"), bt_("CALENDAR_REBUILD_START")], defaultId:0, cancelId:0});
    if (answer.response !== 1) return;
    await googleOauthAccessToken_(); // Complete sign-in before persisting a creation attempt.
    const backup = settingsPath_() + ".before-calendar-rebuild.json";
    if (!fs.existsSync(backup)) fs.copyFileSync(settingsPath_(), backup);
    calendarRebuildRunning_ = true;
    try {
        const state = await require("../common/calendar-rebuild.js").rebuild({
            oldId:String(settings.calendar.googleCalendarId || ""), read:calendarRebuildRead_, save:calendarRebuildSave_,
            create:async () => {
                const result = await googleCalendarJsonRequest_("POST", "https://www.googleapis.com/calendar/v3/calendars", {
                    summary:"SerKal App", description:"SerKal", timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Berlin"});
                if (!result.ok) throw new Error(bt_("GOOGLE_CALENDAR_CREATE_HTTP", {status:result.status}));
                return String(result.data && result.data.id || "");
            }, check:googleCalendarCheckAppAccess_,
            select:id => {const current=readSettings_(); current.calendar.googleCalendarId=id; writeSettings_(current);},
            insert:googleCalendarInsertSeason_
        }, payloads);
        logWrite_("INFO", "GOOGLE", bt_("CALENDAR_REBUILD_DONE", {count:state.completed}), {});
        await dialog.showMessageBox({type:"info", title:bt_("CALENDAR_REBUILD_TITLE"), message:bt_("CALENDAR_REBUILD_DONE", {count:state.completed})});
    } finally { calendarRebuildRunning_ = false; }
}

/* Desktop-Entsprechung zu holeSerkalKalender_() aus modul5-kalender.gs.
   Der sichtbare Kalendername ist die fachliche Wahrheit; die technische
   Google-ID wird automatisch ermittelt und nur lokal zwischengespeichert. */
async function googleResolveSerkalCalendar_() {
    if(typeof copyLocalMode_!=="undefined" && copyLocalMode_ && readSettings_().calendar.googleCalendarId) {
        const id=readSettings_().calendar.googleCalendarId;
        await googleCalendarCheckAppAccess_(id);return {id,created:false,matches:1};
    }
    const rebuildState = calendarRebuildRead_();
    if (rebuildState) {
        if (!rebuildState.newId || (rebuildState.phase !== "complete" && !calendarRebuildRunning_)) {
            throw new Error(bt_("CALENDAR_REBUILD_RESUME"));
        }
        await googleCalendarCheckAppAccess_(rebuildState.newId);
        return { id:rebuildState.newId, created:false, matches:1 };
    }
    logWrite_("TRACE", "GOOGLE", bt_("GOOGLE_CALENDAR_SEARCH"), {});

    let pageToken = "";
    const matches = [];
    do {
        const listUrl = new URL("https://www.googleapis.com/calendar/v3/users/me/calendarList");
        listUrl.searchParams.set("maxResults", "250");
        listUrl.searchParams.set("showDeleted", "false");
        listUrl.searchParams.set("showHidden", "true");
        if (pageToken) listUrl.searchParams.set("pageToken", pageToken);

        const listResult = await googleCalendarJsonRequest_("GET", listUrl.toString());
        if (!listResult.ok) {
            const detail = listResult.data && listResult.data.error && listResult.data.error.message;
            logWrite_("ERROR", "GOOGLE", bt_("GOOGLE_CALENDAR_LIST_FAILED"), {
                httpStatus:listResult.status,
                googleMessage:String(detail || "")
            });
            throw new Error(detail || bt_("GOOGLE_CALENDAR_LIST_HTTP", { status:listResult.status }));
        }

        const items = Array.isArray(listResult.data && listResult.data.items) ?
            listResult.data.items : [];
        for (const item of items) {
            const visibleName = String(item && (item.summaryOverride || item.summary) || "").trim();
            if (visibleName.toLocaleLowerCase("de-DE") === GOOGLE_CALENDAR_NAME.toLocaleLowerCase("de-DE")) matches.push(item);
        }
        pageToken = String(listResult.data && listResult.data.nextPageToken || "");
    } while (pageToken);

    if (matches.length) {
        const roleRank = { owner:4, writer:3, reader:2, freeBusyReader:1 };
        const calendarRank = item => {
            const role = Number(roleRank[String(item && item.accessRole || "")] || 0);
            const visible = item && item.hidden === true ? 0 : 100;
            const selectedInUi = item && item.selected === true ? 50 : 0;
            return visible + selectedInUi + role;
        };
        matches.sort((a, b) => calendarRank(b) - calendarRank(a));
        const selected = matches[0];
        const calendarId = String(selected && selected.id || "").trim();
        if (!calendarId) throw new Error(bt_("GOOGLE_CALENDAR_ID_MISSING"));

        logWrite_("INFO", "GOOGLE", bt_("GOOGLE_CALENDAR_FOUND"), {
            kalender:googleCalendarIdForLog_(calendarId),
            zugriffsrolle:String(selected.accessRole || ""),
            sichtbar:selected.hidden !== true,
            inGoogleAusgewaehlt:selected.selected === true,
            treffer:matches.length,
            davonAusgeblendet:matches.filter(item => item && item.hidden === true).length
        });

        await googleCalendarCheckAppAccess_(calendarId);
        const settings = readSettings_();
        if (String(settings.calendar.googleCalendarId || "") !== calendarId) {
            settings.calendar.googleCalendarId = calendarId;
            writeSettings_(settings);
            logWrite_("INFO", "GOOGLE", bt_("GOOGLE_CALENDAR_ID_SAVED"), {
                kalender:googleCalendarIdForLog_(calendarId)
            });
        }
        return { id:calendarId, created:false, matches:matches.length };
    }

    // Ein gespeichertes Ziel niemals stillschweigend durch einen neuen Kalender ersetzen.
    const existingId = String(readSettings_().calendar.googleCalendarId || "").trim();
    if (existingId) {
        await googleCalendarCheckAppAccess_(existingId);
        return { id:existingId, created:false, matches:0 };
    }
    logWrite_("INFO", "GOOGLE", bt_("GOOGLE_CALENDAR_CREATE_START"), {});
    const createResult = await googleCalendarJsonRequest_(
        "POST",
        "https://www.googleapis.com/calendar/v3/calendars",
        {
            summary:GOOGLE_CALENDAR_NAME,
            description:"SerKal – Serienkalender",
            timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Berlin"
        }
    );
    if (!createResult.ok) {
        const detail = createResult.data && createResult.data.error && createResult.data.error.message;
        logWrite_("ERROR", "GOOGLE", bt_("GOOGLE_CALENDAR_CREATE_FAILED"), {
            httpStatus:createResult.status,
            googleMessage:String(detail || "")
        });
        throw new Error(detail || bt_("GOOGLE_CALENDAR_CREATE_HTTP", { status:createResult.status }));
    }

    const calendarId = String(createResult.data && createResult.data.id || "").trim();
    if (!calendarId) throw new Error(bt_("GOOGLE_CREATED_NO_ID"));

    const settings = readSettings_();
    settings.calendar.googleCalendarId = calendarId;
    writeSettings_(settings);
    logWrite_("INFO", "GOOGLE", bt_("GOOGLE_CALENDAR_CREATED"), {
        kalender:googleCalendarIdForLog_(calendarId)
    });
    return { id:calendarId, created:true, matches:0 };
}

async function googleCalendarCheckAppAccess_(calendarId) {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(calendarId) + "/events");
    url.searchParams.set("maxResults", "1");
    const result = await googleCalendarJsonRequest_("GET", url.toString());
    if (!result.ok) {
        const error = new Error(bt_("GOOGLE_APP_CALENDAR_ACCESS_FAILED", { status:result.status }));
        error.code = "GOOGLE_APP_CALENDAR_ACCESS_FAILED";
        throw error;
    }
}

function googleCalendarIdForLog_(calendarId) {
    const value = String(calendarId || "").trim();
    if (!value) return bt_("EMPTY");
    if (value.length <= 12) return value;
    return value.slice(0, 6) + "…" + value.slice(-6);
}

async function googleCalendarApi_(method, calendarId, eventId, event) {
    return sessionCalendarRequest_(()=>googleCalendarApiRaw_(method,calendarId,eventId,event),method);
}
async function googleCalendarApiRaw_(method, calendarId, eventId, event) {
    if(sessionTest_)throw new Error('Calendar access is disabled in the isolated archive test.');
    if (calendarLab_ && String(calendarId) !== String(readSettings_().calendar.googleCalendarId || "")) {
        throw new Error(bt_("CALENDAR_LAB_TARGET_REJECTED"));
    }
    const trace = {
        method:String(method || ""),
        kalender:googleCalendarIdForLog_(calendarId),
        eventId:eventId ? String(eventId).slice(0, 18) + "…" : "(neu)",
        summary:event && event.summary ? String(event.summary) : ""
    };
    logWrite_("TRACE", "GOOGLE", bt_("GOOGLE_API_PREPARED"), trace);
    try {
        const accessToken = await googleOauthAccessToken_();
        logWrite_("TRACE", "GOOGLE", bt_("GOOGLE_TOKEN_READY"), {
            method:trace.method,
            kalender:trace.kalender,
            tokenVorhanden:Boolean(accessToken)
        });
        const base = "https://www.googleapis.com/calendar/v3/calendars/" +
            encodeURIComponent(calendarId) + "/events";
        const url = eventId ? (base + "/" + encodeURIComponent(eventId)) : base;
        const response = await fetch(url, {
            signal:sessionRequestSignal_(),
            method,
            headers:{
                authorization:"Bearer " + accessToken,
                "content-type":"application/json"
            },
            body:event ? JSON.stringify(event) : undefined
        });
        const data = await googleResponseData_(response,url,method,accessToken);
        const googleMessage = data && data.error && data.error.message ?
            String(data.error.message) : "";
        logWrite_(response.ok ? "TRACE" : "ERROR", "GOOGLE", bt_("GOOGLE_API_RESPONSE"), {
            method:trace.method,
            kalender:trace.kalender,
            eventId:trace.eventId,
            summary:trace.summary,
            httpStatus:response.status,
            ok:response.ok,
            googleMessage
        });
        return { ok:response.ok, status:response.status, data, retryAfterMs:Math.max(0,Number(response.headers?.get("retry-after"))||0)*1000 };
    } catch (err) {
        logWrite_("ERROR", "GOOGLE", bt_("GOOGLE_API_EXCEPTION"), {
            method:trace.method,
            kalender:trace.kalender,
            eventId:trace.eventId,
            summary:trace.summary,
            fehler:String(err && err.message || err)
        });
        throw err;
    }
}

function googleCalendarEventSignature_(event) {
    const item = event || {};
    const privateData = item.extendedProperties && item.extendedProperties.private || {};
    const signatureSource = [
        String(item.summary || "").trim(),
        String(item.start && (item.start.date || item.start.dateTime) || "").slice(0, 10),
        String(item.end && (item.end.date || item.end.dateTime) || "").slice(0, 10),
        String(item.description || ""),
        String(privateData.tmdbId || ""),
        String(privateData.season || ""),
        String(privateData.episodeFrom || ""),
        String(privateData.episodeTo || "")
    ].join("|");
    return crypto.createHash("sha256").update(signatureSource).digest("hex");
}

function googleCalendarEventWasManuallyChanged_(event) {
    const privateData = event && event.extendedProperties && event.extendedProperties.private || {};
    const stored = String(privateData.serkalSignature || "");
    if (!stored) return true; // Altbestand: vorsichtshalber schützen.
    return stored !== googleCalendarEventSignature_(event);
}

async function googleCalendarFindSummaryAnywhere_(calendarId, summary) {
    const base = "https://www.googleapis.com/calendar/v3/calendars/" +
        encodeURIComponent(calendarId) + "/events";
    const url = new URL(base);
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("showDeleted", "false");
    url.searchParams.set("maxResults", "2500");
    url.searchParams.set("q", String(summary || "").trim());

    const result = await googleCalendarJsonRequest_("GET", url.toString());
    if (!result.ok) {
        const detail = result.data && result.data.error && result.data.error.message;
        throw new Error(detail || bt_("GOOGLE_EVENTS_CHECK_ALL_FAILED", { status:result.status }));
    }
    const wanted = String(summary || "").trim();
    return (Array.isArray(result.data && result.data.items) ? result.data.items : [])
        .filter(item => String(item && item.summary || "").trim() === wanted &&
            String(item && item.status || "") !== "cancelled");
}

async function googleCalendarFindExactEvents_(calendarId, summary, dateIso) {
    const base = "https://www.googleapis.com/calendar/v3/calendars/" +
        encodeURIComponent(calendarId) + "/events";
    const url = new URL(base);
    url.searchParams.set("singleEvents", "true");
    url.searchParams.set("showDeleted", "false");
    url.searchParams.set("timeMin", dateIso + "T00:00:00Z");
    url.searchParams.set("timeMax", calendarIcsNextDay_(dateIso) + "T00:00:00Z");
    url.searchParams.set("maxResults", "250");

    const result = await googleCalendarJsonRequest_("GET", url.toString());
    if (!result.ok) {
        const detail = result.data && result.data.error && result.data.error.message;
        throw new Error(detail || bt_("GOOGLE_EVENTS_CHECK_FAILED", { status:result.status }));
    }

    const wantedSummary = String(summary || "").trim();
    return (Array.isArray(result.data && result.data.items) ? result.data.items : [])
        .filter(item => {
            const itemSummary = String(item && item.summary || "").trim();
            const itemDate = String(item && item.start && (item.start.date || item.start.dateTime) || "").slice(0, 10);
            return itemSummary === wantedSummary && itemDate === dateIso && String(item && item.status || "") !== "cancelled";
        })
        .sort((a, b) => String(a && a.created || "").localeCompare(String(b && b.created || "")));
}

function googleCalendarEventId_(payload, block) {
    const identity = [
        Number(payload.tmdbId || payload.id || 0) || 0,
        Number(payload.staffelOverride || payload.staffelNummer || payload.seasonNumber || 0) || 0,
        Number(block.eFrom || 0),
        Number(block.eTo || block.eFrom || 0)
    ].join(":");
    return "serkal" + crypto.createHash("sha1").update(identity).digest("hex");
}

function googleCalendarEventIdCandidates_(payload, block) {
    const baseId = googleCalendarEventId_(payload, block);
    return Array.from({length:10}, (_unused, index) => index ? (baseId + String(index)) : baseId);
}

async function googleCalendarInsertSeason_(payload) {
    try {
        const data = payload || {};
        const provisional = Boolean(data.announcementOnly) || data.dateFlag === "ANNOUNCED";
        const title = String(data.titel || data.title || data.name || "").trim();
        const year = String(data.jahrOverride || data.jahr || data.year || "").trim();
        const seasonNumber = Number(data.staffelOverride || data.staffelNummer || data.seasonNumber ||
            String(data.staffelLabel || data.seasonLabel || "").replace(/\D/g, ""));
        const dates = (Array.isArray(data.termindaten) ? data.termindaten :
            (Array.isArray(data.episodeDates) ? data.episodeDates : []))
            .map(value => String(value || "").trim())
            .filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value));

        logWrite_("TRACE", "KAL", bt_("CALENDAR_PROCESSING_START"), {
            titel:title,
            jahr:year,
            staffel:seasonNumber,
            tmdbId:Number(data.tmdbId || data.id || 0) || null,
            termine:dates.length,
            ersterTermin:dates[0] || "",
            letzterGelieferterTermin:dates.length ? dates[dates.length - 1] : ""
        });

        /*
         * Originalregel aus SerKal 2.5 / modul5-kalender.gs:
         * Erst die letzte echte Episode bestimmen. Liegt sie vor dem
         * aktuellen Jahr, wird Google ueberhaupt nicht angesprochen.
         * Liegt sie im aktuellen Jahr oder spaeter, wird die ganze Staffel
         * eingetragen. Diese Pruefung muss vor Kalender-ID und OAuth stehen.
         */
        if (!title || !/^\d{4}$/.test(year) || !seasonNumber || !dates.length) {
            return { ok:false, message:bt_("CALENDAR_ENTRY_INCOMPLETE"), reason:"invalid_input" };
        }

        let lastDate = null;
        let lastIso = "";
        for (const iso of dates) {
            const parsed = new Date(iso + "T00:00:00");
            if (Number.isNaN(parsed.getTime())) continue;
            if (!lastDate || parsed.getTime() > lastDate.getTime()) {
                lastDate = parsed;
                lastIso = iso;
            }
        }
        if (!lastDate) {
            return { ok:false, message:bt_("CALENDAR_NO_DATES"), reason:"no_valid_dates" };
        }

        const currentYear = new Date().getFullYear();
        if (lastDate.getFullYear() < currentYear) {
            logWrite_("INFO", "KAL",
                bt_("CALENDAR_PAST_SKIPPED"),
                {
                    titel:title,
                    jahr:year,
                    staffel:"S" + calendarPad2_(seasonNumber),
                    lastDate:lastIso,
                    currentYear
                });
            return {
                ok:true,
                mode:"google",
                skipped:true,
                reason:"past_season",
                created:0,
                updated:0,
                events:0,
                lastDate:lastIso,
                currentYear
            };
        }

        const settings = readSettings_();
        logWrite_("TRACE", "KAL", bt_("GOOGLE_TARGET_DETECT"), {
            kalenderModus:String(settings && settings.calendar && settings.calendar.mode || ""),
            bisherGespeichert:googleCalendarIdForLog_(settings && settings.calendar && settings.calendar.googleCalendarId),
            letzterTermin:lastIso,
            aktuellesJahr:currentYear
        });
        const resolvedCalendar = await googleResolveSerkalCalendar_();
        const calendarId = String(resolvedCalendar.id || "").trim();

        const seasonLabel = "S" + calendarPad2_(seasonNumber);
        const blocks = calendarBlocks_(dates);
        logWrite_("TRACE", "KAL", bt_("GOOGLE_BLOCKS_CREATED"), {
            titel:title,
            staffel:seasonLabel,
            blockAnzahl:blocks.length,
            bloecke:blocks.map(block => ({
                datum:block.date,
                episodeVon:block.eFrom,
                episodeBis:block.eTo
            }))
        });
        let created = 0;
        let updated = 0;
        let duplicatesRemoved = 0;
        let protectedEvents = 0;

        /*
         * Vor dem Schreiben alle gleichnamigen Termine an anderen Tagen prüfen.
         * Ein vorhandener SerKal-Termin darf nur dann verschoben werden, wenn
         * seine stabile Serien-/Staffel-/Folgenidentität passt und seine
         * gespeicherte Signatur unverändert ist. Unklare Termine schützen wir
         * vor Änderungen und melden den Vorgang als geschützt zurück.
         */
        const exactEventsBySummary = new Map();
        const movedEventsBySummary = new Map();
        for (const block of blocks) {
            const summary = title + " (" + year + ") " + seasonLabel + "E" + calendarPad2_(block.eFrom) +
                (block.eTo !== block.eFrom ? ("–E" + calendarPad2_(block.eTo)) : "");
            const exact = await googleCalendarFindExactEvents_(calendarId, summary, block.date);
            exactEventsBySummary.set(summary, exact);
            if (exact.length) continue;

            const elsewhere = await googleCalendarFindSummaryAnywhere_(calendarId, summary);
            const oldDateEvents = elsewhere.filter(event =>
                String(event && event.start && (event.start.date || event.start.dateTime) || "").slice(0, 10) !== block.date
            );
            if (!oldDateEvents.length) continue;

            const trusted = oldDateEvents.find(event => {
                const privateData = event && event.extendedProperties && event.extendedProperties.private || {};
                return String(privateData.serkal || "") === "1" &&
                    String(privateData.tmdbId || "") === String(data.tmdbId || data.id || "") &&
                    String(privateData.season || "").toUpperCase() === seasonLabel &&
                    String(privateData.episodeFrom || "") === String(block.eFrom) &&
                    String(privateData.episodeTo || "") === String(block.eTo || block.eFrom) &&
                    !googleCalendarEventWasManuallyChanged_(event);
            });
            if (!trusted) {
                protectedEvents++;
                logWrite_("INFO", "WARTUNG", bt_("GOOGLE_MANUAL_MOVE_PROTECTED"), {
                    titel:summary,
                    archivDatum:block.date,
                    kalenderDatum:String(oldDateEvents[0] && oldDateEvents[0].start &&
                        (oldDateEvents[0].start.date || oldDateEvents[0].start.dateTime) || "").slice(0, 10)
                });
                return {
                    ok:true, mode:"google", skipped:true, protected:true,
                    reason:"manual_calendar_change", created:0, updated:0,
                    duplicatesRemoved:0, protectedEvents, events:blocks.length, calendarId
                };
            }
            movedEventsBySummary.set(summary, trusted);
        }

        for (const block of blocks) {
            logWrite_("TRACE", "KAL", bt_("GOOGLE_BLOCK_START"), {
                datum:block.date,
                episodeVon:block.eFrom,
                episodeBis:block.eTo
            });
            const summary = title + " (" + year + ") " + seasonLabel + "E" + calendarPad2_(block.eFrom) +
                (block.eTo !== block.eFrom ? ("–E" + calendarPad2_(block.eTo)) : "");
            const eventBase = {
                summary,
                description:"SerKal",
                start:{ date:block.date },
                end:{ date:calendarIcsNextDay_(block.date) },
                transparency:"transparent",
                extendedProperties:{ private:{
                    serkal:"1",
                    tmdbId:String(data.tmdbId || data.id || ""),
                    season:seasonLabel,
                    episodeFrom:String(block.eFrom),
                    episodeTo:String(block.eTo)
                } }
            };
            eventBase.extendedProperties.private.serkalSignature =
                googleCalendarEventSignature_(eventBase);

            /*
             * Wichtig: Alte SerKal-Versionen haben andere Google-Event-IDs
             * verwendet. Deshalb vor einer Neuanlage fachlich nach dem
             * exakten Titel am exakten Tag suchen.
             */
            const exactEvents = exactEventsBySummary.get(summary) || [];
            if (exactEvents.length) {
                const keep = exactEvents[0];
                const keepId = String(keep && keep.id || "");
                if (!keepId) throw new Error(bt_("GOOGLE_EVENT_NO_ID"));

                /*
                 * Vorhanden heißt unantastbar. Es erfolgt kein PUT.
                 * Bei exakten Doppelungen bleibt der älteste Termin stehen.
                 */
                for (const duplicate of exactEvents.slice(1)) {
                    const duplicateId = String(duplicate && duplicate.id || "");
                    if (!duplicateId || duplicateId === keepId) continue;
                    const deleteResult = await googleCalendarApi_("DELETE", calendarId, duplicateId, null);
                    if (!deleteResult.ok && deleteResult.status !== 404 && deleteResult.status !== 410) {
                        const detail = deleteResult.data && deleteResult.data.error && deleteResult.data.error.message;
                        throw new Error(detail || bt_("GOOGLE_DUPLICATE_REMOVE_FAILED", { status:deleteResult.status }));
                    }
                    duplicatesRemoved++;
                    logWrite_("INFO", "WARTUNG", bt_("GOOGLE_DUPLICATE_REMOVED"), {
                        titel:summary,
                        datum:block.date,
                        behalten:keepId.slice(0, 18) + "…",
                        entfernt:duplicateId.slice(0, 18) + "…"
                    });
                }
                continue;
            }

            const movedEvent = movedEventsBySummary.get(summary);
            if (movedEvent) {
                const movedId = String(movedEvent.id || "");
                if (!movedId) throw new Error(bt_("GOOGLE_EVENT_NO_ID"));
                const movedResult = await googleCalendarApi_("PUT", calendarId, movedId, eventBase);
                if (!movedResult.ok) {
                    const detail = movedResult.data && movedResult.data.error && movedResult.data.error.message;
                    throw new Error(detail || bt_("GOOGLE_HTTP_ERROR", { status:movedResult.status }));
                }
                updated++;
                logWrite_("INFO", "WARTUNG", bt_("MAINT_CHANGE_APPLIED"), {
                    titel:summary,
                    kalenderAlt:String(movedEvent.start && (movedEvent.start.date || movedEvent.start.dateTime) || "").slice(0, 10),
                    kalenderNeu:block.date
                });
                continue;
            }

            let stored = false;
            for (const eventId of googleCalendarEventIdCandidates_(data, block)) {
                const event = Object.assign({id:eventId}, eventBase);
                let result = await googleCalendarApi_("POST", calendarId, "", event);
                if (result.ok) {
                    created++;
                    stored = true;
                    break;
                }
                if (result.status !== 409) {
                    const detail = result.data && (result.data.error && result.data.error.message || result.data.error_description);
                    throw new Error(detail || bt_("GOOGLE_HTTP_ERROR", { status:result.status }));
                }

                const existingResult = await googleCalendarApi_("GET", calendarId, eventId, null);
                if (existingResult.ok && existingResult.data) {
                    /* Eine direkt gelesene geloeschte Ressource ist kein
                       vorhandener, schuetzenswerter Termin. Naechste ID testen. */
                    if (String(existingResult.data.status || "").toLowerCase() === "cancelled") {
                        continue;
                    }
                    if (googleCalendarEventWasManuallyChanged_(existingResult.data)) {
                        protectedEvents++;
                        stored = true;
                        logWrite_("INFO", "WARTUNG", bt_("GOOGLE_MANUAL_CHANGE_PROTECTED"), {
                            titel:summary,
                            eventId:eventId.slice(0, 18) + "…"
                        });
                        break;
                    }

                    result = await googleCalendarApi_("PUT", calendarId, eventId, eventBase);
                    if (result.ok) {
                        updated++;
                        stored = true;
                        break;
                    }
                    if (result.status === 404 || result.status === 410) continue;
                } else if (existingResult.status === 404 || existingResult.status === 410) {
                    continue;
                }

                const detail = (result.data && (result.data.error && result.data.error.message || result.data.error_description)) ||
                    (existingResult.data && existingResult.data.error && existingResult.data.error.message);
                throw new Error(detail || bt_("GOOGLE_HTTP_ERROR", { status:(result.status || existingResult.status) }));
            }
            if (!stored) {
                /*
                 * Google gibt einmal verwendete benutzerdefinierte Event-IDs
                 * nach dem Loeschen nicht verlaesslich frei. Nach ausgeschoepften
                 * SerKal-Kandidaten deshalb Google eine neue ID vergeben lassen.
                 * Die fachliche Suche oben verhindert trotzdem Doppeltermine.
                 */
                const freshResult = await googleCalendarApi_("POST", calendarId, "", eventBase);
                if (freshResult.ok) {
                    created++;
                    stored = true;
                    logWrite_("INFO", "KAL", bt_("GOOGLE_EVENT_RECREATED"), {
                        titel:summary,
                        datum:block.date
                    });
                } else {
                    const detail = freshResult.data && (freshResult.data.error && freshResult.data.error.message || freshResult.data.error_description);
                    throw new Error(detail || bt_("GOOGLE_OLD_EVENT_LOST"));
                }
            }
        }

        let announcementsRemoved = 0;
        if (!provisional && Number(data.tmdbId || data.id || 0)) {
            const allEvents = await googleCalendarManagedEvents_(calendarId, true);
            const announcedPrefix = String(bt_("CALENDAR_ANNOUNCED_START") || "").trim().toLocaleLowerCase("de-DE") + ":";
            for (const event of allEvents) {
                const privateData = event && event.extendedProperties && event.extendedProperties.private || {};
                const sameSeason = String(privateData.tmdbId || "") === String(data.tmdbId || data.id || "") &&
                    String(privateData.season || "").toUpperCase() === seasonLabel;
                const summaryText = String(event && event.summary || "").trim();
                const isAnnouncement = String(privateData.serkal || "") === "announcement" ||
                    (announcedPrefix !== ":" && summaryText.toLocaleLowerCase("de-DE").startsWith(announcedPrefix));
                if (!sameSeason || !isAnnouncement) continue;
                const storedSignature = String(privateData.serkalSignature || "");
                if (storedSignature && googleCalendarEventWasManuallyChanged_(event)) continue;
                const announcementId = String(event && event.id || "");
                if (!announcementId) continue;
                const deleted = await googleCalendarApi_("DELETE", calendarId, announcementId, null);
                if (!deleted.ok && deleted.status !== 404 && deleted.status !== 410) {
                    const detail = deleted.data && deleted.data.error && deleted.data.error.message;
                    throw new Error(detail || bt_("MAINT_STALE_REMOVE_FAILED"));
                }
                announcementsRemoved++;
                logWrite_("INFO", "WARTUNG", bt_("MAINT_CHANGE_APPLIED"), {
                    titel:summaryText,
                    entfernterAnkuendigungstermin:String(event.start && (event.start.date || event.start.dateTime) || "").slice(0, 10)
                });
            }
        }
        return {
            ok:true, mode:"google", created, updated, duplicatesRemoved,
            protectedEvents, removed:announcementsRemoved, events:blocks.length, calendarId
        };
    } catch (err) {
        logWrite_("ERROR", "KAL", bt_("GOOGLE_ENTRY_FINAL_FAILED"), {
            fehler:String(err && err.message || err)
        });
        return googleCalendarPublicFailure_({ action:"insert" });
    }
}

let maintenanceRunning_ = false;
let maintenanceStatus_ = {
    ok:true,
    phase:"bereit",
    text:bt_("MAINT_READY"),
    datei:"",
    nr:0,
    gesamt:0
};

function maintenanceSetStatus_(phase, textValue, entry, nr, total) {
    maintenanceStatus_ = {
        ok:phase !== "fehler",
        phase:String(phase || ""),
        text:String(textValue || ""),
        datei:String(entry && entry.fileName || ""),
        fileName:String(entry && entry.fileName || ""),
        nr:Number(nr || 0),
        gesamt:Number(total || 0)
    };
    return maintenanceStatus_;
}

function maintenanceGetStatus_() {
    return Object.assign({}, maintenanceStatus_, { running:maintenanceRunning_ });
}

/*
 * Desktop-Port des alten Modul-10-Grundgedankens.
 *
 * Sicherheitsreihenfolge:
 *   1. Archiv nur lesen und eindeutige TMDB-IDs sammeln.
 *   2. Einen gemeinsamen TMDB-Pruefbestand im Arbeitsspeicher aufbauen.
 *   3. Gueltige Cache-Daten wiederverwenden; nur faellige Serien abfragen.
 *   4. Archiv/TMDB vergleichen und Abweichungen protokollieren.
 *   5. Nur vollstaendige, ungeschuetzte Abweichungen kontrolliert uebernehmen.
 *
 * Unvollstaendige TMDB-Daten und manuell geschuetzte Eintraege bleiben
 * unangetastet. Vor jeder Archiv-Aenderung wird der Originalinhalt gehalten
 * und bei einem Kalenderfehler wiederhergestellt.
 */

const MAINTENANCE_CACHE_VERSION = 1;
const MAINTENANCE_MAX_PARALLEL = 3;
const MAINTENANCE_DAY_MS = 24 * 60 * 60 * 1000;

function maintenanceCachePath_() {
    return path.join(app.getPath("userData"), "maintenance_tmdb_cache.json");
}

function maintenanceReadCache_() {
    try {
        const file = maintenanceCachePath_();
        if (!fs.existsSync(file)) return { version:MAINTENANCE_CACHE_VERSION, series:{} };
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!data || typeof data !== "object" || !data.series || typeof data.series !== "object") {
            return { version:MAINTENANCE_CACHE_VERSION, series:{} };
        }
        return { version:MAINTENANCE_CACHE_VERSION, series:data.series };
    } catch (err) {
        logWrite_("WARN", "WARTUNG", bt_("MAINT_CACHE_READ_FAILED"), {
            fehler:String(err && err.message || err)
        });
        return { version:MAINTENANCE_CACHE_VERSION, series:{} };
    }
}

function maintenanceWriteCache_(cache) {
    const file = maintenanceCachePath_();
    fs.mkdirSync(path.dirname(file), { recursive:true });
    fs.writeFileSync(file, JSON.stringify({
        version:MAINTENANCE_CACHE_VERSION,
        updatedAt:new Date().toISOString(),
        series:cache && cache.series || {}
    }, null, 2) + "\n", "utf8");
}

function maintenanceSeasonNumber_(entry) {
    return Number(String(entry && (entry.staffelLabel || entry.seasonLabel || entry.staffel) || "").replace(/\D/g, "")) || 0;
}

function maintenanceLastDate_(entries) {
    let last = "";
    for (const entry of Array.isArray(entries) ? entries : []) {
        const dates = Array.isArray(entry && entry.termindaten) ? entry.termindaten : [];
        for (const value of dates) {
            const date = String(value || "");
            if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date > last) last = date;
        }
    }
    return last;
}

function maintenanceCacheMaxAgeMs_(entries) {
    const last = maintenanceLastDate_(entries);
    const today = new Date().toISOString().slice(0, 10);
    const currentYear = new Date().getFullYear();

    if (last && last >= today) return MAINTENANCE_DAY_MS;
    if (last && Number(last.slice(0, 4)) >= currentYear - 1) return 7 * MAINTENANCE_DAY_MS;
    return 90 * MAINTENANCE_DAY_MS;
}

function maintenanceCacheIsFresh_(cached, entries) {
    const fetchedAt = Date.parse(String(cached && cached.fetchedAt || ""));
    return Number.isFinite(fetchedAt) &&
        (Date.now() - fetchedAt) >= 0 &&
        (Date.now() - fetchedAt) < maintenanceCacheMaxAgeMs_(entries);
}

function maintenanceGroups_(entries) {
    const groups = new Map();
    const withoutTmdbId = [];

    for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry?.mediaType === "movie") continue;
        const tmdbId = Number(entry && entry.tmdbId || 0);
        if (!tmdbId) {
            withoutTmdbId.push(entry);
            continue;
        }
        const key = String(tmdbId);
        if (!groups.has(key)) groups.set(key, { tmdbId, entries:[] });
        groups.get(key).entries.push(entry);
    }

    return { groups:Array.from(groups.values()), withoutTmdbId };
}

function maintenanceDatesEqual_(left, right) {
    const a = (Array.isArray(left) ? left : []).map(String);
    const b = (Array.isArray(right) ? right : []).map(String);
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function maintenanceEntryDates_(entry) {
    return Array.isArray(entry && entry.datesOriginal) && entry.datesOriginal.length
        ? entry.datesOriginal.map(String)
        : (Array.isArray(entry && entry.termindaten) ? entry.termindaten.map(String) : []);
}

function maintenanceSeasonIsComplete_(analysed) {
    const count = Number(analysed && analysed.episodeCount || 0);
    const dates = Array.isArray(analysed && analysed.episodeDates) ? analysed.episodeDates : [];
    return analysed?.complete === true && count > 1 && dates.length === count &&
        dates.every(value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")));
}

// Originalregel aus SerKal 2.5:
// unvollstaendige oder noch laufende letzte Archivstaffel verhindert eine
// automatische Uebernahme der naechsten Staffel.
function maintenanceArchiveLatestSeasonRunning_(entries, maxSeason) {
    const today = new Date().toISOString().slice(0, 10);
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (maintenanceSeasonNumber_(entry) !== Number(maxSeason || 0)) continue;
        const episodeCount = Number(entry && (entry.episoden || entry.eps) || 0);
        const dates = maintenanceEntryDates_(entry);
        if (episodeCount && dates.length && dates.length < episodeCount) return true;
        if (!dates.length) return true;
        const last = String(dates[dates.length - 1] || "");
        if (/^\d{4}-\d{2}-\d{2}$/.test(last) && last >= today) return true;
    }
    return false;
}

function maintenanceAnalyse_(groups, snapshot) {
    const findings = [];

    for (const group of groups) {
        const record = snapshot.get(String(group.tmdbId));
        if (!record || record.ok === false || !record.tv) continue;

        const tv = record.tv;
        const title = String(tv.name || group.entries[0] && group.entries[0].titel || "");
        const maxArchiveSeason = group.entries.reduce((max, entry) =>
            Math.max(max, maintenanceSeasonNumber_(entry)), 0);
        const maxTmdbSeasonCount = Number(tv.number_of_seasons || 0) || 0;

        const firstArchiveSeason=Math.min(...group.entries.map(maintenanceSeasonNumber_).filter(n=>n>0));
        for (let maxTmdbSeason=firstArchiveSeason; maxTmdbSeason<=maxTmdbSeasonCount; maxTmdbSeason++) {
            if(group.entries.some(e=>maintenanceSeasonNumber_(e)===maxTmdbSeason))continue;
            const seasonRecord = record.seasons && record.seasons[String(maxTmdbSeason)];
            const seasonData = seasonRecord && seasonRecord.ok && seasonRecord.data
                ? seasonRecord.data : null;
            const analysed = seasonData ? analyseSeason_(seasonData,(tv.seasons||[]).find(s=>Number(s.season_number)===maxTmdbSeason)||{}) : null;
            const episodeCount = Number(analysed && analysed.episodeCount || 0);
            // Schutz gegen vorläufige TMDB-Platzhalter:
            // 1 Episode + 1 Termin ist formal vollständig, aber für eine neu
            // angekündigte Staffel noch kein belastbarer Staffelbestand.
            const complete = maintenanceSeasonIsComplete_(analysed) && episodeCount > 1;
            const previousRunning = maintenanceArchiveLatestSeasonRunning_(group.entries, maxArchiveSeason);
            let type = "NEW_SEASON_ANNOUNCED";
            let action = "observe";
            let reason = episodeCount === 1 ? bt_("MAINT_REASON_PRELIMINARY") : bt_("MAINT_REASON_ANNOUNCED");

            if (complete && previousRunning && !require(path.join(__dirname,"../common/maintenance-follow")).eligible(group.entries,maxTmdbSeason)) {
                type = "NEW_SEASON_REVIEW";
                action = "review";
                reason = bt_("MAINT_REASON_PREVIOUS_RUNNING");
            } else if (complete) {
                type = "NEW_SEASON_READY";
                action = "apply";
                reason = bt_("MAINT_REASON_COMPLETE");
            }

            findings.push({
                type,
                action,
                reason,
                tmdbId:group.tmdbId,
                title,
                fileName:String(group.entries[0] && group.entries[0].fileName || ""),
                archiveSeason:maxArchiveSeason,
                tmdbSeason:maxTmdbSeason,
                episodeCount:Number(analysed && analysed.episodeCount || 0),
                dateCount:Array.isArray(analysed && analysed.episodeDates) ? analysed.episodeDates.length : 0,
                previousSeasonRunning:previousRunning
            });
        }

        for (const entry of group.entries) {
            const seasonNumber = maintenanceSeasonNumber_(entry);
            const season = record.seasons && record.seasons[String(seasonNumber)];
            if (!season || season.ok === false || !season.data) continue;

            const analysed = analyseSeason_(season.data,(tv.seasons||[]).find(s=>Number(s.season_number)===seasonNumber)||{});
            const seasonComplete = maintenanceSeasonIsComplete_(analysed) && analysed.episodeCount>=Number(entry.episoden||entry.eps||0);
            const flags = Number(entry.manualFlags || 0);
            const archiveEpisodes = Number(entry && (entry.episoden || entry.eps) || 0);

            if (analysed.episodeCount && analysed.episodeCount !== archiveEpisodes) {
                const manualProtected = Boolean(flags & SERKAL_MANUAL_EPISODES);
                findings.push({
                    type:manualProtected ? "EPISODE_COUNT_PROTECTED" : "EPISODE_COUNT_READY",
                    action:manualProtected ? "protected" : (seasonComplete ? "apply" : "observe"),
                    reason:manualProtected ? bt_("MAINT_EPISODES_PROTECTED") :
                        (seasonComplete ? bt_("MAINT_EPISODES_DIFFER") : bt_("MAINT_EPISODES_INCOMPLETE")),
                    tmdbId:group.tmdbId,
                    title,
                    fileName:String(entry.fileName || ""),
                    seasonNumber,
                    archiveValue:archiveEpisodes,
                    tmdbValue:analysed.episodeCount,
                    manualProtected,
                    tmdbComplete:seasonComplete
                });
            }

            const archiveDates = maintenanceEntryDates_(entry);
            if (analysed.episodeDates.length && !maintenanceDatesEqual_(archiveDates, analysed.episodeDates)) {
                const manualProtected = Boolean(flags & SERKAL_MANUAL_CALENDAR);
                findings.push({
                    type:manualProtected ? "DATES_PROTECTED" : "DATES_READY",
                    action:manualProtected ? "protected" : (seasonComplete ? "apply" : "observe"),
                    reason:manualProtected ? bt_("MAINT_DATES_PROTECTED") :
                        (seasonComplete ? bt_("MAINT_DATES_DIFFER") : bt_("MAINT_DATES_INCOMPLETE")),
                    tmdbId:group.tmdbId,
                    title,
                    fileName:String(entry.fileName || ""),
                    seasonNumber,
                    archiveCount:archiveDates.length,
                    tmdbCount:analysed.episodeDates.length,
                    archiveDates,
                    tmdbDates:analysed.episodeDates.map(String),
                    manualProtected,
                    tmdbComplete:seasonComplete
                });
            }
        }
    }

    return findings;
}

function maintenanceOperationKey_(tmdbId, seasonNumber) {
    return String(Number(tmdbId || 0)) + ":" + String(Number(seasonNumber || 0));
}

function maintenanceBuildOperations_(groups, snapshot, findings) {
    const operations = new Map();
    const groupsByTmdb = new Map(groups.map(group => [String(group.tmdbId), group]));

    for (const finding of Array.isArray(findings) ? findings : []) {
        if (String(finding && finding.action || "") !== "apply") continue;
        const tmdbId = Number(finding.tmdbId || 0);
        const seasonNumber = Number(finding.tmdbSeason || finding.seasonNumber || 0);
        const group = groupsByTmdb.get(String(tmdbId));
        const record = snapshot.get(String(tmdbId));
        const seasonRecord = record && record.seasons && record.seasons[String(seasonNumber)];
        if (!group || !record || !seasonRecord || !seasonRecord.ok || !seasonRecord.data) continue;

        const analysed = analyseSeason_(seasonRecord.data,(record.tv.seasons||[]).find(s=>Number(s.season_number)===seasonNumber)||{});
        if (!maintenanceSeasonIsComplete_(analysed)) continue;
        const existing = group.entries.find(entry => maintenanceSeasonNumber_(entry) === seasonNumber) || null;
        if (existing && !require("../common/season-policy").canUpdateExisting(
            analysed, existing.episoden || existing.eps, existing.manualFlags)) continue;
        const base = existing || group.entries[0];
        if (!base) continue;
        if(!existing && !require(path.join(__dirname,"../common/maintenance-follow")).eligible(group.entries,seasonNumber))continue;

        const key = maintenanceOperationKey_(tmdbId, seasonNumber);
        if (operations.has(key)) continue;
        operations.set(key, {
            key,
            isNew:!existing,
            entry:existing,
            fileName:String(base.fileName || archiveFileName_(base.titel, base.jahr)),
            payload:{
                titel:String(base.titel || record.tv && record.tv.name || ""),
                jahr:String(base.jahr || base.year || ""),
                staffelNummer:seasonNumber,
                tmdbId,
                episoden:Number(analysed.episodeCount || 0),
                termindaten:analysed.episodeDates.map(String),
                descDE:!existing ? String(record.tv && record.tv.overview || "") : ""
            },
            findingTypes:[]
        });
    }

    for (const finding of Array.isArray(findings) ? findings : []) {
        if (String(finding && finding.action || "") !== "apply") continue;
        const operation = operations.get(maintenanceOperationKey_(
            finding.tmdbId,
            finding.tmdbSeason || finding.seasonNumber
        ));
        if (operation) operation.findingTypes.push(String(finding.type || ""));
    }
    return Array.from(operations.values());
}

function maintenanceArchiveSnapshot_(operation) {
    const folder = archiveFolderPath_();
    if (!folder || !archiveEnsureFolder_(folder)) throw new Error(bt_("ARCHIVE_FOLDER_MISSING", { folder }));
    const fileName = String(operation && operation.fileName || "");
    if (!fileName || path.basename(fileName) !== fileName) throw new Error(bt_("ARCHIVE_FILENAME_INVALID"));
    const fullPath = path.join(folder, fileName);
    return {
        fullPath,
        existed:fs.existsSync(fullPath),
        content:fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : ""
    };
}

function maintenanceRestoreArchive_(snapshot) {
    if (!snapshot) return;
    if (snapshot.existed) {
        fs.writeFileSync(snapshot.fullPath, snapshot.content, "utf8");
    } else if (fs.existsSync(snapshot.fullPath)) {
        fs.unlinkSync(snapshot.fullPath);
    }
}

function maintenanceWriteArchive_(operation) {
    if (operation.isNew) {
        const inserted = archiveInsert_(operation.payload);
        if (!inserted || inserted.ok === false) {
            throw new Error(String(inserted && inserted.message || bt_("MAINT_NEW_SEASON_SAVE_FAILED")));
        }
        return inserted;
    }

    const snapshot = maintenanceArchiveSnapshot_(operation);
    const label = "S" + String(operation.payload.staffelNummer).padStart(2, "0");
    const lines = snapshot.content.split(/\r?\n/);
    const index = lines.findIndex(line => new RegExp("^" + label + "(?:\\b|;|\\|)", "i")
        .test(String(line || "").trim()));
    if (index < 0) throw new Error(bt_("SEASON_NOT_FOUND", { value:operation.fileName + " / " + label }));

    let line = String(lines[index] || "").trim();
    const flags=Number(archiveField_(line,"manualFlags")||0);
    if(!(flags & SERKAL_MANUAL_EPISODES))line = archiveSetField_(line, "eps", String(operation.payload.episoden));
    if(!(flags & SERKAL_MANUAL_CALENDAR)) {
        line = archiveSetField_(line, "startOriginal", String(operation.payload.termindaten[0] || ""));
        line = archiveSetField_(line, "dates", archiveCompactDates_(operation.payload.termindaten).join(","));
        line = archiveSetField_(line, "announcementOnly", "0");
    }
    lines[index] = line;
    const tempPath = snapshot.fullPath + ".serkal-maint-tmp";
    fs.writeFileSync(tempPath, lines.join("\n").replace(/\n*$/, "\n"), "utf8");
    fs.renameSync(tempPath, snapshot.fullPath);
    return { ok:true, fileName:operation.fileName, staffelLabel:label };
}

async function googleCalendarManagedEvents_(calendarId, includeLegacy, includeDeleted) {
    const all = [];
    let pageToken = "";
    do {
        const base = "https://www.googleapis.com/calendar/v3/calendars/" +
            encodeURIComponent(calendarId) + "/events";
        const url = new URL(base);
        url.searchParams.set("singleEvents", "true");
        url.searchParams.set("showDeleted", includeDeleted ? "true" : "false");
        url.searchParams.set("maxResults", "2500");
        /*
         * Normale Wartung arbeitet nur mit eindeutig von SerKal markierten
         * Terminen. Die Dublettenbereinigung muss zusätzlich den Altbestand
         * sehen, dessen Termine diese Markierung noch nicht besaßen.
         */
        if (!includeLegacy) {
            url.searchParams.append("privateExtendedProperty", "serkal=1");
        }
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const result = await googleCalendarJsonRequest_("GET", url.toString());
        if (!result.ok) {
            const detail = result.data && result.data.error && result.data.error.message;
            logWrite_("ERROR","SYNC",bt_("COPY_CALENDAR_READ_LOG"),{kalender:googleCalendarIdForLog_(calendarId),httpStatus:result.status,googleMessage:detail||""});
            const code=[404,410].includes(result.status)?"COPY_CALENDAR_TARGET_MISSING":result.status===403?"COPY_CALENDAR_ACCESS_DENIED":"COPY_CALENDAR_READ_FAILED";
            throw Object.assign(new Error(code),{code,status:result.status});
        }
        all.push(...(Array.isArray(result.data && result.data.items) ? result.data.items : []));
        pageToken = String(result.data && result.data.nextPageToken || "");
    } while (pageToken);

    return all;
}

async function googleCalendarManagedSeasonEvents_(calendarId, tmdbId, seasonNumber) {
    const seasonLabel = "S" + calendarPad2_(seasonNumber);
    const all = await googleCalendarManagedEvents_(calendarId);
    return all.filter(event => {
        const privateData = event && event.extendedProperties && event.extendedProperties.private || {};
        return String(privateData.tmdbId || "") === String(tmdbId) &&
            String(privateData.season || "").toUpperCase() === seasonLabel;
    });
}

function maintenanceCalendarDuplicateKey_(event) {
    const date = String(event && event.start &&
        (event.start.date || event.start.dateTime) || "").slice(0, 10);
    const rawSummary = String(event && event.summary || "");
    // Für die Dublettenprüfung zählen ausschließlich Buchstaben und Zahlen.
    // Leerzeichen sowie Satz- und Sonderzeichen dürfen alte und neue
    // Schreibweisen desselben Kalendertermins nicht voneinander unterscheiden.
    const summary = rawSummary
        .normalize("NFKC")
        .toLocaleLowerCase("de-DE")
        .replace(/[^\p{L}\p{N}]+/gu, "");
    return date && summary ? (summary + "|" + date) : "";
}

async function maintenanceCleanupCalendarDuplicates_() {
    const settings = readSettings_();
    if (String(settings && settings.calendar && settings.calendar.mode || "").toLowerCase() !== "google") {
        return { ok:true, removed:0, protected:0, skipped:true };
    }
    const resolved = await googleResolveSerkalCalendar_();
    const calendarId = String(resolved.id || "").trim();
    // Der eigene SerKal-Kalender darf Alttermine ohne serkal=1 enthalten.
    const events = await googleCalendarManagedEvents_(calendarId, true);
    const groups = new Map();
    for (const event of events) {
        if(event.extendedProperties?.private?.serkal==="announcement")continue;
        const key = maintenanceCalendarDuplicateKey_(event);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(event);
    }

    const duplicateGroups = Array.from(groups.values())
        .filter(items => items.length > 1);
    logWrite_("INFO", "WARTUNG", bt_("MAINT_DUPLICATE_CHECK"), {
        kalenderTermine:events.length,
        vergleichbareTermine:Array.from(groups.values()).reduce((sum, items) => sum + items.length, 0),
        doppelgruppen:duplicateGroups.length,
        doppeltermine:duplicateGroups.reduce((sum, items) => sum + items.length - 1, 0)
    });

    let removed = 0;
    let protectedCount = 0;
    for (const duplicates of groups.values()) {
        if (duplicates.length < 2) continue;
        duplicates.sort((a, b) => String(a && a.created || "").localeCompare(String(b && b.created || "")));
        /*
         * Eine vorhandene SerKal-Signatur, die nicht mehr zum Termin passt,
         * beweist eine händische Änderung und hat Vorrang. Fehlende Signaturen
         * kennzeichnen dagegen auch den SerKal-Altbestand und dürfen bei einer
         * exakten Dublette nicht pauschal jede Bereinigung blockieren.
         */
        const manual = duplicates.filter(event => {
            const privateData = event && event.extendedProperties && event.extendedProperties.private || {};
            const stored = String(privateData.serkalSignature || "");
            return !!stored && googleCalendarEventWasManuallyChanged_(event);
        });
        const keep = manual[0] || duplicates[0];
        for (const event of duplicates) {
            if (event === keep) continue;
            const privateData = event && event.extendedProperties && event.extendedProperties.private || {};
            const stored = String(privateData.serkalSignature || "");
            if (stored && googleCalendarEventWasManuallyChanged_(event)) {
                protectedCount++;
                continue;
            }
            const eventId = String(event && event.id || "");
            if (!eventId) continue;
            const deleted = await googleCalendarApi_("DELETE", calendarId, eventId, null);
            if (!deleted.ok && deleted.status !== 404 && deleted.status !== 410) {
                const detail = deleted.data && deleted.data.error && deleted.data.error.message;
                throw new Error(detail || bt_("MAINT_DUPLICATE_REMOVE_FAILED"));
            }
            removed++;
            logWrite_("INFO", "WARTUNG", bt_("MAINT_DUPLICATE_CLEANED"), {
                titel:String(event.summary || ""),
                datum:String(event.start && (event.start.date || event.start.dateTime) || "").slice(0, 10),
                entfernt:eventId.slice(0, 18) + "…"
            });
        }
    }
    return { ok:true, removed, protected:protectedCount, skipped:false };
}

async function maintenanceSyncCalendar_(operation) {
    const settings = readSettings_();
    const mode = String(settings && settings.calendar && settings.calendar.mode || "none").toLowerCase();
    if(copyLocalMode_)return {ok:true,skipped:true,reason:"local_sync_pending"};
    if (mode !== "google") {
        return { ok:true, skipped:true, reason:mode === "ics" ? "ics_requires_export" : "calendar_disabled", created:0, updated:0, removed:0 };
    }

    const dates = operation.payload.termindaten;
    const lastDate = dates.length ? dates[dates.length - 1] : "";
    if (Number(lastDate.slice(0, 4)) < new Date().getFullYear()) {
        return { ok:true, skipped:true, reason:"past_season", created:0, updated:0, removed:0 };
    }

    const resolved = await googleResolveSerkalCalendar_();
    const calendarId = String(resolved.id || "").trim();
    const existing = await googleCalendarManagedSeasonEvents_(
        calendarId,
        operation.payload.tmdbId,
        operation.payload.staffelNummer
    );

    // Eine händische Änderung im Google-Kalender ist die Ultima Ratio:
    // Dann bleibt die komplette Staffel in Archiv und Kalender unberührt.
    const manuallyChanged = existing.filter(googleCalendarEventWasManuallyChanged_);
    if (manuallyChanged.length) {
        return { ok:true, skipped:true, protected:true, reason:"manual_calendar_change", created:0, updated:0, removed:0 };
    }

    const wanted = new Set(calendarBlocks_(dates).map(block => [
        String(block.eFrom), String(block.eTo), String(block.date)
    ].join("|")));
    let removed = 0;
    for (const event of existing) {
        const privateData = event.extendedProperties && event.extendedProperties.private || {};
        const eventDate = String(event.start && (event.start.date || event.start.dateTime) || "").slice(0, 10);
        const key = [String(privateData.episodeFrom || ""), String(privateData.episodeTo || ""), eventDate].join("|");
        if (wanted.has(key)) continue;
        const eventId = String(event.id || "");
        if (!eventId) continue;
        const deleted = await googleCalendarApi_("DELETE", calendarId, eventId, null);
        if (!deleted.ok && deleted.status !== 404 && deleted.status !== 410) {
            const detail = deleted.data && deleted.data.error && deleted.data.error.message;
            throw new Error(detail || bt_("MAINT_STALE_REMOVE_FAILED"));
        }
        removed++;
    }

    const inserted = await googleCalendarInsertSeason_(operation.payload);
    if (!inserted || inserted.ok === false) {
        throw new Error(String(inserted && inserted.message || bt_("MAINT_GOOGLE_UPDATE_FAILED")));
    }
    return Object.assign({}, inserted, { removed:removed + Number(inserted.removed || 0) });
}

async function maintenanceApplyOperations_(operations) {
    const result = { changedFiles:new Set(), appliedKeys:new Set(), created:0, updated:0, removed:0, protected:0, skipped:0, errors:[] };
    for (const operation of Array.isArray(operations) ? operations : []) {
        const snapshot = maintenanceArchiveSnapshot_(operation);
        try {
            maintenanceWriteArchive_(operation);
            const calendar = await maintenanceSyncCalendar_(operation);
            if (calendar && calendar.protected) {
                maintenanceRestoreArchive_(snapshot);
                result.protected++;
                result.skipped++;
                logWrite_("INFO", "WARTUNG", bt_("MAINT_MANUAL_PROTECTED"), {
                    fileName:operation.fileName,
                    staffel:operation.payload.staffelNummer
                });
                continue;
            }
            result.changedFiles.add(operation.fileName);
            result.appliedKeys.add(operation.key);
            result.created += Number(calendar && calendar.created || 0);
            result.updated += Number(calendar && calendar.updated || 0);
            result.removed += Number(calendar && calendar.removed || 0);
            if (calendar && calendar.skipped) result.skipped++;
            logWrite_("INFO", "WARTUNG", bt_("MAINT_CHANGE_APPLIED"), {
                fileName:operation.fileName,
                staffel:operation.payload.staffelNummer,
                neu:operation.isNew,
                kalenderModus:String(readSettings_().calendar.mode || "none"),
                kalenderEntfernt:Number(calendar && calendar.removed || 0)
            });
        } catch (err) {
            maintenanceRestoreArchive_(snapshot);
            const error = {
                fileName:operation.fileName,
                seasonNumber:operation.payload.staffelNummer,
                message:String(err && err.message || err)
            };
            result.errors.push(error);
            logWrite_("ERROR", "WARTUNG", bt_("MAINT_CHANGE_ROLLED_BACK"), error);
        }
    }
    try {
        const cleanup = copyLocalMode_?{removed:0,protected:0}:await maintenanceCleanupCalendarDuplicates_();
        result.removed += Number(cleanup && cleanup.removed || 0);
        result.protected += Number(cleanup && cleanup.protected || 0);
    } catch (err) {
        result.errors.push({
            fileName:"",
            seasonNumber:0,
            message:bt_("MAINT_DUPLICATE_RESULT", { error:String(err && err.message || err) })
        });
    }
    result.changedFileCount = result.changedFiles.size;
    return result;
}

async function maintenanceFetchGroup_(group, cache, snapshot, counters) {
    const key = String(group.tmdbId);
    const cached = cache.series[key];

    if (maintenanceCacheIsFresh_(cached, group.entries) && cached.watchProviders && Date.now()-Date.parse(cached.watchProviders.checkedAt)<MAINTENANCE_DAY_MS && cached.watchProviders.country===readSettings_().watchCountry && cached.language===activeLanguage_) {
        snapshot.set(key, Object.assign({}, cached, { ok:true, source:"cache" }));
        counters.cacheHits++;
        return;
    }

    const tvResult = await tmdbTvDetails_(group.tmdbId, activeLanguage_);
    counters.requests++;
    if (!tvResult || tvResult.ok === false) {
        const error = {
            tmdbId:group.tmdbId,
            fileName:String(group.entries[0] && group.entries[0].fileName || ""),
            code:String(tvResult && tvResult.code || "TMDB"),
            status:Number(tvResult && tvResult.status || 0),
            message:String(tvResult && tvResult.message || bt_("TMDB_SERIES_LOAD_FAILED"))
        };
        snapshot.set(key, { ok:false, source:"network", error });
        counters.errors.push(error);
        return;
    }

    const tv = tvResult.data || {};
    const seasonNumbers = new Set(group.entries.map(maintenanceSeasonNumber_).filter(Boolean));
    const maxArchiveSeason = Math.max(0, ...Array.from(seasonNumbers));
    const maxTmdbSeason = Number(tv.number_of_seasons || 0) || 0;
    const firstArchiveSeason=Math.min(...Array.from(seasonNumbers).filter(n=>n>0));
    for(let number=firstArchiveSeason;number<=maxTmdbSeason;number++)seasonNumbers.add(number);

    const seasons = {};
    for (const seasonNumber of Array.from(seasonNumbers).sort((a, b) => a - b)) {
        maintenanceSetStatus_("tmdb",bt_("MAINT_CHECK_SEASON",{title:tv.name||group.entries[0]?.titel||"",season:seasonNumber,total:Math.max(maxTmdbSeason,...seasonNumbers)}),group.entries[0],0,0);
        const seasonResult = await tmdbSeasonDetails_(group.tmdbId, seasonNumber, activeLanguage_);
        counters.requests++;
        if (seasonResult && seasonResult.ok) {
            seasons[String(seasonNumber)] = { ok:true, data:seasonResult.data || {} };
        } else {
            const error = {
                tmdbId:group.tmdbId,
                seasonNumber,
                fileName:String(group.entries[0] && group.entries[0].fileName || ""),
                code:String(seasonResult && seasonResult.code || "TMDB"),
                status:Number(seasonResult && seasonResult.status || 0),
                message:String(seasonResult && seasonResult.message || bt_("TMDB_SEASON_LOAD_FAILED"))
            };
            const isAnnouncedWithoutDetails = Number(error.status || 0) === 404 &&
                seasonNumber > maxArchiveSeason;
            seasons[String(seasonNumber)] = {
                ok:false,
                pending:isAnnouncedWithoutDetails,
                error
            };
            if (isAnnouncedWithoutDetails) {
                counters.pendingSeasons++;
                logWrite_("INFO", "WARTUNG", bt_("MAINT_NEW_SEASON_PENDING"), {
                    tmdbId:group.tmdbId,
                    staffel:"S" + String(seasonNumber).padStart(2, "0"),
                    fileName:error.fileName
                });
            } else if (error.status === 404 && group.entries.some(entry => maintenanceSeasonNumber_(entry) === seasonNumber)) {
                logWrite_("INFO", "WARTUNG", bt_("MAINT_ARCHIVE_SEASON_UNAVAILABLE"), {
                    tmdbId:group.tmdbId, seasonNumber, fileName:error.fileName
                });
            } else {
                counters.errors.push(error);
            }
        }
    }

    const providers=await tmdbRequest_("/tv/"+group.tmdbId+"/watch/providers",{});counters.requests++;
    const watchProviders=providers.ok?require(path.join(__dirname,"../common/watch-providers")).normalize(providers.data,readSettings_().watchCountry):null;
    const record = {
        watchProviders, language:activeLanguage_,
        ok:true,
        source:"network",
        fetchedAt:new Date().toISOString(),
        tmdbId:group.tmdbId,
        tv,
        seasons
    };
    cache.series[key] = record;
    snapshot.set(key, record);
    counters.networkSeries++;
}

async function maintenanceFetchAll_(groups, cache, snapshot, counters) {
    let nextIndex = 0;

    async function worker_() {
        while (true) {
            const index = nextIndex++;
            if (index >= groups.length) return;
            const group = groups[index];
            maintenanceSetStatus_(
                "tmdb",
                bt_("MAINT_BUILDING"),
                group.entries[0] || null,
                index + 1,
                groups.length
            );
            await maintenanceFetchGroup_(group, cache, snapshot, counters);

            if (counters.errors.some(error => Number(error.status || 0) === 429)) {
                throw new Error(bt_("MAINT_RATE_LIMIT"));
            }
        }
    }

    const workerCount = Math.min(MAINTENANCE_MAX_PARALLEL, Math.max(1, groups.length));
    await Promise.all(Array.from({ length:workerCount }, () => worker_()));
}

function maintenanceWriteProviders_(groups,snapshot) {
    const writes=new Map();
    const corrections=[];
    for(const group of groups){
        const record=snapshot.get(String(group.tmdbId));if(!record || !record.ok)continue;
        const continuation = require(path.join(__dirname,"../common/maintenance-report")).outlook(group,record).status;
        const announcementUpdate=require(path.join(__dirname,"../common/season-announcements")).update(group,record,undefined,activeLanguage_);
        for(const [number,value] of Object.entries(record.seasons||{})){
            const n=Number(number);
            if(group.entries.some(e=>maintenanceSeasonNumber_(e)===n)||!require(path.join(__dirname,"../common/maintenance-follow")).eligible(group.entries,n))continue;
            if(!value.ok && !value.pending)continue;
            const plan=analyseSeason_(value.data||{},(record.tv.seasons||[]).find(s=>Number(s.season_number)===n)||{});
            if(plan.complete)continue;
            const base=group.entries[0];
            const inserted=archiveInsert_({titel:base.titel||base.title||record.tv.name,jahr:base.jahr||base.year,tmdbId:group.tmdbId,staffelNummer:n,episoden:plan.episodeCount,termindaten:[],announcementOnly:true,announcedStart:plan.announcedStart});
            if(!inserted.ok)throw new Error(inserted.message);
        }
        corrections.push(...announcementUpdate.changes);
        for(const entry of group.entries){
            const file=path.join(archiveFolderPath_(),entry.fileName);
            const text=writes.has(file)?writes.get(file):fs.readFileSync(file,"utf8");
            const lines=text.split(/\r?\n/).map(line=>{
                if(Number(archiveField_(line,"tmdb"))!==group.tmdbId)return line;
                line=archiveSetField_(line,"continuationStatus",continuation);
                line=archiveSetField_(line,"announcements",archiveEncode_(JSON.stringify(announcementUpdate.announcements)));
                if(archiveField_(line,"announcementOnly")==="1"){
                    const own=announcementUpdate.announcements.find(a=>Number(a.season)===Number((line.match(/^S(\d+)/i)||[])[1]||0) && a.date);
                    if(own && !(Number(archiveField_(line,"manualFlags")||0)&SERKAL_MANUAL_CALENDAR))line=archiveSetField_(line,"startOriginal",own.date);
                }
                line=archiveSetField_(line,"calendarLanguage",activeLanguage_);
                if(record.watchProviders)line=archiveSetField_(line,"watchProviders",archiveEncode_(JSON.stringify(record.watchProviders)));
                if(Number(archiveField_(line,"manualFlags")||0)&SERKAL_MANUAL_TITLE)return line;
                const names=require(path.join(__dirname,"../common/tmdb-title")).resolve(activeLanguage_==="de"?record.tv:null,activeLanguage_==="en"?record.tv:null,null,activeLanguage_);
                const field=activeLanguage_==="en"?"titleEN":"titleDE",next=activeLanguage_==="en"?names.en:names.de;
                const previous=archiveDecode_(archiveField_(line,field))||entry.title||entry.titel||"";
                if(next && next!=="—" && previous!==next)corrections.push({kind:"title-correction",fileName:entry.fileName,tmdbId:group.tmdbId,title:next,previousTitle:previous,season:Number((line.match(/^S(\d+)/i)||[])[1]||0),date:""});
                if(activeLanguage_==="de" && names.de)line=archiveSetField_(line,"titleDE",archiveEncode_(names.de));
                if(activeLanguage_==="en" && names.en)line=archiveSetField_(line,"titleEN",archiveEncode_(names.en));
                return line;
            });writes.set(file,lines.join("\n"));
        }
    }
    for(const [file,text] of writes){const temp=file+".maintenance-meta-tmp";fs.writeFileSync(temp,text,"utf8");fs.renameSync(temp,file);}
    return corrections;
}

function maintenanceLast_() {
    try {
        return JSON.parse(fs.readFileSync(path.join(app.getPath("userData"),"maintenance-last.json"),"utf8"));
    } catch (_) {
        return null;
    }
}

function maintenanceSaveReport_(result, previous) {
    const file = path.join(app.getPath("userData"),"maintenance-last.json");
    if (previous) {
        const { previous: older, ...last } = previous;
        result.previous = last;
    }
    fs.writeFileSync(file + ".tmp",JSON.stringify(result),"utf8");
    fs.renameSync(file + ".tmp",file);
}

async function maintenanceRun_(options={}) {
    const country=String(options.country||readSettings_().watchCountry||"DE").toUpperCase();
    if(!/^[A-Z]{2}$/.test(country))return {ok:false,message:bt_("PROVIDER_COUNTRY_INVALID")};
    const settings=readSettings_();settings.watchCountry=country;writeSettings_(settings);
    if (maintenanceRunning_) {
        return { ok:false, message:bt_("MAINT_ALREADY_RUNNING") };
    }

    maintenanceRunning_ = true;
    const previous = maintenanceLast_();
    const counters = {
        requests:0,
        cacheHits:0,
        networkSeries:0,
        pendingSeasons:0,
        errors:[]
    };

    try {
        const loaded = archiveLoad_();
        if (!loaded || loaded.ok === false) {
            throw new Error(String(loaded && loaded.message || bt_("MAINT_ARCHIVE_LOAD_FAILED")));
        }

        const entries = Array.isArray(loaded && loaded.daten && loaded.daten.entries)
            ? loaded.daten.entries : [];
        const grouped = maintenanceGroups_(entries);
        const groups = grouped.groups;
        const cache = maintenanceReadCache_();
        const snapshot = new Map();

        maintenanceSetStatus_("start", bt_("MAINT_READ_ARCHIVE"), null, 0, groups.length);
        logWrite_("INFO", "WARTUNG", bt_("MAINT_STARTED"), {
            archivEintraege:entries.length,
            eindeutigeTmdbSerien:groups.length,
            ohneTmdbId:grouped.withoutTmdbId.length,
            maxParallel:MAINTENANCE_MAX_PARALLEL
        });

        await maintenanceFetchAll_(groups, cache, snapshot, counters);
        maintenanceWriteCache_(cache);

        maintenanceSetStatus_("auswertung", bt_("MAINT_COMPARE"), null, groups.length, groups.length);
        const findings = maintenanceAnalyse_(groups, snapshot);
        const reportModel = require(path.join(__dirname,"../common/maintenance-report"));
        const candidates = reportModel.build(groups,snapshot);
        const report = [];
        const decisionCounts = findings.reduce((counts, finding) => {
            const action = String(finding && finding.action || "observe");
            if (action === "apply") counts.ready++;
            else if (action === "review") counts.review++;
            else if (action === "protected") counts.protected++;
            else counts.observe++;
            return counts;
        }, { ready:0, review:0, observe:0, protected:0 });

        for (const finding of findings) {
            logWrite_("INFO", "WARTUNG", bt_("MAINT_DIFFERENCE"), finding);
        }
        for (const entry of grouped.withoutTmdbId) {
            logWrite_("WARN", "WARTUNG", bt_("MAINT_NO_TMDB_ID"), {
                fileName:String(entry && entry.fileName || ""),
                staffel:String(entry && entry.staffelLabel || "")
            });
        }

        let applied = {
            changedFileCount:0,
            created:0,
            updated:0,
            removed:0,
            protected:0,
            skipped:0,
            errors:[]
        };
        if (counters.errors.length === 0) {
            const titleCorrections=maintenanceWriteProviders_(groups,snapshot);
            report.push(...titleCorrections);
            const operations = maintenanceBuildOperations_(groups, snapshot, findings);
            maintenanceSetStatus_("uebernahme", bt_("MAINT_APPLY"), null, 0, operations.length);
            applied = await maintenanceApplyOperations_(operations);
            report.push(...candidates.filter(item => item.kind !== "missing-season" &&
                applied.appliedKeys.has(maintenanceOperationKey_(item.tmdbId,item.season))));
            for (const op of operations) {
                if (!op.isNew || !applied.appliedKeys.has(op.key)) continue;
                report.push({kind:"added-season",tmdbId:op.payload.tmdbId,title:op.payload.titel,
                    season:op.payload.staffelNummer,date:op.payload.termindaten[0]});
            }
            applied.changedFileCount=new Set([...Array.from(applied.changedFiles||[]),...titleCorrections.map(item=>item.fileName).filter(Boolean)]).size;
        } else {
            logWrite_("WARN", "WARTUNG", bt_("MAINT_APPLY_SUSPENDED"), {
                fehler:counters.errors.length
            });
        }

        const allErrors = counters.errors.concat(applied.errors || []);
        const ok = allErrors.length === 0;
        const refreshed = archiveLoad_();
        const outlookGroups = refreshed.ok ? maintenanceGroups_(refreshed.daten.entries).groups : groups;
        const outlook = reportModel.markNew(outlookGroups.flatMap(group =>
            reportModel.outlook(group,snapshot.get(String(group.tmdbId))).rows),previous?.outlook);
        const result = {
            ok, finishedAt:new Date().toISOString(), outlook,
            readOnly:false,
            phase:"applied",
            message:ok ? bt_("MAINT_SUCCESS_SUMMARY", { count:Number(applied.changedFileCount || 0) }) :
                bt_("MAINT_ERROR_SUMMARY", { count:allErrors.length }),
            geprueftDateien:entries.length,
            geprueftStaffeln:entries.length,
            gepruefteSerien:groups.length,
            tmdbAnfragen:counters.requests,
            ausCache:counters.cacheHits,
            neuVonTmdb:counters.networkSeries,
            angekuendigtOhneDetails:counters.pendingSeasons,
            ohneTmdbId:grouped.withoutTmdbId.length,
            auffaellig:findings.length,
            uebernehmbar:decisionCounts.ready,
            rueckfragen:decisionCounts.review,
            beobachten:decisionCounts.observe,
            geschuetzt:decisionCounts.protected,
            geaendertDateien:Number(applied.changedFileCount || 0),
            created:Number(applied.created || 0),
            updated:Number(applied.updated || 0),
            removed:Number(applied.removed || 0),
            kalenderGeschuetzt:Number(applied.protected || 0),
            skipped:grouped.withoutTmdbId.length + Number(applied.skipped || 0),
            report, country,
            providers:groups.map(g=>({tmdbId:g.tmdbId,title:g.entries[0].title||g.entries[0].titel,info:snapshot.get(String(g.tmdbId))?.watchProviders||null})),
            findings,
            errors:allErrors
        };

        maintenanceSaveReport_(result,previous);
        maintenanceSetStatus_(ok ? "ende" : "fehler", result.message, null, groups.length, groups.length);
        logWrite_(ok ? "INFO" : "ERROR", "WARTUNG", bt_("MAINT_COMPLETED"), result);
        return result;
    } catch (err) {
        const message = bt_("MAINT_SAFE_STOP", { error:String(err && err.message || err) });
        maintenanceSetStatus_("fehler", message, null, 0, 0);
        logWrite_("ERROR", "WARTUNG", bt_("MAINT_SAFE_STOP_LOG"), {
            fehler:message,
            tmdbAnfragen:counters.requests,
            ausCache:counters.cacheHits
        });
        return {
            ok:false,
            readOnly:true,
            message,
            geprueftDateien:0,
            geprueftStaffeln:0,
            geaendertDateien:0,
            created:0,
            updated:0,
            skipped:0,
            tmdbAnfragen:counters.requests,
            ausCache:counters.cacheHits,
            errors:counters.errors
        };
    } finally {
        maintenanceRunning_ = false;
    }
}

function serkalLanguage_(lang) {
    return String(lang || "de").toLowerCase().startsWith("en") ? "en" : "de";
}

function googleCalendarUrl_(calendarId, lang, email="") {
    const url = new URL("https://calendar.google.com/calendar/u/0/r");
    // Google Calendar understands `hl`; keep the external page aligned with SerKal.
    url.searchParams.set("hl", serkalLanguage_(lang));
    if(calendarId)url.searchParams.set("cid",Buffer.from(calendarId,"utf8").toString("base64"));
    if(email)url.searchParams.set("authuser",email);
    return url.toString();
}

function tmdbCreateUrl_(lang) {
    const locale = serkalLanguage_(lang) === "en" ? "en-US" : "de-DE";
    return "https://www.themoviedb.org/settings/api?language=" + encodeURIComponent(locale);
}

function tmdbTestResult_(result, lang) {
    if (result && result.ok) return { ok:true, message:bt_("TMDB_CONNECTION_OK", null, lang) };
    const code = String(result && result.code || "TMDB_HTTP");
    const keys = { TMDB_KEY_MISSING:"TMDB_KEY_MISSING", TMDB_KEY_INVALID:"TMDB_KEY_INVALID", NETWORK:"NETWORK_TMDB", TMDB_HTTP:"TMDB_REQUEST_FAILED" };
    return Object.assign({}, result || {}, { ok:false, code, message:bt_(keys[code] || "TMDB_REQUEST_FAILED", null, lang) });
}

async function archiveWithWriteLock_(operation) {
    if(sessionMode_)return operation(); // Own profile + Electron single instance; no persistent lock from a crashed session.
    const folder = archiveFolderPath_();
    if (!folder || !fs.existsSync(folder)) return {ok:false, message:bt_("ARCHIVE_FOLDER_UNSET")};
    try { return await require("../common/archive-lock.js").withWriteLock(folder, operation); }
    catch (error) {
        const code = String(error.code || "");
        if (!code.startsWith("ARCHIVE_LOCK_")) throw error;
        return {ok:false, code, message:bt_(code)};
    }
}
function archiveWriteHandler_(channel, handler) {
    ipcMain.handle(channel, async (...args) => {
        if(copyLocalMode_) {
            try {
                const manager=copyManager_();manager.assertWrite();
                return await archiveWithWriteLock_(async()=>{try{return await handler(...args);}finally{manager.changed();}});
            }catch(error){const code=String(error.code||"COPY_FAILED");return {ok:false,code,message:bt_(code)};}
        }
        await sharedArchiveObserve_();
        if(!sharedArchiveIsSource_())return {ok:false,code:"ARCHIVE_SHARED_READER",message:bt_("ARCHIVE_SHARED_READER")};
        return archiveWithWriteLock_(() => handler(...args));
    });
}

function serienjunkiesUrl_(url) {
    return typeof url === "string" && /^https:\/\/www\.serienjunkies\.de\/(?:news\/[a-z\d/_%-]+\.html|serien\/(?:abgesetzt|verlaengert)\/\d{4}\.html)$/i.test(url);
}

async function intensiveAnalysis_(sender) {
    const loaded = archiveLoad_();
    if (!loaded.ok) return loaded;
    const provider = require(path.join(__dirname,"../common/serienjunkies-status"));
    const scanned = await provider.scan(async url => {
        const response = await fetch(url,{signal:AbortSignal.timeout(12000)});
        if (!response.ok) throw new Error(String(response.status));
        return response.text();
    },new Date().getFullYear(),(done,total) => {
        if (!sender.isDestroyed()) sender.send("serkal:maintenance:intensiveProgress",{done,total});
    });
    if (scanned.errors.length) return {ok:false,failed:scanned.errors.length,checked:scanned.checked};

    const entries = loaded.daten.entries.filter(entry => entry.mediaType !== "movie");
    const matches = provider.match(entries,scanned.records);
    const series = new Set();
    const patches = [];
    entries.forEach((entry,index) => {
        const hit = matches[index];
        if (!hit) return;
        series.add(entry.tmdbId ? "tmdb:" + entry.tmdbId : "file:" + entry.fileName);
        if (entry.pressStatus?.date > hit.date || JSON.stringify(entry.pressStatus) === JSON.stringify(hit)) return;
        patches.push({fileName:entry.fileName,staffelLabel:entry.staffelLabel,pressStatus:hit});
    });
    const saved = await archiveSaveChanges_(patches);
    if (saved.ok && saved.savedCount) scheduleSharedArchive_();
    return {ok:saved.ok,message:saved.message,checked:scanned.checked,
        matched:series.size,savedCount:saved.savedCount || 0};
}

function installIpc_() {
    ipcMain.handle("serkal:app:close", event => { const win=BrowserWindow.fromWebContents(event.sender); if(win && win===serkalMainWindow_)win.close(); });
    ipcMain.handle("serkal:settings:get", () => readSettings_());
    ipcMain.handle("serkal:settings:save", (_event, settings) => saveSettingsPatch_(settings));
    ipcMain.handle("serkal:language:set", (_event, language) => {
        const normalized = String(language || "de").toLowerCase().startsWith("en") ? "en" : "de";
        activeLanguage_ = normalized;
        saveSettingsPatch_({ language:normalized });
        return { ok:true, language:normalized };
    });
    ipcMain.handle("serkal:setup:checkCentral", async () => {
        const result = await tmdbRequest_("/configuration", {}, undefined, true);
        return { ok:result.ok, code:result.code };
    });
    ipcMain.handle("serkal:setup:commit", (_event, payload) => commitFirstSetup_(payload));
    ipcMain.handle("serkal:tmdb:sharedKey", (_event, interactive) => googleSharedKeySync_(interactive === true));
    ipcMain.handle("serkal:tmdb:status", () => {
        let googleKeyAvailable = false;
        if (!calendarLab_) {
            try {
                googleOauthClientConfig_();
                googleKeyAvailable = true;
            } catch {
                // Local test installations may have no Google OAuth configuration.
            }
        }
        return {
            configured: useLocalTmdbPilot || !!readTmdbKey_(),
            pilotAvailable: true,

            pilotActive: useLocalTmdbPilot,
            googleKeyAvailable,
            googleAccounts: desktopGoogleAccounts_(),
        };
    });
    ipcMain.handle("serkal:tmdb:usePilot", async () => {
        const result = await tmdbRequest_("/configuration", {}, undefined, true);
        if (!result.ok) return { ok:false, code:result.code };
        setPilotAccess_(true);
        return { ok:true };
    });
    ipcMain.handle("serkal:tmdb:usePersonalKey", () => {
        if (!readTmdbKey_()) return { ok:false };
        setPilotAccess_(false);
        return { ok:true };
    });
    ipcMain.handle("serkal:tmdb:testKey", async (_event, apiKey, lang) => {
        const key = String(apiKey || "").trim();
        if (!key) return tmdbTestResult_({ ok:false, code:"TMDB_KEY_MISSING" }, lang);
        const res = await tmdbRequest_("/configuration", {}, key);
        return tmdbTestResult_(res, lang);
    });
    ipcMain.handle("serkal:tmdb:saveKey", (_event, apiKey) => {
        const saved = writeTmdbKey_(apiKey);
        if (saved.ok) setPilotAccess_(false);
        return saved;
    });
    ipcMain.handle("serkal:tmdb:test", async () => {
        const res = await tmdbRequest_("/configuration", {});
        return res.ok ? { ok:true, message:bt_("TMDB_CONNECTION_OK") } : res;
    });
    ipcMain.handle("serkal:tmdb:searchTv", async (_event, query, lang, options) => searchDesktopTitles_(query, lang, options));
    ipcMain.handle("serkal:tmdb:suggestTv", async (_event, query, lang) => tmdbSuggestTv_(query, lang));
    ipcMain.handle("serkal:tmdb:suggestDesktop", async (_event, query, lang, mediaType) => tmdbSuggestDesktop_(query, lang, mediaType));
    ipcMain.handle("serkal:tmdb:movieDetails", async (_event, id, lang) => tmdbMovieDetails_(Number(id), lang));
    ipcMain.handle("serkal:tmdb:poster", async (_event, id, lang) => {
        const tmdbId = Number(id || 0);
        logWrite_("TRACE", "TMDB", bt_("POSTER_STARTED"), { tmdbId, lang:String(lang || "de") });
        try {
            const result = await tmdbPoster_(tmdbId, lang);
            logWrite_(result && result.ok ? "TRACE" : "ERROR", "TMDB", bt_("POSTER_FINISHED"), {
                tmdbId,
                ok:Boolean(result && result.ok),
                nopic:Boolean(result && result.nopic),
                code:String(result && result.code || ""),
                hasDataUrl:Boolean(result && result.dataUrl)
            });
            return result;
        } catch (err) {
            logWrite_("ERROR", "TMDB", bt_("POSTER_FAILED"), {
                tmdbId,
                fehler:String(err && err.message || err)
            });
            throw err;
        }
    });
    ipcMain.handle("serkal:archive:load", async () => {
        if(sessionMode_){const state=copyManager_().view();if(!state.writable)return {ok:true,daten:{entries:[]},count:0};}
        if(copyLocalMode_)return archiveLoad_();
        scheduleSharedArchive_(); await sharedArchiveObserve_(); return archiveUiView_();
    });
    ipcMain.handle("serkal:archive:sync", () => copyManager_().sync());
    ipcMain.handle("serkal:archive:adoptLocal", () => copyManager_().adoptLocal());
    ipcMain.handle("serkal:archive:syncStatus", () => {const view=copyManager_().view();return {...view,message:view.message||(view.code?bt_(view.code):"")};});
    ipcMain.handle("serkal:archive:revision", () => ({revision:sharedArchiveRevision_,shared:copyLocalMode_ || !!sharedArchiveView_}));
    archiveWriteHandler_("serkal:archive:insert", (_event, payload) => {
        logWrite_("TRACE", "PIPELINE", bt_("IPC_ARCHIVE_RECEIVED"), {
            titel:String(payload && (payload.titel || payload.title || payload.name) || ""),
            jahr:String(payload && (payload.jahr || payload.year) || ""),
            staffel:Number(payload && (payload.staffelNummer || payload.seasonNumber) || 0),
            termine:Array.isArray(payload && (payload.termindaten || payload.episodeDates)) ?
                (payload.termindaten || payload.episodeDates).length : 0
        });
        const result = archiveInsert_(payload);
        if(result && result.ok) scheduleSharedArchive_();
        logWrite_(result && result.ok ? "TRACE" : "ERROR", "PIPELINE", bt_("IPC_ARCHIVE_FINISHED"), {
            ok:Boolean(result && result.ok),
            fileName:String(result && result.fileName || ""),
            message:String(result && result.message || "")
        });
        return result;
    });
    archiveWriteHandler_("serkal:archive:saveChanges", async (_event, dirtyMap) => { const result=await archiveSaveChanges_(dirtyMap); if(result && result.ok) scheduleSharedArchive_(); return result; });
    archiveWriteHandler_("serkal:archive:deleteSeries", async (_event, payload) => { const result=await archiveDeleteSeries_(payload); if(result && result.ok) scheduleSharedArchive_(); return result; });
    ipcMain.handle("serkal:log:write", (_event, level, tag, text, object) => logWrite_(level, tag, text, object));
    ipcMain.handle("serkal:log:read", (_event, maxLines, day) => logRead_(maxLines, day));
    ipcMain.handle("serkal:log:saveText", (_event, day, text) => logSaveText_(day, text));
    ipcMain.handle("serkal:diagnose:prompt", () => {
        const show = diagnosticPrompt_;
        diagnosticPrompt_ = false;
        return show;
    });
    ipcMain.handle("serkal:diagnose:replyAddress", () => diagnosticReplyAddress_());
    ipcMain.handle("serkal:diagnose:preview", () => diagnosticPreview_());
    ipcMain.handle("serkal:diagnose:send", (_event, options) => sendDiagnosticReport_(options || {}));
    ipcMain.handle("serkal:log:clear", (_event, day) => logClear_(day));
    archiveWriteHandler_("serkal:calendar:insertSeason", async (_event, payload) => {
        logWrite_("TRACE", "PIPELINE", bt_("IPC_CALENDAR_RECEIVED"), {
            titel:String(payload && (payload.titel || payload.title || payload.name) || ""),
            tmdbId:Number(payload && (payload.tmdbId || payload.id) || 0) || null
        });
        const result = sessionTest_ ? {ok:true,mode:"none",queued:false,message:bt_('SESSION_LOCAL')} : copyLocalMode_ ? {ok:true,mode:"google",queued:true,message:bt_("COPY_PENDING")} : await googleCalendarInsertSeason_(payload);
        logWrite_(result && result.ok ? "TRACE" : "ERROR", "PIPELINE", bt_("IPC_CALENDAR_FINISHED"), {
            ok:Boolean(result && result.ok),
            skipped:Boolean(result && result.skipped),
            reason:String(result && result.reason || ""),
            created:Number(result && result.created || 0),
            updated:Number(result && result.updated || 0),
            message:String(result && result.message || "")
        });
        return result;
    });
    ipcMain.handle("serkal:maintenance:status", () => maintenanceGetStatus_());
    ipcMain.handle("serkal:maintenance:last", maintenanceLast_);
    archiveWriteHandler_("serkal:maintenance:intensive", event => intensiveAnalysis_(event.sender));
    ipcMain.handle("serkal:maintenance:pressSource", (_event,url) => {
        if (serienjunkiesUrl_(url)) return shell.openExternal(url);
    });
    archiveWriteHandler_("serkal:maintenance:run", async (_event,options) => { const result=await maintenanceRun_(options||{}); if(result && result.ok) scheduleSharedArchive_(); return result; });
    ipcMain.handle("serkal:calendar:createIcs", async (_event, payload) => {
        if(sessionTest_)return {ok:false,message:'Calendar export is disabled in the isolated archive test.'};
        const result = calendarCreateIcs_(payload);
        if (result.ok) {
            try { await shell.openExternal(result.importUrl); }
            catch (err) { result.openWarning = bt_("GOOGLE_OPEN_FAILED", { error:err.message }); }
        }
        return result;
    });
    ipcMain.handle("serkal:help:google", async (_event, lang) => {
        const url = googleHelpUrl_(lang);
        await shell.openExternal(url);
        return { ok:true, url };
    });
    ipcMain.handle("serkal:help:tmdb", async (_event, lang) => {
        const url = tmdbHelpUrl_(lang);
        await shell.openExternal(url);
        return { ok:true, url };
    });
    ipcMain.handle("serkal:help:tmdbCreate", async (_event, lang) => {
        const url = tmdbCreateUrl_(lang);
        await shell.openExternal(url);
        return { ok:true, url };
    });
    ipcMain.handle("serkal:calendar:open", async (_event, settingsFromUi, lang) => {
        const settings = (sessionMode_||sessionTest_) ? readSettings_() : settingsFromUi ? normalizeSettings_(settingsFromUi) : readSettings_();
        let mode = settings.calendar.mode;
        if (mode === "auto") mode = "ics";
        if (mode === "none") return { ok:false, action:"none", message:bt_("CALENDAR_DISABLED") };
        if (mode === "ics") return { ok:false, action:"ics", message:bt_("CALENDAR_ICS_SELECTED") };
        if (mode === "google") {
            let email="";
            // UI account hint only. Browser cookies and Chrome profiles remain browser-owned.
            for(const file of [googleOauthTokenPath_(),googleSharedKeyTokenFile_()])try{
                const token=JSON.parse(fs.readFileSync(file,"utf8"));
                const claims=JSON.parse(Buffer.from(String(token.id_token||"").split(".")[1]||"","base64url").toString("utf8"));
                if(claims.email_verified===true&&typeof claims.email==="string"){email=claims.email;break;}
            }catch(_){}
            const url = googleCalendarUrl_(settings.calendar.googleCalendarId, lang, email);
            const { openCalendarWindow } = require("../common/calendar-window.js");
            const { spawn } = require("node:child_process");
            const owner=BrowserWindow.fromWebContents(_event.sender);
            const workArea=screen.getDisplayMatching(owner ? owner.getBounds() : {x:0,y:0,width:1,height:1}).workArea;
            const opened=await openCalendarWindow(url, {
                exists:fs.existsSync, workArea,
                openExternal:(target)=>shell.openExternal(target),
                launch:(file,args)=>new Promise((resolve,reject)=>{
                    const child=spawn(file,args,{detached:true,stdio:"ignore",windowsHide:true});
                    child.once("error",reject);
                    child.once("spawn",()=>{child.unref();resolve();});
                })
            });
            return { ok:true, action:"google", url, ...opened };
        }
        return { ok:false, action:"setup", message:bt_("CALENDAR_NOT_CONFIGURED") };
    });
}

function installDesktopTmdbBridge_(hauptfenster) {
    const js = `
(() => {
  const BACKEND_TEXT = ${JSON.stringify(backendI18n.PAIRS)};
  function bridgeText_(key, values) {
    let lang='de'; try { lang=String(localStorage.getItem('serkal_lang')||'de').toLowerCase()==='en'?'en':'de'; } catch(_e) {}
    const pair=BACKEND_TEXT[key]||[key,key]; let value=String(pair[lang==='en'?1:0]||key);
    Object.entries(values||{}).forEach(([name,replacement])=>{value=value.replace(new RegExp('\\\\{'+name+'\\\\}','g'),String(replacement));});
    return value;
  }
  function askTmdbKey_() {
    return new Promise((resolve) => {
      const lang = (() => {
        try {
          const saved = String(localStorage.getItem('serkal_lang') || '').toLowerCase();
          if (saved === 'en') return 'en';
        } catch (_e) {}
        return 'de';
      })();
      const copy = { title:bridgeText_('TMDB_SETUP_TITLE'), text:bridgeText_('TMDB_SETUP_TEXT'), placeholder:bridgeText_('TMDB_PLACEHOLDER'), cancel:bridgeText_('CANCEL'), help:bridgeText_('OPEN_HELP'), save:bridgeText_('SAVE'), missing:bridgeText_('ENTER_TMDB_KEY'), network:bridgeText_('NETWORK_TMDB_PERSONAL'), invalid:bridgeText_('TMDB_KEY_INVALID'), failed:bridgeText_('TMDB_SETUP_FAILED') };
      const old = document.getElementById('skTmdbKeyOverlay');
      if (old) old.remove();
      const overlay = document.createElement('div');
      overlay.id = 'skTmdbKeyOverlay';
      overlay.className = 'skDialogOverlay sk-open';
      overlay.setAttribute('aria-hidden', 'false');
      overlay.innerHTML = '<section class="skDialogBox" role="dialog" aria-modal="true" data-kind="info">' +
        '<div class="skDialogHead"><div class="skDialogIcon">🔑</div><h2 class="skDialogTitle">' + copy.title + '</h2></div>' +
        '<div class="skDialogText">' + copy.text + '<br><br>' +
        '<input id="skTmdbKeyInput" type="text" autocomplete="off" spellcheck="false" placeholder="' + copy.placeholder + '" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #cbd5e1;font:inherit">' +
        '<div id="skTmdbKeyError" style="display:none;margin-top:10px;color:#b91c1c;font-weight:700"></div></div>' +
        '<div class="skDialogActions"><button id="skTmdbKeyCancel" type="button">' + copy.cancel + '</button><button id="skTmdbKeyHelp" type="button">' + copy.help + '</button><button id="skTmdbKeySave" class="skDialogPrimary" type="button">' + copy.save + '</button></div>' +
        '</section>';
      document.body.appendChild(overlay);
      const input = document.getElementById('skTmdbKeyInput');
      const error = document.getElementById('skTmdbKeyError');
      const finish = (value) => { overlay.remove(); resolve(value); };
      document.getElementById('skTmdbKeyCancel').onclick = () => finish('');
      document.getElementById('skTmdbKeyHelp').onclick = async () => {
        try { await window.serkal.help.tmdb(lang); }
        catch (_e) {
          error.textContent=copy.failed;
          error.style.display='block';
        }
      };
      document.getElementById('skTmdbKeySave').onclick = async () => {
        const key = String(input.value || '').trim();
        if (!key) { error.textContent=copy.missing; error.style.display='block'; input.focus(); return; }
        try {
          const test = await window.serkal.tmdb.testKey(key);
          if (!test.ok) {
            error.textContent = test.code === 'NETWORK' ? copy.network : copy.invalid;
            error.style.display='block'; input.focus(); input.select(); return;
          }
          await window.serkal.tmdb.saveKey(key);
          finish(key);
        } catch (_e) {
          error.textContent=copy.failed; error.style.display='block';
        }
      };
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') document.getElementById('skTmdbKeySave').click(); });
      setTimeout(() => input.focus(), 50);
    });
  }

  function runner_() {
    let success = function(){};
    let failure = function(){};
    const chain = {
      withSuccessHandler(fn) { success = typeof fn === 'function' ? fn : success; return chain; },
      withFailureHandler(fn) { failure = typeof fn === 'function' ? fn : failure; return chain; },
      async apiSucheSerieKomplett(query, lang, options) {
        try {
          let res = await window.serkal.tmdb.searchTv(query, lang, options || {});
          if (!res.ok && res.code === 'TMDB_KEY_MISSING') {
            const setupState = await window.serkal.settings.get();
            if (setupState && setupState.setupDone !== true && typeof window.serkalFirstSetupShow === 'function') {
              await window.serkalFirstSetupShow();
              failure({message:bridgeText_('SETUP_NOT_FINISHED')});
              return;
            }
            const key = await askTmdbKey_();
            if (!key) { failure({message:bridgeText_('TMDB_SETUP_CANCELLED')}); return; }
            res = await window.serkal.tmdb.searchTv(query, lang, options || {});
          }
          if (!res.ok) { failure({message:res.message || bridgeText_('TMDB_SEARCH_FAILED'), code:res.code}); return; }
          success(res);
        } catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async verarbeiteTmdbAuswahl(payload) {
        try {
          const archiveRes = await window.serkal.archive.insert(payload || {});
          if (!archiveRes || archiveRes.ok === false) {
            success(archiveRes || {ok:false,message:bridgeText_('ARCHIVE_NOT_SAVED')});
            return;
          }

          if (payload?.mediaType === 'movie') {
            success(Object.assign({}, archiveRes, {archiveSaved:true, calendarMode:'none'}));
            return;
          }

          const settings = await window.serkal.settings.get();
          const calendarMode = String(settings && settings.calendar && settings.calendar.mode || '');
          if (calendarMode === 'google') {
            const calendarRes = await window.serkal.calendar.insertSeason(payload || {});
            if (!calendarRes || calendarRes.ok === false) {
              success({
                ok:true,
                partial:true,
                archiveSaved:true,
                calendarMode:'google',
                calendar:calendarRes || {ok:false},
                code:String(calendarRes && calendarRes.code || 'GOOGLE_CALENDAR_UNAVAILABLE'),
                helpUrl:String(calendarRes && calendarRes.helpUrl || '')
              });
              return;
            }
            success(Object.assign({}, archiveRes, {
              calendarMode:'google',
              calendar:calendarRes,
              message:bridgeText_('ARCHIVE_CALENDAR_SAVED')
            }));
            return;
          }
          success(Object.assign({}, archiveRes, { calendarMode:calendarMode || 'none' }));
        } catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async apiWartungStatus() {
        try {
          if (!window.serkal || !window.serkal.maintenance) {
            success({ok:false, phase:'fehler', text:bridgeText_('MAINT_BRIDGE_MISSING')});
            return;
          }
          success(await window.serkal.maintenance.status());
        } catch (e) {
          failure({message:(e && e.message) ? e.message : String(e)});
        }
      },
      async apiStarteZukunftspruefung(options) {
        try {
          if (!window.serkal || !window.serkal.maintenance) {
            success({ok:false, message:bridgeText_('MAINT_BRIDGE_MISSING')});
            return;
          }
          success(await window.serkal.maintenance.run(options||{}));
        } catch (e) {
          failure({message:(e && e.message) ? e.message : String(e)});
        }
      },
      async apiErzeugeIcsFuerAuswahl(payload) {
        try {
          const res = await window.serkal.calendar.createIcs(payload || {});
          success(res);
        } catch (e) {
          failure({message:(e && e.message) ? e.message : String(e)});
        }
      },
      async apiLadeArchivDaten() {
        try {
          const res = await window.serkal.archive.load();
          success(res);
        } catch (e) {
          const detail = (e && e.message) ? e.message : String(e);
          console.error('SERKAL Archiv laden:', e);
          success({ok:false, message:bridgeText_('ARCHIVE_LOAD_DETAIL',{error:detail}), daten:{entries:[]}, count:0});
        }
      },
      async apiSpeichereArchivAenderungen(dirtyMap) {
        try {
          const res = await window.serkal.archive.saveChanges(dirtyMap || {});
          success(res);
        } catch (e) {
          failure({message:(e && e.message) ? e.message : String(e)});
        }
      },
      async apiLoescheArchivEintrag(payload) {
        try {
          if (!window.serkal || !window.serkal.archive || typeof window.serkal.archive.deleteSeries !== 'function') {
            success({ok:false, message:bridgeText_('DELETE_BRIDGE_MISSING')});
            return;
          }
          const res = await window.serkal.archive.deleteSeries(payload || {});
          try {
            const logSummary = {
              ok:!!(res && res.ok),
              message:String(res && res.message || ''),
              fileName:String(res && res.fileName || payload && payload.fileName || ''),
              calendarMode:String(res && res.calendarMode || ''),
              calendarDeleted:Number(res && res.calendarDeleted || 0),
              archiveCount:Number(res && res.count || 0)
            };
            await window.serkal.log.write(logSummary.ok ? 'ACTION' : 'ERROR', 'DELETE',
              logSummary.ok ? bridgeText_('DELETE_COMPLETED') : bridgeText_('DELETE_FAILED_SHORT'), logSummary);
          } catch (_logErr) {}
          success(res);
        } catch (e) {
          success({ok:false, message:(e && e.message) ? e.message : String(e)});
        }
      },
      async LOG_INFO(tag, text, object) {
        try { success(await window.serkal.log.write('INFO', tag || 'UI', text || '', object)); }
        catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async apiLogUserAction(action, object) {
        try { success(await window.serkal.log.write('ACTION', 'UI', action || 'Aktion', object)); }
        catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async apiLogViewportInfo(info) {
        try { success(await window.serkal.log.write('INFO', 'VIEWPORT', bridgeText_('VIEWPORT_DETECTED'), info)); }
        catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async apiHoleLogZeilen(maxLines, day) {
        try { success(await window.serkal.log.read(maxLines || 500, day || 'today')); }
        catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async apiSpeichereLogText(day, text) {
        try { success(await window.serkal.log.saveText(day || 'today', text || '')); }
        catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async apiLoescheLog(day) {
        try { success(await window.serkal.log.clear(day || 'today')); }
        catch (e) { failure({message:(e && e.message) ? e.message : String(e)}); }
      },
      async apiHoleArchivPoster(tmdbId, lang) {
        try {
          let res = await window.serkal.tmdb.poster(tmdbId, lang || 'de');
          if (!res.ok && res.code === 'TMDB_KEY_MISSING') {
            const key = await askTmdbKey_();
            if (!key) {
              failure({message:bridgeText_('TMDB_NOT_CONFIGURED_SHORT')});
              return;
            }
            res = await window.serkal.tmdb.poster(tmdbId, lang || 'de');
          }
          if (!res.ok) {
            failure({message:res.message || bridgeText_('TMDB_POSTER_FAILED'), code:res.code});
            return;
          }
          success(res);
        } catch (e) {
          failure({message:(e && e.message) ? e.message : String(e)});
        }
      }
    };
    return chain;
  }

  const oldGoogle = window.google || {};
  const oldScript = oldGoogle.script || {};
  const desktopRun = new Proxy({}, { get(_target, prop) {
    const chain = runner_();
    if (prop in chain) return chain[prop].bind(chain);
    const oldRun = oldScript.run;
    if (oldRun && oldRun[prop]) return oldRun[prop];
    return undefined;
  }});
  window.google = Object.assign({}, oldGoogle, { script:Object.assign({}, oldScript, { run:desktopRun }) });
  setTimeout(() => {
    if (typeof window.loadArchiv === "function") window.loadArchiv();
  }, 0);
})();`;
    return hauptfenster.webContents.executeJavaScript(js);
}

let serkalMainWindow_ = null;

function bringSerkalToFront_() {
    const win = serkalMainWindow_;
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    return true;
}

function erstelleHauptfenster() {
    const hauptfenster = new BrowserWindow({
        width:1280, height:820, minWidth:900, minHeight:600, show:false,
        title:serkalWindowTitle_(), backgroundColor:"#f6f3ff",
        webPreferences:{
            preload:path.join(__dirname,"..","common","preload.js"),
            contextIsolation:true,
            nodeIntegration:false,
            additionalArguments:[
                app.isPackaged ? "--serkal-installed" : "--serkal-development",
                "--serkal-version=" + app.getVersion()
            ]
        }
    });
    serkalMainWindow_ = hauptfenster;
    let closeApproved=false, closeChecking=false;
    hauptfenster.on("close", event => {
        if(closeApproved)return;
        event.preventDefault();
        if(closeChecking)return;
        closeChecking=true;
        const en=()=>activeLanguage_==="en";
        const message=k=>bt_(({dirty:'EXIT_DIRTY',sync:'EXIT_SYNC',busy:'EXIT_BUSY',saveFailed:'EXIT_SAVE_FAILED',syncFailed:'EXIT_SYNC_FAILED'})[k]);
        const read=async()=>{
            const ui=await hauptfenster.webContents.executeJavaScript("window.serkalCloseState ? window.serkalCloseState() : ({busy:true})");
            if(ui.lang)activeLanguage_=ui.lang==="en"?"en":"de";
            if(sessionMode_&&!ui.busy&&!maintenanceRunning_)await hauptfenster.webContents.executeJavaScript("document.body.inert = true");
            return {...ui,busy:ui.busy || maintenanceRunning_};
        };
        if(sessionMode_){
            require('../common/session-close').prepareSessionClose({read,
                save:()=>hauptfenster.webContents.executeJavaScript('window.serkalSaveBeforeClose()'),
                finish:()=>copyManager_().finish(),
                notify:()=>dialog.showMessageBox(hauptfenster,{type:'info',message:bt_('EXIT_BUSY'),buttons:['OK']}),
                choose:async(kind,result)=>{
                    const detail=result?.message||'';
                    const calendarOnly=kind==='calendarFailed';
                    const answer=await dialog.showMessageBox(hauptfenster,{type:'warning',
                        message:bt_(calendarOnly?'SESSION_CALENDAR_SAVED':'SESSION_CLOSE_FAILED'),
                        detail,buttons:[bt_(calendarOnly?'SESSION_CLOSE_SAVED':'EXIT_DISCARD'),bt_('SESSION_KEEP_OPEN')],defaultId:1,cancelId:1});
                    return answer.response===0?(calendarOnly?'close':'discard'):'cancel';
                }
            }).then(ok=>{if(ok&&!hauptfenster.isDestroyed()){closeApproved=true;hauptfenster.close();}})
              .catch(error=>{logWrite_('ERROR','EXIT','Session close failed',{message:String(error.message||error),google:error.google||null});})
              .finally(()=>{closeChecking=false;if(!hauptfenster.isDestroyed())hauptfenster.webContents.executeJavaScript("document.body.inert = false").catch(()=>{});});
            return;
        }
        require("../common/close-guard").prepareClose({read,
            save:()=>hauptfenster.webContents.executeJavaScript("window.serkalSaveBeforeClose()"),
            status:async()=>copyLocalMode_?copyManager_().view():{dirty:false,busy:false},
            sync:async()=>{
                const manager=copyManager_();
                const until=Date.now()+60000;
                while(manager.busy && Date.now()<until)await new Promise(resolve=>setTimeout(resolve,200));
                if(manager.busy)return manager.view();
                return manager.sync();
            },
            choose:async kind=>{
                const options=(kind==="dirty" ? ['EXIT_SAVE','EXIT_DISCARD','EXIT_CANCEL'] : ['EXIT_UPLOAD','EXIT_LOCAL','EXIT_CANCEL']).map(key=>bt_(key));
                const result=await dialog.showMessageBox(hauptfenster,{type:"question",title:bt_('EXIT_TITLE'),message:message(kind),buttons:options,defaultId:0,cancelId:2,noLink:true});
                return (kind==="dirty"?["save","discard","cancel"]:["sync","local","cancel"])[result.response];
            },
            notify:kind=>dialog.showMessageBox(hauptfenster,{type:"warning",title:bt_("EXIT_TITLE"),message:message(kind),buttons:["OK"]})
        }).then(ok=>{if(ok && !hauptfenster.isDestroyed()){closeApproved=true;hauptfenster.close();}})
          .catch(error=>{logWrite_("ERROR","EXIT","Close check failed",{message:String(error.message||error)});})
          .finally(()=>{closeChecking=false;});
    });

    hauptfenster.webContents.on("render-process-gone", (_event, details) => {
        if (details.reason === "clean-exit") return;
        rendererInterrupted_ = true;
        sessionDiagnostics_?.record("RENDER_PROCESS_GONE", "ERROR");
    });
    hauptfenster.on("closed", () => {
        if (serkalMainWindow_ === hauptfenster) serkalMainWindow_ = null;
    });
    hauptfenster.loadFile(path.join(__dirname,"..","frontend","index.html"));
    hauptfenster.once("ready-to-show", async ()=>{
        try { await installDesktopTmdbBridge_(hauptfenster); }
        catch (err) { console.error("SERKAL Desktop TMDB-Bridge:", err); }
        hauptfenster.maximize();
        hauptfenster.show();
        if (String(process.env.SERKAL_DEBUG || "") === "1") {
            logWrite_("INFO", "DEBUG", bt_("DEBUG_TOOLS_OPENED"), {});
            hauptfenster.webContents.openDevTools({ mode:"detach" });
        }
    });
    hauptfenster.setMenuBarVisibility(false);
}

const serkalHasSingleInstanceLock_ = app.requestSingleInstanceLock();

if (!serkalHasSingleInstanceLock_) {
    app.whenReady().then(async () => {
        readSettings_();
        try {
            await dialog.showMessageBox({type:"warning", title:bt_("START_ALREADY_RUNNING_TITLE"),
                message:bt_("START_ALREADY_RUNNING", {version:app.getVersion()}),
                buttons:[bt_("START_UNDERSTOOD")], defaultId:0, cancelId:0});
        } finally { app.quit(); }
    });
} else {
    app.on("second-instance", () => {
        bringSerkalToFront_();
    });

    app.whenReady().then(async ()=>{
        if (String(process.env.SERKAL_CALENDAR_REBUILD || "") === "1") {
            try { const result=await archiveWithWriteLock_(calendarRebuildRun_); if(result && result.ok===false) throw new Error(result.message); } catch (error) {
                const message = String(error.message || error);
                await dialog.showMessageBox({type:"error", title:bt_("CALENDAR_REBUILD_TITLE"),
                    message:bt_("CALENDAR_REBUILD_FAILED", {error:message.startsWith("CALENDAR_REBUILD_") ? bt_(message) : message})});
            }
            app.quit();
            return;
        }
        sessionDiagnostics_ = require("../common/session-diagnostics")
            .createSessionDiagnostics(app.getPath("userData"), app.getVersion());
        diagnosticPrompt_ = sessionDiagnostics_.start();
        restorePilotAccess_();
        maintainSerkalProtocol_();
        installIpc_();
        erstelleHauptfenster();
        if(copyLocalMode_)setTimeout(()=>copyManager_().sync(),100);
        else {
            setTimeout(archiveRequestsPoll_,5000);
            const observerTimer=setInterval(sharedArchiveObserve_,10000);observerTimer.unref();
            setTimeout(sharedArchiveObserve_,2500);
            const requestsTimer=setInterval(archiveRequestsPoll_,30000);requestsTimer.unref();
        }
        app.on("activate",()=>{
            if (!bringSerkalToFront_() && BrowserWindow.getAllWindows().length===0) erstelleHauptfenster();
        });
    });

    app.on("will-quit", () => {
        if (!rendererInterrupted_) sessionDiagnostics_?.end();
    });
    app.on("window-all-closed",()=>{ if (process.platform!=="darwin") app.quit(); });
}



