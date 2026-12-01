"use strict";

const { firstAutomaticSeason } = require("./maintenance-rules/season-policy");

function eligible(entries, next) {
    const first = firstAutomaticSeason(entries);
    return first >= 0 && Number(next) > first - 1;
}

module.exports = { eligible };
