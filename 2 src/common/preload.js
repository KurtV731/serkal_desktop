/* SERKAL Desktop – sichere Renderer-Bruecke
   Versionsquelle: package.json (keine manuell gepflegte sichtbare Versionsnummer) */
const { contextBridge, ipcRenderer } = require("electron");

/* Die Hauptanwendung uebergibt ihre package.json-Version als Startargument.
   Fuer den sichtbaren Titel wird die technische SemVer nach Kurts RC-Schema aufbereitet. */
const SERKAL_VERSION_ARG = process.argv.find(value => value.startsWith("--serkal-version="));
const SERKAL_VERSION_RAW = SERKAL_VERSION_ARG ? SERKAL_VERSION_ARG.slice("--serkal-version=".length) : "1.0.2";
const SERKAL_RC_VERSION = /^(\d+)\.0\.(\d+)(?:-f(\d+))?$/.exec(SERKAL_VERSION_RAW);
const SERKAL_ALPHA_VERSION = /^(\d+)\.(\d+)\.0-alpha\.(\d+)$/.exec(SERKAL_VERSION_RAW);
const SERKAL_VERSION = SERKAL_ALPHA_VERSION ? SERKAL_ALPHA_VERSION[1] + "." + SERKAL_ALPHA_VERSION[2] + " Alpha " + SERKAL_ALPHA_VERSION[3].padStart(2,"0") : SERKAL_RC_VERSION && Number(SERKAL_RC_VERSION[2]) > 0
    ? SERKAL_RC_VERSION[1] + "." + SERKAL_RC_VERSION[2].padStart(4, "0") +
        (SERKAL_RC_VERSION[3] ? ("f" + SERKAL_RC_VERSION[3]) : "")
    : SERKAL_VERSION_RAW.replace(/\.0$/, "");
const SERKAL_CHANNEL = process.argv.includes("--serkal-installed") ? "" : "ENTWICKLUNG";
const SERKAL_WINDOW_TITLE = "SERKAL Desktop " + SERKAL_VERSION + (SERKAL_CHANNEL ? " – " + SERKAL_CHANNEL : "");

function applyDesktopIdentity_() {
    try {
        document.title = SERKAL_WINDOW_TITLE;

        /* Die alte Apps-Script-UI hatte eine eigene Build-Zeile.
           Im Desktop ist sie doppelt, weil Electron bereits die Titelleiste hat.
           Deshalb nicht nur verstecken, sondern aus dem DOM entfernen. */
        const topBuildBar = document.querySelector(".topBuildBar");
        if (topBuildBar) topBuildBar.remove();
    } catch (_e) {}
}

window.addEventListener("DOMContentLoaded", applyDesktopIdentity_);
window.addEventListener("load", applyDesktopIdentity_);

contextBridge.exposeInMainWorld("serkal", {
    name:"SERKAL Desktop",
    version:SERKAL_VERSION,
    build:SERKAL_VERSION,
    channel:SERKAL_CHANNEL,
    lifecycle:{close:()=>ipcRenderer.invoke("serkal:app:close")},
    settings:{
        get:()=>ipcRenderer.invoke("serkal:settings:get"),
        save:(settings)=>ipcRenderer.invoke("serkal:settings:save",settings),
        setLanguage:(language)=>ipcRenderer.invoke("serkal:language:set",language)
    },
    setup:{
        checkCentral:()=>ipcRenderer.invoke("serkal:setup:checkCentral"),
        commit:(payload)=>ipcRenderer.invoke("serkal:setup:commit",payload)
    },
    tmdb:{
        sharedKey:(interactive)=>ipcRenderer.invoke("serkal:tmdb:sharedKey",interactive===true),
        status:()=>ipcRenderer.invoke("serkal:tmdb:status"),
        onAccessChanged:(notify)=>ipcRenderer.on("serkal:tmdb:accessChanged",()=>notify()),
        usePilot:(key)=>ipcRenderer.invoke("serkal:tmdb:usePilot",key),
        usePersonalKey:()=>ipcRenderer.invoke("serkal:tmdb:usePersonalKey"),
        testKey:(apiKey,lang)=>ipcRenderer.invoke("serkal:tmdb:testKey",apiKey,lang||"de"),
        saveKey:(apiKey)=>ipcRenderer.invoke("serkal:tmdb:saveKey",apiKey),
        test:()=>ipcRenderer.invoke("serkal:tmdb:test"),
        suggestTv:(query,lang)=>ipcRenderer.invoke("serkal:tmdb:suggestTv",query,lang||"de"),
        suggestDesktop:(query,lang,mediaType)=>ipcRenderer.invoke("serkal:tmdb:suggestDesktop",query,lang||"de",mediaType),
        movieDetails:(id,lang)=>ipcRenderer.invoke("serkal:tmdb:movieDetails",id,lang||"de"),
        searchTv:(query,lang,options)=>ipcRenderer.invoke("serkal:tmdb:searchTv",query,lang,options||{}),
        poster:(id,lang)=>ipcRenderer.invoke("serkal:tmdb:poster",id,lang||"de")
    },
    archive:{
        sync:()=>ipcRenderer.invoke("serkal:archive:sync"),adoptLocal:()=>ipcRenderer.invoke("serkal:archive:adoptLocal"),
        syncStatus:()=>ipcRenderer.invoke("serkal:archive:syncStatus"),
        revision:()=>ipcRenderer.invoke("serkal:archive:revision"),
        load:()=>ipcRenderer.invoke("serkal:archive:load"),
        insert:(payload)=>ipcRenderer.invoke("serkal:archive:insert",payload||{}),
        saveChanges:(dirtyMap)=>ipcRenderer.invoke("serkal:archive:saveChanges",dirtyMap||{}),
        deleteSeries:(payload)=>ipcRenderer.invoke("serkal:archive:deleteSeries",payload||{})
    },
    diagnostics:{
        replyAddress:()=>ipcRenderer.invoke("serkal:diagnose:replyAddress"),
        prompt:()=>ipcRenderer.invoke("serkal:diagnose:prompt"),
        preview:()=>ipcRenderer.invoke("serkal:diagnose:preview"),
        send:options=>ipcRenderer.invoke("serkal:diagnose:send",options)
    },
    log:{
        write:(level,tag,text,object)=>ipcRenderer.invoke("serkal:log:write",level,tag,text,object),
        read:(maxLines,day)=>ipcRenderer.invoke("serkal:log:read",maxLines,day),
        saveText:(day,text)=>ipcRenderer.invoke("serkal:log:saveText",day,text),
        clear:(day)=>ipcRenderer.invoke("serkal:log:clear",day)
    },
    help:{
        google:(lang)=>ipcRenderer.invoke("serkal:help:google",lang||"de"),
        tmdb:(lang)=>ipcRenderer.invoke("serkal:help:tmdb",lang||"de"),
        tmdbCreate:(lang)=>ipcRenderer.invoke("serkal:help:tmdbCreate",lang||"de")
    },
    calendar:{
        open:(settings,lang)=>ipcRenderer.invoke("serkal:calendar:open",settings,lang||"de"),
        insertSeason:(payload)=>ipcRenderer.invoke("serkal:calendar:insertSeason",payload||{}),
        createIcs:(payload)=>ipcRenderer.invoke("serkal:calendar:createIcs",payload||{})
    },
    maintenance:{
        last:()=>ipcRenderer.invoke("serkal:maintenance:last"),
        intensive:()=>ipcRenderer.invoke("serkal:maintenance:intensive"),
        pressSource:url=>ipcRenderer.invoke("serkal:maintenance:pressSource",url),
        onIntensiveProgress:callback=>{
            const listener = (_event,progress)=>callback(progress);
            ipcRenderer.on("serkal:maintenance:intensiveProgress",listener);
            return ()=>ipcRenderer.removeListener("serkal:maintenance:intensiveProgress",listener);
        },
        status:()=>ipcRenderer.invoke("serkal:maintenance:status"),
        run:options=>ipcRenderer.invoke("serkal:maintenance:run",options||{})
    }
});


