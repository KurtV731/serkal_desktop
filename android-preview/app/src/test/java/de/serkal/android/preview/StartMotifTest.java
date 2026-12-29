package de.serkal.android.preview;
import java.util.GregorianCalendar;
import org.junit.Test;
import static org.junit.Assert.*;
public class StartMotifTest {
 private String auto(int y,int m,int d){return StartMotif.resolve("auto",new GregorianCalendar(y,m-1,d));}
 @Test public void desktopCalendarBoundaries(){
  assertEquals("christmas",auto(2026,12,30));assertEquals("new-year",auto(2026,12,31));
  assertEquals("new-year",auto(2027,1,6));assertEquals("off",auto(2027,1,7));
  assertEquals("holiday",auto(2027,7,1));assertEquals("holiday",auto(2027,8,31));assertEquals("off",auto(2027,9,1));
  assertEquals("easter",auto(2027,3,21));assertEquals("easter",auto(2027,3,29));assertEquals("off",auto(2027,3,30));assertEquals("off",auto(2027,3,20));
 }
 @Test public void explicitChoiceOverridesDate(){
  GregorianCalendar date=new GregorianCalendar(2026,11,29);
  assertEquals("off",StartMotif.resolve("off",date));assertEquals("holiday",StartMotif.resolve("holiday",date));
  assertEquals("new-year",StartMotif.resolve("new-year",date));
 }
}
