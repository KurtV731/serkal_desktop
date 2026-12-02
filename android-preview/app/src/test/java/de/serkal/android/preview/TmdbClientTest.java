package de.serkal.android.preview;
import org.junit.Test;
import org.json.JSONObject;
import java.util.List;
import java.util.ArrayList;
import static org.junit.Assert.*;

public class TmdbClientTest {
    static class FakeClient extends TmdbClient {
        final List<String> requests = new ArrayList<>();
        final String response;
        FakeClient(String response) { super("unused"); this.response = response; }
        @Override JSONObject get(String path, String parameters) throws Exception {
            requests.add(parameters);
            return new JSONObject(response);
        }
    }
    @Test public void numericQueryUsesExistingSeriesDetailsRoute() throws Exception {
        TmdbClient client = new TmdbClient("unused") {
            @Override JSONObject get(String path, String parameters) throws Exception {
                assertEquals("tv/79744", path);
                assertTrue(parameters.contains("language=de-DE"));
                return new JSONObject().put("id", 79744).put("name", "Example");
            }
        };
        List<JSONObject> results = client.search(" 79744 ", false);
        assertEquals(1, results.size());
        assertEquals(79744, results.get(0).getInt("id"));
    }
    @Test public void unknownNumericIdFallsBackToTitleSearch() throws Exception {
        TmdbClient client = new TmdbClient("unused") {
            @Override JSONObject get(String path, String parameters) throws Exception {
                if (path.equals("tv/24")) throw new Exception("HTTP 404");
                assertEquals("search/tv", path);
                assertTrue(parameters.contains("query=24"));
                return new JSONObject().put("results", new org.json.JSONArray()
                    .put(new JSONObject().put("id", 1973).put("name", "24")));
            }
        };
        assertEquals(1973, client.search("24", false).get(0).getInt("id"));
    }
    @Test public void exactTitlePrecedesNewerUnrelatedTitleAndDuplicatesCollapse() throws Exception {
        FakeClient client = new FakeClient("{\"total_pages\":1,\"results\":["
            + "{\"id\":1,\"name\":\"Yellowstone\",\"first_air_date\":\"2018-01-01\"},"
            + "{\"id\":2,\"name\":\"Yellow Submarine\",\"first_air_date\":\"2025-01-01\"},"
            + "{\"id\":1,\"name\":\"Yellowstone\",\"first_air_date\":\"2018-01-01\"}]}");
        List<JSONObject> result = client.search("Yellowstone", false);
        assertEquals(2, result.size()); assertEquals(1, result.get(0).getInt("id"));
        assertTrue(client.requests.get(0).contains("language=de-DE"));
    }
    @Test public void prefixMatchesOrderedByDateAndEnglishRequested() throws Exception {
        FakeClient client = new FakeClient("{\"total_pages\":1,\"results\":["
            + "{\"id\":1,\"name\":\"Star Trek old\",\"first_air_date\":\"1966-01-01\"},"
            + "{\"id\":2,\"name\":\"Star Trek new\",\"first_air_date\":\"2025-01-01\"}]}");
        assertEquals(2, client.search("Star Trek", true).get(0).getInt("id"));
        assertTrue(client.requests.get(0).contains("language=en-US"));
    }
    @Test public void optionalYearIsSentAsFirstAirDateFilter() throws Exception {
        FakeClient client = new FakeClient("{\"total_pages\":1,\"results\":[]}");
        client.search("The Testaments", false, "2026");
        assertTrue(client.requests.get(0).contains("first_air_date_year=2026"));
    }
    @Test public void scarceMultiwordResultsTriggerCompactedQuery() throws Exception {
        FakeClient client = new FakeClient("{\"total_pages\":1,\"results\":[]}");
        client.search("Star Wars", false);
        assertEquals(2, client.requests.size());
        assertTrue(client.requests.get(1).contains("query=StarWars"));
    }
    @Test public void fetchesAtMostThreePagesAndSixSuggestions() throws Exception {
        FakeClient client = new FakeClient("{\"total_pages\":99,\"results\":["
            + "{\"id\":1},{\"id\":2},{\"id\":3},{\"id\":4},{\"id\":5},{\"id\":6},{\"id\":7}]}");
        assertEquals(6, client.search("abc", false).size());
        assertEquals(3, client.requests.size());
    }
    @Test public void whitespaceAndCompatibilityNormalization() {
        assertEquals("starwars", TmdbClient.normalize(" ＳＴＡＲ  WARS "));
    }
}

