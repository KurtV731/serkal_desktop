package de.serkal.android.preview;
import org.json.*;
import java.util.*;

final class MovieArchive {
 static boolean isMovie(JSONObject e){return e!=null && "movie".equals(e.optString("mediaType"));}
 static String fileName(int id){return "Film - "+id+".txt";}
 static String validDate(String date){try{return date.matches("\\d{4}-\\d{2}-\\d{2}") && ArchiveCodec.dateShift(date,0).equals(date)?date:"";}catch(Exception e){return "";}}
 static JSONObject read(String file,String raw)throws Exception{
  Map<String,String> f=ArchiveCodec.fields(raw);int id=ArchiveCodec.number(f.getOrDefault("movieId","0"));
  String title=ArchiveCodec.decode(f.getOrDefault("title",""));
  if(id<=0||title.isEmpty()||!fileName(id).equals(file))return null;
  String start=validDate(f.getOrDefault("startOriginal",""));
  JSONArray dates=new JSONArray();if(!start.isEmpty())dates.put(start);
  JSONObject out=new JSONObject().put("mediaType","movie").put("tmdbId",id).put("fileName",file).put("title",title)
   .put("year",f.getOrDefault("year","")).put("seasonLabel","").put("eps",0).put("startOriginal",start).put("dates",dates)
   .put("seen",ArchiveCodec.number(f.getOrDefault("seen","0")));
  for(String k:new String[]{"titleDE","titleEN","descDE","descEN","posterPath","note"})out.put(k,ArchiveCodec.decode(f.getOrDefault(k,"")));
  return out;
 }
 static JSONObject edit(JSONObject original,String action,JSONObject payload)throws Exception{
  int id=payload.getInt("tmdbId");if(id<=0||!Arrays.asList("insert","seen","notes","delete").contains(action))throw new Exception("COPY_INVALID");
  JSONObject result=new JSONObject(original.toString());JSONArray files=result.getJSONArray("files"),next=new JSONArray();
  boolean found=false;String target=fileName(id);
  for(int i=0;i<files.length();i++){
   JSONObject file=files.getJSONObject(i);
   if(!target.equalsIgnoreCase(file.getString("name"))){next.put(file);continue;}
   String raw=file.getString("content").trim();
   if(found||!raw.startsWith("F;")||raw.contains("\n")||read(file.getString("name"),raw)==null)throw new Exception("COPY_INVALID");
   found=true;if(action.equals("delete"))continue;
   if(action.equals("insert")){next.put(file);continue;}
   LinkedHashMap<String,String> f=ArchiveCodec.fields(raw);
   if(action.equals("seen"))f.put("seen",payload.optBoolean("seen")?"1":"0");
   if(action.equals("notes"))f.put("note",ArchiveCodec.encode(payload.getString("note")));
   String content=ArchiveCodec.line(f)+"\n";file.put("content",content).put("sha256",ArchiveCodec.hash(content));next.put(file);
  }
  if(!found){
   if(!action.equals("insert"))throw new Exception("COPY_ENTRY_MISSING");
   String title=payload.getString("titel").trim();if(title.isEmpty())throw new Exception("COPY_INVALID");
   LinkedHashMap<String,String> f=new LinkedHashMap<>();f.put("season","F");f.put("movieId",String.valueOf(id));f.put("title",ArchiveCodec.encode(title));
   String year=payload.optString("year");f.put("year",year.matches("\\d{4}")?year:"");f.put("startOriginal",validDate(payload.optString("start")));
   for(String k:new String[]{"titleDE","titleEN","descDE","descEN","posterPath"})f.put(k,ArchiveCodec.encode(payload.optString(k)));
   f.put("seen","0");String content=ArchiveCodec.line(f)+"\n";next.put(new JSONObject().put("name",target).put("content",content).put("sha256",ArchiveCodec.hash(content)));
  }
  return result.put("files",next);
 }
}
