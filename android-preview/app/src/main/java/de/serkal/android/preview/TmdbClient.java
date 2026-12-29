package de.serkal.android.preview;

import org.json.JSONArray;
import org.json.JSONObject;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Collections;
import java.text.Normalizer;
import java.util.Locale;

/** Network calls must run off the UI thread. Credentials are never logged. */
class TmdbClient {
    private final String credential;
    private final boolean central;

    TmdbClient(String credential) { this(credential, false); }

    private TmdbClient(String credential, boolean central) {
        this.credential = credential.trim();
        this.central = central;
    }

    static TmdbClient central() { return new TmdbClient("", true); }

    private URL centralUrl(String path, String parameters) throws Exception {
        String route;
        if (path.equals("search/tv")) {
            route = "search";
        } else if (path.equals("search/movie")) {
            route="search_movie";
        } else if (path.matches("movie/[0-9]+")) {
            route="movie&id="+path.substring(6);
        } else if (path.matches("tv/[0-9]+(?:/season/[0-9]+|/watch/providers)?")) {
            String[] parts = path.split("/");
            if (parts.length == 2) route = "series";
            else if (parts[2].equals("watch")) route = "providers";
            else route = "season&season=" + parts[3];
            route += "&id=" + parts[1];
        } else {
            throw new Exception("Unsupported SerKal TMDB route");
        }
        return new URL("https://serkal.de/serkal-tmdb.php?route=" + route + "&" + parameters);
    }

    JSONObject get(String path, String parameters) throws Exception {
        String auth = credential.matches("[a-fA-F0-9]{32}")
            ? "&api_key=" + URLEncoder.encode(credential, "UTF-8") : "";
        URL url = central ? centralUrl(path, parameters)
            : new URL("https://api.themoviedb.org/3/" + path + "?" + parameters + auth);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(10000);
        connection.setReadTimeout(15000);
        if (!central && auth.isEmpty()) connection.setRequestProperty("Authorization", "Bearer " + credential);
        try {
            int status = connection.getResponseCode();
            if (status == 401 || status == 403) throw new Exception("KEY");
            if (status == 429) throw new Exception("RATE");
            if (status != 200) throw new Exception("HTTP " + status);
            try (InputStream in = connection.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192]; int count;
                while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
                return new JSONObject(out.toString("UTF-8"));
            }
        } finally { connection.disconnect(); }
    }

    void validate() throws Exception {
        if (!central) {
            get("configuration", "");
        } else if (get("search/tv", "query=The+White+Lotus").optJSONArray("results") == null) {
            throw new Exception("Invalid SerKal TMDB response");
        }
    }
    JSONObject details(int id, boolean english) throws Exception {
        JSONObject detail=get("tv/" + id, "language=" + (english ? "en-US" : "de-DE") + "&append_to_response=translations,alternative_titles");
        detail.put("name",TmdbTitle.resolve(detail,english));
        return detail;
    }

    List<JSONObject> search(String query, boolean english) throws Exception {
        return search(query,english,"");
    }

    List<JSONObject> search(String query, boolean english, String firstAirDateYear) throws Exception {
        String input = query.trim();
        if (input.matches("[0-9]+")) {
            int id;
            try {
                id = Integer.parseInt(input);
            } catch (NumberFormatException ignored) {
                id = 0;
            }
            if (id > 0) {
                try {
                    return Collections.singletonList(details(id, english));
                } catch (Exception error) {
                    if (!"HTTP 404".equals(error.getMessage())) throw error;
                    // A numeric title can still match the normal title search.
                }
            }
        }
        LinkedHashMap<Integer, JSONObject> unique = new LinkedHashMap<>();
        collect(query, english, firstAirDateYear, unique);
        if (unique.size() <= 1 && query.trim().matches(".*\\s+.*"))
            collect(query.replaceAll("\\s+", ""), english, firstAirDateYear, unique);
        List<JSONObject> results = new ArrayList<>(unique.values());
        final String normalized = normalize(query);
        Collections.sort(results, (a, b) -> {
            int relevance = Integer.compare(rank(a, normalized), rank(b, normalized));
            if (relevance != 0) return relevance;
            int date = b.optString("first_air_date").compareTo(a.optString("first_air_date"));
            return date != 0 ? date : Double.compare(b.optDouble("popularity"), a.optDouble("popularity"));
        });
        return new ArrayList<>(results.subList(0, Math.min(6, results.size())));
    }

    private void collect(String query, boolean english, String firstAirDateYear, LinkedHashMap<Integer, JSONObject> unique) throws Exception {
        for (int page = 1; page <= 3; page++) {
            JSONObject response = get("search/tv", "language=" + (english ? "en-US" : "de-DE")
                + "&include_adult=false&query=" + URLEncoder.encode(query, "UTF-8")
                + (firstAirDateYear==null || firstAirDateYear.trim().isEmpty()?"":"&first_air_date_year="+URLEncoder.encode(firstAirDateYear.trim(),"UTF-8"))
                + "&page=" + page);
            JSONArray results = response.optJSONArray("results");
            if (results != null) for (int i = 0; i < results.length(); i++) {
                JSONObject entry = results.getJSONObject(i);
                int id = entry.optInt("id");
                if (id > 0) unique.put(id, entry);
            }
            if (page >= response.optInt("total_pages", 1)) break;
        }
    }

    JSONObject movieDetails(int id,boolean english)throws Exception{
        JSONObject d=get("movie/"+id,"language="+(english?"en-US":"de-DE"));
        return movie(d);
    }
    private JSONObject movie(JSONObject d)throws Exception{
        return d.put("mediaType","movie").put("name",d.optString("title",d.optString("original_title")))
            .put("first_air_date",d.optString("release_date"));
    }
    List<JSONObject> searchMovies(String query,boolean english,String year)throws Exception{
        String input=query.trim();
        if(input.matches("[0-9]{1,9}"))try{return Collections.singletonList(movieDetails(Integer.parseInt(input),english));}catch(Exception e){if(!"HTTP 404".equals(e.getMessage()))throw e;}
        JSONObject response=get("search/movie","language="+(english?"en-US":"de-DE")+"&include_adult=false&query="+URLEncoder.encode(input,"UTF-8")+(year.isEmpty()?"":"&year="+URLEncoder.encode(year,"UTF-8"))+"&page=1");
        LinkedHashMap<Integer,JSONObject> unique=new LinkedHashMap<>();
        JSONArray entries=response.optJSONArray("results");
        if(entries!=null)for(int i=0;i<entries.length();i++){JSONObject e=entries.getJSONObject(i);if(e.optInt("id")>0)unique.put(e.optInt("id"),movie(e));}
        List<JSONObject> result=new ArrayList<>(unique.values());String normalized=normalize(query);
        result.sort((a,b)->Integer.compare(rank(a,normalized),rank(b,normalized)));
        return new ArrayList<>(result.subList(0,Math.min(6,result.size())));
    }
    static String normalize(String value) {
        return Normalizer.normalize(value, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT).replaceAll("\\s+", "");
    }
    private static int rank(JSONObject entry, String query) {
        String name = normalize(entry.optString("name"));
        String original = normalize(entry.optString("original_name"));
        if (name.equals(query) || original.equals(query)) return 0;
        return name.startsWith(query) || original.startsWith(query) ? 1 : 2;
    }
}


