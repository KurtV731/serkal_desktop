package de.serkal.android.preview;

import org.json.JSONArray;
import org.json.JSONObject;
import org.mozilla.javascript.Context;
import org.mozilla.javascript.Function;
import org.mozilla.javascript.Scriptable;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

/** Adapter for the same season policy used by Desktop. */
final class SeasonInput {
    static final String RULES = "season-plan-1";

    static JSONObject schedule(JSONObject tv, JSONObject season, int number) throws Exception {
        return schedule(tv, season, number, 0, 0);
    }

    static JSONObject schedule(JSONObject tv, JSONObject season, int number, int archiveCount, int flags) throws Exception {
        JSONObject metadata = new JSONObject();
        JSONArray seasons = tv.optJSONArray("seasons");
        if (seasons != null) {
            for (int i = 0; i < seasons.length(); i++) {
                JSONObject row = seasons.optJSONObject(i);
                if (row != null && row.optInt("season_number") == number) {
                    metadata = row;
                    break;
                }
            }
        }

        Context context = Context.enter();
        try (InputStream source = SeasonInput.class.getResourceAsStream("/season-policy.js")) {
            if (source == null) throw new IllegalStateException("Shared season policy missing");
            context.setOptimizationLevel(-1);
            Scriptable scope = context.initSafeStandardObjects();
            context.evaluateReader(scope, new InputStreamReader(source, StandardCharsets.UTF_8), "season-policy.js", 1, null);
            Function evaluate = (Function) scope.get("serkalSeasonForAndroid", scope);
            Object result = evaluate.call(context, scope, scope,
                new Object[] {season.toString(), metadata.toString(), archiveCount, flags});
            JSONObject policy = new JSONObject(Context.toString(result));
            JSONObject plan = new JSONObject().put("rules", policy.getString("rules"))
                .put("episoden", policy.getInt("episodeCount"))
                .put("termindaten", policy.getJSONArray("episodeDates"))
                .put("announcementOnly", policy.getBoolean("announcementOnly"))
                .put("canUpdateExisting", policy.getBoolean("canUpdateExisting"));
            if (policy.getBoolean("announcementOnly")) plan.put("announcedStart", policy.getString("announcedStart"));
            return plan;
        } finally {
            Context.exit();
        }
    }
}
