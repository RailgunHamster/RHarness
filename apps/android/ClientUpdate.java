package app.cordis.shell;

import android.app.Activity;
import android.content.*;
import android.content.pm.*;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.widget.Toast;
import org.json.JSONObject;
import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/** A node can advertise an update, but only the installed app's signer can authorize one. */
public final class ClientUpdate {
    private static final int MAX_BYTES = 16 * 1024 * 1024;
    private static final String MIME = "application/vnd.android.package-archive";
    private final Activity activity;
    private final String product;
    private final Runnable ready;
    private String origin, verified;
    private boolean checking, permissionPending;
    private long checkedAt;

    ClientUpdate(Activity activity, String product, Runnable ready) {
        this.activity = activity;
        this.product = product;
        this.ready = ready;
    }

    private void message(String text) {
        Toast.makeText(activity, text, Toast.LENGTH_SHORT).show();
    }

    void select(String node) {
        if (!node.equals(origin)) {
            origin = node;
            checkedAt = 0;
            permissionPending = false;
            verified = null;
        }
    }

    void check(boolean manual) {
        final String node = origin;
        if (node == null) return;
        if (checking) {
            if (manual) message("正在检查更新");
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (!manual && checkedAt != 0 && now - checkedAt < 15 * 60000L) return;
        checking = true;
        checkedAt = now;
        String base = node + "/client-updates/" + product;
        String cookie = CookieManager.getInstance().getCookie(base + ".json");
        if (manual) message("正在检查更新");
        new Thread(() -> {
            String digest = null;
            String status = "客户端已是最新版";
            try {
                digest = download(base, cookie);
            } catch (SecurityException e) {
                status = "升级包校验失败，已保留当前版本";
            } catch (Exception e) {
                status = "节点未提供更新或暂时无法连接";
            }
            final String result = digest, notice = status;
            activity.runOnUiThread(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                checking = false;
                if (!node.equals(origin)) { check(false); return; }
                if (result != null) {
                    verified = result;
                    ready.run();
                    if (manual && activity.hasWindowFocus()) new android.app.AlertDialog.Builder(activity)
                        .setTitle("发现新版 " + product).setMessage("升级包已校验。安装时应用将重新启动。")
                        .setPositiveButton("安装", (dialog, which) -> install())
                        .setNegativeButton("稍后", null).show();
                } else if (manual) message(notice);
            });
        }, "client-update").start();
    }

    private static byte[] read(String url, String cookie, int limit) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(6000);
        conn.setReadTimeout(15000);
        conn.setUseCaches(false);
        if (cookie != null) conn.setRequestProperty("Cookie", cookie);
        try {
            if (conn.getResponseCode() != 200 || conn.getContentLengthLong() > limit) throw new IOException();
            try (InputStream in = conn.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int count;
                while ((count = in.read(buf)) != -1) {
                    if (count > limit - out.size()) throw new IOException();
                    out.write(buf, 0, count);
                }
                return out.toByteArray();
            }
        } finally { conn.disconnect(); }
    }

    private static String digest(byte[] bytes) throws Exception {
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder hex = new StringBuilder();
        for (byte b : hash) hex.append(Integer.toHexString((b & 255) + 256).substring(1));
        return hex.toString();
    }

    private static long version(PackageInfo app) {
        return Build.VERSION.SDK_INT >= 28 ? app.getLongVersionCode() : app.versionCode;
    }
    private static Signature signer(PackageInfo app) {
        Signature[] certs = Build.VERSION.SDK_INT >= 28 ? app.signingInfo == null ? null :
            app.signingInfo.getApkContentsSigners() : app.signatures;
        if (certs == null || certs.length != 1) throw new SecurityException();
        return certs[0];
    }

    private String download(String base, String cookie) throws Exception {
        String id = activity.getPackageName();
        PackageManager pm = activity.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo local = pm.getPackageInfo(id, flags);
        JSONObject info = new JSONObject(new String(read(base + ".json", cookie, 4096), "UTF-8"));
        long next = info.getLong("versionCode");
        if (!id.equals(info.getString("packageName"))) throw new SecurityException();
        if (next <= version(local)) return null;
        long size = info.getLong("size");
        String hash = info.getString("sha256");
        if (size < 1 || size > MAX_BYTES || !hash.matches("[0-9a-f]{64}")) throw new SecurityException();
        byte[] bytes = read(base + ".apk", cookie, (int)size);
        if (bytes.length != size || !digest(bytes).equals(hash)) throw new SecurityException();
        File temp = File.createTempFile("package-", ".apk", activity.getCacheDir());
        try {
            try (FileOutputStream out = new FileOutputStream(temp)) { out.write(bytes); }
            PackageInfo candidate = pm.getPackageArchiveInfo(temp.getPath(), flags);
            if (candidate == null || !id.equals(candidate.packageName) || version(candidate) != next ||
                !signer(local).equals(signer(candidate))) throw new SecurityException();
            if (!temp.renameTo(new File(activity.getCacheDir(), hash + ".apk"))) throw new IOException();
            return hash;
        } finally { temp.delete(); }
    }

    void resume() {
        if (!permissionPending) return;
        permissionPending = false;
        if (activity.getPackageManager().canRequestPackageInstalls()) install();
        else message("未允许安装，稍后可在节点设置中重试");
    }

    void install() {
        if (verified == null || !new File(activity.getCacheDir(), verified + ".apk").isFile()) {
            message("升级包已失效，请重新检查更新");
            return;
        }
        String id = activity.getPackageName();
        try {
            if (!activity.getPackageManager().canRequestPackageInstalls()) {
                permissionPending = true;
                activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + id)));
                return;
            }
            Uri uri = Uri.parse("content://" + id + ".update/" + verified + ".apk");
            activity.startActivity(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
        } catch (ActivityNotFoundException | SecurityException e) {
            permissionPending = false;
            message("系统无法打开安装器，请检查安装权限");
        }
    }

    public static final class VerifiedApk extends ContentProvider {
        @Override public boolean onCreate() { return true; }
        @Override public String getType(Uri uri) { return MIME; }
        @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
            String path = uri.getEncodedPath();
            if (!"r".equals(mode) || path == null || !path.matches("/[0-9a-f]{64}\\.apk")) throw new FileNotFoundException();
            return ParcelFileDescriptor.open(new File(getContext().getCacheDir(), path.substring(1)), ParcelFileDescriptor.MODE_READ_ONLY);
        }
        @Override public android.database.Cursor query(Uri uri,String[] cols,String filter,String[] args,String order) { return null; }
        @Override public int delete(Uri uri,String filter,String[] args) { return 0; }
        @Override public int update(Uri uri,ContentValues values,String filter,String[] args) { return 0; }
        @Override public Uri insert(Uri uri,ContentValues values) { return null; }
    }
}
