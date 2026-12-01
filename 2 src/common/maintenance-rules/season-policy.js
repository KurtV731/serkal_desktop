"use strict";

// Shared by the Desktop and Android maintenance clients.
var RULES = "season-plan-1";
function validDate(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    var timestamp = Date.parse(value + "T00:00:00Z");
    return isFinite(timestamp) && new Date(timestamp).toISOString().slice(0,10) === value;
}
function evaluate(season, metadata) {
    season = season || {};
    metadata = metadata || {};
    var episodes = Array.isArray(season.episodes) ? season.episodes : [];
    var expected = Number(metadata.episode_count) || 0;
    var episodeCount = Math.max(episodes.length, expected);
    var ordered = episodes.slice().sort(function(a,b) { return Number(a && a.episode_number) - Number(b && b.episode_number); });
    var first = ordered.filter(function(episode) { return Number(episode && episode.episode_number) === 1; })[0];
    var announcedStart = [season.air_date, metadata.air_date, first && first.air_date].filter(validDate)[0] || "";
    // A single TMDB placeholder never proves a one-episode season.
    var complete = episodeCount > 1 && ordered.length === episodeCount &&
        ordered.every(function(episode,index) { return Number(episode && episode.episode_number) === index + 1 && validDate(episode && episode.air_date); });
    var episodeDates = complete ? ordered.map(function(episode) { return episode.air_date; }) : [];
    return {
        rules:RULES, episodeCount:episodeCount, complete:complete, episodeDates:episodeDates,
        seasonStart:complete ? episodeDates[0] : announcedStart,
        announcementOnly:!complete, announcedStart:announcedStart,
        dateFlag:complete ? "" : "ANNOUNCED", placeholderStart:""
    };
}
function protectsDates(flags) { return Boolean(Number(flags) & 24); }
function protectsEpisodeCount(flags) { return Boolean(Number(flags) & 32); }
function canUpdateExisting(plan, archiveCount, flags) {
    return plan.complete === true && plan.episodeCount >= Number(archiveCount || 0) &&
        !protectsDates(flags) && !protectsEpisodeCount(flags);
}

function archivedSeasonNumber(entry) {
    return Number(String(entry.seasonLabel || entry.staffelLabel || "").replace(/\D/g, ""));
}
function firstAutomaticSeason(entries) {
    var last = Math.max.apply(null, entries.map(archivedSeasonNumber));
    var watched = entries.some(function(entry) {
        return archivedSeasonNumber(entry) === last &&
            Number(entry.seen == null ? entry.buttonPressed : entry.seen) === 1;
    });
    return watched ? last + 1 : -1;
}
function serkalFirstAutomaticSeasonForAndroid(entriesJson) {
    return firstAutomaticSeason(JSON.parse(entriesJson));
}

function isUpcomingPremiere(episode, date, today, announced) {
    if (Number(episode) !== 1) return false;
    return validDate(date) ? date >= today : announced === true && date === "";
}

var serkalSeasonPolicy = { RULES: RULES, validDate: validDate, evaluate: evaluate,
    protectsDates: protectsDates, protectsEpisodeCount: protectsEpisodeCount, canUpdateExisting: canUpdateExisting,
    firstAutomaticSeason: firstAutomaticSeason,
    isUpcomingPremiere: isUpcomingPremiere };
if (typeof module !== "undefined" && module.exports) module.exports = serkalSeasonPolicy;

function serkalSeasonForAndroid(seasonJson, metadataJson, archiveCount, flags) {
    var plan = evaluate(JSON.parse(seasonJson), JSON.parse(metadataJson));
    plan.canUpdateExisting = canUpdateExisting(plan, archiveCount, flags);
    return JSON.stringify(plan);
}
