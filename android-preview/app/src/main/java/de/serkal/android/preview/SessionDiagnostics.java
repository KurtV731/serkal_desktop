package de.serkal.android.preview;

import android.content.Context;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

final class SessionDiagnostics {
    private static boolean active;
    private static File current(Context context) {
        return new File(context.getFilesDir(), "diagnostics-current.txt");
    }
    private static File previous(Context context) {
        return new File(context.getFilesDir(), "diagnostics-previous.txt");
    }

    static synchronized boolean begin(Context context) {
        if (active) return false;
        File current = current(context);
        boolean interrupted = current.isFile() && !previous(context).isFile();
        try {
            if (interrupted) copy(current, previous(context));
            try (FileOutputStream stream = new FileOutputStream(current)) {
                String header = "SerKal Android " + BuildConfig.VERSION_NAME + " (" + BuildConfig.VERSION_CODE
                    + ") · API " + android.os.Build.VERSION.SDK_INT + " · "
                    + android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL + "\n";
                stream.write(header.getBytes(StandardCharsets.UTF_8));
            }
            active = true;
            event(context, "APP_START");
        } catch (IOException ignored) {}
        return interrupted && previous(context).isFile();
    }

    static synchronized void event(Context context, String event) {
        if (!active || !event.matches("[A-Z0-9_]{1,60}")) return;
        File file = current(context);
        if (file.length() >= 262144) return;
        try (FileOutputStream stream = new FileOutputStream(file, true)) {
            stream.write((AndroidArchiveSession.now() + " " + event + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {}
    }

    static synchronized void end(Context context) {
        if (active && current(context).delete()) active = false;
    }

    static synchronized String report(Context context) throws IOException {
        File pending = previous(context);
        if (!pending.isFile()) copy(current(context), pending);
        try (FileInputStream input = new FileInputStream(pending);
             java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            return output.toString("UTF-8");
        }
    }

    static boolean attachByDefault(String report) {
        return report.trim().split("\n", -1).length > 150
            || report.getBytes(StandardCharsets.UTF_8).length > 12000;
    }

    static boolean send(Context context, String report, String comment, String reply, boolean attachment) throws Exception {
        byte[] body = new org.json.JSONObject().put("platform", "Android").put("report", report)
            .put("comment", comment).put("reply", reply).put("format", attachment ? "attachment" : "auto")
            .toString().getBytes(StandardCharsets.UTF_8);
        java.net.HttpURLConnection connection = (java.net.HttpURLConnection)
            new java.net.URL("https://serkal.de/serkal-diagnose.php").openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(10000);
        connection.setReadTimeout(15000);
        connection.setRequestMethod("POST");
        connection.setRequestProperty("Content-Type", "application/json");
        connection.setDoOutput(true);
        connection.setFixedLengthStreamingMode(body.length);
        try {
            try (java.io.OutputStream output = connection.getOutputStream()) { output.write(body); }
            if (connection.getResponseCode() != 202) return false;
            synchronized (SessionDiagnostics.class) {
                try { if (report.equals(report(context))) previous(context).delete(); }
                catch (IOException ignored) {}
            }
            return true;
        } finally {
            connection.disconnect();
        }
    }

    private static void copy(File source, File destination) throws IOException {
        android.util.AtomicFile file = new android.util.AtomicFile(destination);
        try (FileInputStream input = new FileInputStream(source)) {
            FileOutputStream output = file.startWrite();
            try {
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
                file.finishWrite(output);
            } catch (IOException error) {
                file.failWrite(output);
                throw error;
            }
        }
    }
}
