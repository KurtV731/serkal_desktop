package de.serkal.android.preview;
import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;
public class MovieArchiveTest {
 @Test public void desktopFormatRoundTripAndSameIdSeriesUnaffected()throws Exception{
  JSONObject original=new ArchiveCopyTest().record();
  String bytes=original.getJSONArray("files").getJSONObject(0).toString();
  JSONObject p=new JSONObject().put("mediaType","movie").put("tmdbId",42).put("titel","Todesmelodie").put("year","1971").put("start","1971-10-29").put("descDE","Ein Film").put("seasonLabel","");
  JSONObject r=ArchiveCodec.edit(original,"insert",p);
  ArchiveCodec.validate(r,"123");
  assertEquals(bytes,r.getJSONArray("files").getJSONObject(0).toString());
  JSONObject movie=ArchiveCodec.entries(r).getJSONObject(1);
  assertEquals("Film - 42.txt",movie.getString("fileName"));assertEquals("F Todesmelodie (1971)",ArchiveOrder.label(movie,false));
  assertEquals(3,ArchiveOrder.status(movie,"2026-12-29"));
  assertEquals(1,ArchiveOrder.status(movie,"1970-01-01"));
  assertEquals(CalendarCopy.desired(original).toString(),CalendarCopy.desired(r).toString());
  assertTrue(CalendarScope.changes(new CalendarScope.Projection(original),new CalendarScope.Projection(r)).isEmpty());
  r=ArchiveCodec.edit(r,"seen",p.put("seen",true));r=ArchiveCodec.edit(r,"notes",p.put("note","Gesehen; sehr gut"));
  movie=ArchiveCodec.entries(new JSONObject(r.toString())).getJSONObject(1);
  assertEquals(4,ArchiveOrder.status(movie,"2026-12-29"));assertEquals("Gesehen; sehr gut",movie.getString("note"));
  assertEquals(r.toString(),ArchiveCodec.edit(r,"insert",p).toString());
  r=ArchiveCodec.edit(r,"delete",p);assertEquals(original.getJSONArray("files").toString(),r.getJSONArray("files").toString());
 }
 @Test public void readsDesktopMovieAndMaintainsSeparateIds()throws Exception{
   JSONObject r=new ArchiveCopyTest().record();String content="F; movieId=42; title=Film%20Test; year=2027; startOriginal=2027-01-01; seen=0\n";
   r.getJSONArray("files").put(new JSONObject().put("name","Film - 42.txt").put("content",content).put("sha256",ArchiveCodec.hash(content)));
   JSONObject changed=ArchiveCodec.edit(r,"seen",new JSONObject().put("tmdbId",42).put("seasonLabel","S01").put("seen",true));
   assertEquals(content,changed.getJSONArray("files").getJSONObject(1).getString("content"));
   JSONArray onlyMovie=new JSONArray().put(ArchiveCodec.entries(changed).getJSONObject(1));
   JSONObject result=Maintenance.run(onlyMovie,(path,params)->{throw new AssertionError("Film must not trigger series calls");},"DE",false,"2026-12-29T12:00:00");
   assertEquals(0,result.getJSONArray("patches").length());
 }
 @Test public void filmSearchKeepsFilmIdentity()throws Exception{
   TmdbClient c=new TmdbClient("test"){@Override JSONObject get(String path,String params)throws Exception{
    assertEquals("search/movie",path);return new JSONObject().put("results",new JSONArray().put(new JSONObject().put("title","Todesmelodie").put("id",42).put("release_date","1971-10-29")));
   }};
   JSONObject movie=c.searchMovies("Todesmel",false,"").get(0);
   assertTrue(MovieArchive.isMovie(movie));assertEquals("Todesmelodie",movie.getString("name"));
 }
}
