package de.serkal.android.preview;

import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import androidx.core.content.FileProvider;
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
        boolean interrupted = current.isFile();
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

    static synchronized void compose(Activity activity, boolean interrupted) throws IOException {
        File directory = new File(activity.getCacheDir(), "diagnostics");
        if (!directory.exists() && !directory.mkdirs()) throw new IOException("diagnostics");
        File report = File.createTempFile("SerKal-Diagnose-", ".txt", directory);
        copy(interrupted ? previous(activity) : current(activity), report);
        Uri uri = FileProvider.getUriForFile(activity, BuildConfig.APPLICATION_ID + ".diagnostics", report);
        Intent mail = new Intent(Intent.ACTION_SEND).setType("text/plain")
            .putExtra(Intent.EXTRA_EMAIL, new String[]{"kp.vogelsaenger@gmail.com"})
            .putExtra(Intent.EXTRA_SUBJECT, "SerKal Android – Diagnosebericht")
            .putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        mail.setClipData(ClipData.newRawUri("SerKal-Diagnose", uri));
        activity.startActivity(Intent.createChooser(mail, "SerKal"));
    }

    private static void copy(File source, File destination) throws IOException {
        try (FileInputStream input = new FileInputStream(source);
             FileOutputStream output = new FileOutputStream(destination)) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
        }
    }
}
