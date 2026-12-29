package de.serkal.android.preview;
import java.util.Calendar;
import java.util.GregorianCalendar;

/** Date rules match Desktop's start-motifs.js. No network or archive access. */
final class StartMotif {
    static String resolve(String preference, Calendar today) {
        if(!"auto".equals(preference)) {
            switch(preference){case "christmas":case "new-year":case "easter":case "holiday":return preference;default:return "off";}
        }
        int month=today.get(Calendar.MONTH)+1,day=today.get(Calendar.DAY_OF_MONTH);
        if(month==12&&day<=30)return "christmas";
        if((month==12&&day==31)||(month==1&&day<=6))return "new-year";
        if(month==7||month==8)return "holiday";
        int y=today.get(Calendar.YEAR),a=y%19,b=y/100,c=y%100,d=b/4,e=b%4,f=(b+8)/25,g=(b-f+1)/3;
        int h=(19*a+b-d-g+15)%30,i=c/4,k=c%4,l=(32+2*e+2*i-h-k)%7,m=(a+11*h+22*l)/451;
        int date=h+l-7*m+114;
        Calendar start=new GregorianCalendar(y,date/31-1,date%31+1);
        Calendar end=(Calendar)start.clone();
        start.add(Calendar.DAY_OF_MONTH,-7);end.add(Calendar.DAY_OF_MONTH,2);
        Calendar local=new GregorianCalendar(y,month-1,day);
        return !local.before(start)&&local.before(end)?"easter":"off";
    }
}
