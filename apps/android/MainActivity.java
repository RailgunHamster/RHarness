package app.cordis.shell;

import android.app.*;
import android.content.*;
import android.graphics.Color;
import android.net.Uri;
import android.os.*;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.net.URI;

public final class MainActivity extends Activity {
    private WebView web;
    private String origin;
    private LinearLayout layout;
    private LinearLayout fallback;
    private TextView notice;
    private boolean foreground, failed, resumed;
    private int attempt;
    private final Runnable retry = () -> {
        if (foreground && origin != null && failed) loadHome();
    };
    private View movie;
    private WebChromeClient.CustomViewCallback movieExit;
    private ValueCallback<Uri[]> pick;
    private boolean waiting;
    private boolean team() { return getPackageName().endsWith(".rteam"); }
    private String product() { return team() ? "RTeam" : "RHarness"; }
    private String home() { return origin + (team() ? "/rteam/" : "/"); }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setBackgroundColor(Color.WHITE);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            layout.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets pad = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(pad.left, pad.top, pad.right, pad.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(layout);
        if (Build.VERSION.SDK_INT >= 30) {
            int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            getWindow().getInsetsController().setSystemBarsAppearance(light, light);
        } else {
            getWindow().setStatusBarColor(Color.WHITE);
            getWindow().setNavigationBarColor(Color.WHITE);
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
        // Let the workspace own its header. Even if the node is offline, settings remain reachable.
        fallback = new LinearLayout(this);
        fallback.setOrientation(LinearLayout.VERTICAL);
        fallback.setGravity(Gravity.CENTER);
        notice = new TextView(this);
        notice.setGravity(Gravity.CENTER);
        notice.setText(product());
        fallback.addView(notice);
        fallback.addView(action("设置节点", v -> configure()));
        fallback.addView(action("重新连接", v -> { if (origin == null) configure(); else loadHome(); }));
        layout.addView(fallback,new LinearLayout.LayoutParams(-1,0,1));
        web = new WebView(this);
        web.setVisibility(View.GONE);
        layout.addView(web,new LinearLayout.LayoutParams(-1,0,1));
        WebSettings settings = web.getSettings();
        settings.setUserAgentString(settings.getUserAgentString() + " CordisAndroid/1");
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web,false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                if (!req.isForMainFrame()) return false;
                Uri u = req.getUrl();
                if (origin != null && (origin + "/__cordis_client__/settings").equals(u.toString())) {
                    if (req.hasGesture()) configure();
                    return true;
                }
                if (origin != null && origin.equals(u.getScheme() + "://" + u.getAuthority())) return false;
                if (req.hasGesture()) external(u);
                return true;
            }
            @Override public void onPageFinished(WebView v, String url) {
                if (!failed && origin != null && url.startsWith(origin + "/") && url.equals(v.getUrl())) {
                    attempt = 0;
                    layout.removeCallbacks(retry);
                    fallback.setVisibility(View.GONE);
                    web.setVisibility(View.VISIBLE);
                    getSharedPreferences("node",MODE_PRIVATE).edit().putString("origin",origin).apply();
                    CookieManager.getInstance().flush();
                }
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError error) {
                if (req.isForMainFrame()) showFailure(req.getUrl(),true);
            }
            @Override public void onReceivedHttpError(WebView v, WebResourceRequest req, WebResourceResponse response) {
                if (req.isForMainFrame()) showFailure(req.getUrl(), response.getStatusCode() >= 500);
            }
            @Override public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                layout.removeView(v);
                v.destroy();
                web = null;
                if (!isFinishing() && !isDestroyed()) recreate();
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onShowCustomView(View v, CustomViewCallback done) {
                if (movie != null) { done.onCustomViewHidden(); return; }
                movie = v; movieExit = done;
                layout.setVisibility(View.GONE);
                addContentView(v,new ViewGroup.LayoutParams(-1,-1));
            }
            @Override public void onHideCustomView() { exitMovie(); }
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> result, FileChooserParams params) {
                if (pick != null) pick.onReceiveValue(null);
                pick = result;
                Intent open = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE);
                open.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,params.getMode()==FileChooserParams.MODE_OPEN_MULTIPLE);
                try { startActivityForResult(open,7); }
                catch (ActivityNotFoundException e) { pick=null; return false; }
                return true;
            }
        });
        web.setDownloadListener((url,agent,content,mime,size) -> external(Uri.parse(url)));
        if (Build.VERSION.SDK_INT >= 33) registerBack();
        String saved = getSharedPreferences("node",MODE_PRIVATE).getString("origin","");
        if (!connect(saved)) configure();
    }

    private void loadHome() {
        layout.removeCallbacks(retry);
        failed = false;
        notice.setText("正在连接…");
        if (web != null) {
            // Drop focus and keep an explicit escape hatch during a slow or failed first navigation.
            if (!web.isShown()) fallback.setVisibility(View.VISIBLE);
            web.loadUrl(home());
        }
    }
    private void showFailure(Uri uri, boolean retryable) {
        if (origin == null || !uri.toString().startsWith(origin + "/") || web == null) return;
        failed = true;
        web.setVisibility(View.GONE);
        fallback.setVisibility(View.VISIBLE);
        notice.setText(retryable ? "连接暂时中断，正在重试…" : "无法打开节点，请检查地址和访问权限");
        layout.removeCallbacks(retry);
        if (retryable && foreground) layout.postDelayed(retry, 1000L << Math.min(5, attempt++));
    }

    @android.annotation.TargetApi(33)
    private void registerBack() {
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,this::goBack);
    }
    private void external(Uri uri) {
        if (!"http".equals(uri.getScheme()) && !"https".equals(uri.getScheme())) return;
        try { startActivity(new Intent(Intent.ACTION_VIEW,uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
        catch (ActivityNotFoundException ignored) {}
    }
    @Override protected void onActivityResult(int request,int result,Intent data) {
        super.onActivityResult(request,result,data);
        if (request != 7 || pick == null) return;
        Uri[] items = null;
        if (result==RESULT_OK && data!=null) {
            ClipData clip = data.getClipData();
            if (clip!=null) {
                items = new Uri[clip.getItemCount()];
                for (int i=0;i<items.length;i++) items[i]=clip.getItemAt(i).getUri();
            } else if (data.getData()!=null) items=new Uri[]{data.getData()};
            if (items != null) for (Uri u : items) if (u==null || !"content".equals(u.getScheme())) { items=null; break; }
        }
        pick.onReceiveValue(items); pick=null;
    }
    private Button action(String text,View.OnClickListener listener) {
        Button b = new Button(this,null,android.R.attr.borderlessButtonStyle);
        b.setAllCaps(false); b.setText(text); b.setTextColor(Color.rgb(22,87,79)); b.setOnClickListener(listener);
        b.setTextSize(13); return b;
    }
    private boolean connect(String input) {
        try {
            URI u = URI.create(input.trim());
            String scheme = u.getScheme();
            if (!("https".equals(scheme)||"http".equals(scheme)) || u.getHost()==null || u.getUserInfo()!=null
                || u.getPort()>65535 || u.getPort()==0 || u.getQuery()!=null || u.getFragment()!=null
                || !u.getPath().matches("/?|/rteam/?")) return false;
            int port = u.getPort();
            origin = scheme + "://" + u.getHost().toLowerCase(java.util.Locale.ROOT)
                + (port==-1 || port==("https".equals(scheme)?443:80) ? "" : ":"+port);
            attempt = 0;
            loadHome();
            return true;
        } catch (IllegalArgumentException e) { return false; }
    }
    // Share only the server origin with the companion app signed by the same publisher.
    public static final class NodeHint extends ContentProvider {
        @Override public boolean onCreate() { return true; }
        @Override public Bundle call(String method, String arg, Bundle extras) {
            Context c = getContext();
            if (c == null || !"origin".equals(method) || !"app.cordis.rteam".equals(getCallingPackage()) ||
                c.getPackageManager().checkSignatures(android.os.Process.myUid(), Binder.getCallingUid())
                    != android.content.pm.PackageManager.SIGNATURE_MATCH) return null;
            Bundle answer = new Bundle();
            answer.putString("url", c.getSharedPreferences("node",MODE_PRIVATE).getString("origin",""));
            return answer;
        }
        @Override public String getType(Uri uri) { return null; }
        @Override public android.database.Cursor query(Uri uri,String[] cols,String filter,String[] args,String order) { return null; }
        @Override public int delete(Uri uri,String filter,String[] args) { return 0; }
        @Override public int update(Uri uri,ContentValues values,String filter,String[] args) { return 0; }
        @Override public Uri insert(Uri uri,ContentValues values) { return null; }
    }

    private void configure() {
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint("https://node.example.org");
        input.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        if (origin != null) input.setText(origin);
        else if (team()) {
            try {
                Bundle hint = getContentResolver().call(Uri.parse("content://app.cordis.rharness.node"),"origin",null,null);
                if (hint != null) input.setText(hint.getString("url",""));
            } catch (IllegalArgumentException | SecurityException ignored) {}
        }
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle(product()+" 节点")
            .setMessage("输入可信节点的完整地址。远程连接请使用 HTTPS。")
            .setView(input).setNegativeButton("取消",null).setPositiveButton("连接",null)
            .setNeutralButton("刷新页面",(d,which) -> { if (origin != null) loadHome(); }).show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            if (connect(input.getText().toString())) dialog.dismiss();
            else input.setError("请输入 http(s)://主机:端口");
        });
    }
    private void exitMovie() {
        if (movie == null) return;
        ((ViewGroup)movie.getParent()).removeView(movie);
        movie=null; layout.setVisibility(View.VISIBLE);
        movieExit.onCustomViewHidden();
    }
    private void goBack() {
        if (movie != null) { exitMovie(); return; }
        if (web == null || waiting) return;
        if (web.getVisibility() != View.VISIBLE) { moveTaskToBack(true); return; }
        waiting=true;
        web.evaluateJavascript("typeof window.appBack === 'function' && window.appBack()", result -> {
            waiting=false;
            if (!"true".equals(result)) moveTaskToBack(true);
        });
    }
    @Override public void onBackPressed() { goBack(); }
    @Override protected void onPause() {
        foreground=false;
        layout.removeCallbacks(retry);
        if (web != null) web.onPause();
        super.onPause();
    }
    @Override protected void onResume() {
        super.onResume();
        foreground=true;
        waiting=false;
        if (web == null) return;
        web.onResume();
        if (failed) layout.postDelayed(retry, 350);
        else if (resumed && web.isShown()) {
            web.evaluateJavascript("window.dispatchEvent(new Event('cordis-resume'))", null);
        }
        resumed=true;
    }
    @Override protected void onDestroy() {
        if (pick != null) pick.onReceiveValue(null);
        layout.removeCallbacks(retry);
        if (web != null) { layout.removeView(web); web.destroy(); }
        super.onDestroy();
    }
}
