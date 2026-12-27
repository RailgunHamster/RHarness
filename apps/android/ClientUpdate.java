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
import java.net.URI;
import java.util.Objects;
import android.app.AlertDialog;
import android.widget.EditText;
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

    void prompt() {
        String fallback = origin == null ? "" : origin + "/client-updates/" + product + ".apk";
        SharedPreferences prefs = activity.getSharedPreferences("apk-links", Context.MODE_PRIVATE);
        String key = origin == null ? "offline" : origin;
        EditText url = new EditText(activity);
        url.setSingleLine();
        url.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        url.setHint("https://…/" + product + ".apk");
        url.setText(prefs.getString(key, fallback));
        url.setSelectAllOnFocus(true);
        url.setImportantForAutofill(EditText.IMPORTANT_FOR_AUTOFILL_NO);
        int pad = Math.round(22 * activity.getResources().getDisplayMetrics().density);
        android.widget.FrameLayout frame = new android.widget.FrameLayout(activity);
        frame.setPadding(pad, 0, pad, 0);
        frame.addView(url);
        AlertDialog dialog = new AlertDialog.Builder(activity)
            .setTitle("更新 " + product)
            .setMessage("填写 APK 下载直链。仅安装签名一致的更高版本。含查询参数的地址不会保存。")
            .setView(frame)
            .setNegativeButton("取消", null).setNeutralButton("恢复默认", null)
            .setPositiveButton("下载并更新", null).show();
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener(v -> {
            prefs.edit().remove(key).apply();
            url.setText(fallback);
            url.selectAll();
        });
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            if (checking) { message("正在检查更新，请稍后再试"); return; }
            try {
                URI link = validate(new URI(url.getText().toString().trim()));
                if (link.getRawQuery() == null && !fallback.equals(link.toString()))
                    prefs.edit().putString(key, link.toString()).apply();
                else prefs.edit().remove(key).apply();
                dialog.dismiss();
                check(true, link);
            } catch (Exception e) { url.setError("请填写有效的 HTTP 或 HTTPS 下载地址"); }
        });
    }

    private static URI validate(URI link) throws IOException {
        if (!("https".equalsIgnoreCase(link.getScheme()) || "http".equalsIgnoreCase(link.getScheme()))
                || link.getHost() == null || link.getUserInfo() != null || link.getFragment() != null
                || link.getPort() > 65535 || link.getPort() == 0) throw new IOException();
        return link;
    }

    void check(boolean manual) { check(manual, null); }

    private void check(boolean manual, URI link) {
        final String node = origin;
        if (node == null && link == null) return;
        if (checking) {
            if (manual) message("正在检查更新");
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (!manual && checkedAt != 0 && now - checkedAt < 15 * 60000L) return;
        checking = true;
        if (link == null) checkedAt = now;
        String base = node + "/client-updates/" + product;
        // Never send the node session to a custom host, another port, or a redirect.
        String cookie = link == null ? CookieManager.getInstance().getCookie(base + ".json")
            : (link.getScheme() + "://" + link.getRawAuthority()).equals(node)
                ? CookieManager.getInstance().getCookie(link.toASCIIString()) : null;
        if (manual) message(link == null ? "正在检查更新" : "正在下载并校验 APK…");
        new Thread(() -> {
            String digest = null;
            String status = "客户端已是最新版";
            try {
                digest = download(base, cookie, link);
            } catch (SecurityException e) {
                status = "升级包校验失败，已保留当前版本";
            } catch (Exception e) {
                status = link == null ? "节点未提供更新或暂时无法连接" : "下载失败，请检查直链、网络和文件大小（上限 16 MB）";
            }
            final String result = digest, notice = status;
            activity.runOnUiThread(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                checking = false;
                if (!Objects.equals(node, origin)) { check(false); return; }
                if (result != null) {
                    verified = result;
                    ready.run();
                    if (link != null) {
                        if (activity.hasWindowFocus()) install();
                        else message("下载完成，返回应用后可点安装更新");
                    } else if (manual && activity.hasWindowFocus()) new AlertDialog.Builder(activity)
                        .setTitle("发现新版 " + product).setMessage("升级包已校验。安装时应用将重新启动。")
                        .setPositiveButton("安装", (dialog, which) -> install())
                        .setNegativeButton("稍后", null).show();
                } else if (manual) message(notice);
            });
        }, "client-update").start();
    }

    private static byte[] read(String url, String cookie, int limit) throws IOException {
        return read(URI.create(url), cookie, limit, 0);
    }

    private static byte[] read(URI url, String cookie, int limit, int redirects) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) url.toURL().openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(6000);
        conn.setReadTimeout(15000);
        conn.setUseCaches(false);
        if (cookie != null) conn.setRequestProperty("Cookie", cookie);
        try {
            int code = conn.getResponseCode();
            if (redirects > 0 && (code == 301 || code == 302 || code == 303 || code == 307 || code == 308)) {
                URI next = validate(url.resolve(conn.getHeaderField("Location")));
                if ("https".equalsIgnoreCase(url.getScheme()) && !"https".equalsIgnoreCase(next.getScheme()))
                    throw new IOException();
                conn.disconnect();
                return read(next, null, limit, redirects - 1);
            }
            if (code != 200 || conn.getContentLengthLong() > limit) throw new IOException();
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

    private String download(String base, String cookie, URI link) throws Exception {
        String id = activity.getPackageName();
        PackageManager pm = activity.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo local = pm.getPackageInfo(id, flags);
        long next = 0;
        byte[] bytes;
        String hash;
        if (link != null) {
            bytes = read(link, cookie, MAX_BYTES, 3);
            hash = digest(bytes);
        } else {
            JSONObject info = new JSONObject(new String(read(base + ".json", cookie, 4096), "UTF-8"));
            next = info.getLong("versionCode");
            if (!id.equals(info.getString("packageName"))) throw new SecurityException();
            if (next <= version(local)) return null;
            long size = info.getLong("size");
            hash = info.getString("sha256");
            if (size < 1 || size > MAX_BYTES || !hash.matches("[0-9a-f]{64}")) throw new SecurityException();
            bytes = read(base + ".apk", cookie, (int)size);
            if (bytes.length != size || !digest(bytes).equals(hash)) throw new SecurityException();
        }
        File temp = File.createTempFile("package-", ".apk", activity.getCacheDir());
        try {
            try (FileOutputStream out = new FileOutputStream(temp)) { out.write(bytes); }
            PackageInfo candidate = pm.getPackageArchiveInfo(temp.getPath(), flags);
            if (candidate == null || !id.equals(candidate.packageName) || (link == null && version(candidate) != next) ||
                !signer(local).equals(signer(candidate))) throw new SecurityException();
            if (version(candidate) <= version(local)) return null;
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
