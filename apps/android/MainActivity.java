package app.cordis.shell;

import android.app.*;
import android.content.*;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.graphics.drawable.RippleDrawable;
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
    private ScrollView settingsPage;
    private Button retryButton;
    private ClientUpdate updates;
    private LinearLayout updateBar;
    private boolean pageReady;
    private boolean foreground, failed, resumed;
    private final Runnable updateCheck = () -> {
        if (foreground && pageReady && !failed) updates.check(false);
    };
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
        fallback.setPadding(dp(24),dp(24),dp(24),dp(24));
        fallback.addView(brand(),new LinearLayout.LayoutParams(-2,-2));
        notice = label("",16,INK);
        notice.setGravity(Gravity.CENTER);
        notice.setPadding(0,dp(24),0,dp(18));
        fallback.addView(notice);
        retryButton = action("重新连接", v -> loadHome());
        primary(retryButton);
        fallback.addView(retryButton,new LinearLayout.LayoutParams(dp(200),-2));
        fallback.addView(action("节点设置", v -> configure()));
        layout.addView(fallback,new LinearLayout.LayoutParams(-1,0,1));
        web = new WebView(this);
        web.setVisibility(View.GONE);
        layout.addView(web,new LinearLayout.LayoutParams(-1,0,1));
        WebSettings settings = web.getSettings();
        settings.setUserAgentString(settings.getUserAgentString() + " CordisAndroid/3");
        updateBar = new LinearLayout(this);
        updateBar.setGravity(Gravity.CENTER_VERTICAL);
        updateBar.setPadding(dp(16),0,dp(6),0);
        updateBar.setVisibility(View.GONE);
        updates = new ClientUpdate(this,product(),() -> updateBar.setVisibility(View.VISIBLE));
        updateBar.addView(label("有新版可用",14,INK),new LinearLayout.LayoutParams(0,-2,1));
        updateBar.addView(action("稍后",v -> updateBar.setVisibility(View.GONE)));
        updateBar.addView(action("安装更新",v -> updates.install()));
        layout.addView(updateBar,new LinearLayout.LayoutParams(-1,-2));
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
                if (origin != null && (origin + "/__cordis_client__/update").equals(u.toString())) {
                    if (req.hasGesture()) updates.prompt();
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
                    pageReady = true;
                    if (settingsPage == null) web.setVisibility(View.VISIBLE);
                    getSharedPreferences("node",MODE_PRIVATE).edit().putString("origin",origin).apply();
                    CookieManager.getInstance().flush();
                    layout.removeCallbacks(updateCheck);
                    layout.postDelayed(updateCheck, 1500);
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
        retryButton.setVisibility(View.GONE);
        pageReady = false;
        if (web != null) {
            if (!web.isShown() && settingsPage == null) fallback.setVisibility(View.VISIBLE);
            web.loadUrl(home());
        }
    }
    private void showFailure(Uri uri, boolean retryable) {
        if (origin == null || !uri.toString().startsWith(origin + "/") || web == null) return;
        failed = true;
        web.setVisibility(View.GONE);
        pageReady = false;
        retryButton.setVisibility(View.VISIBLE);
        if (settingsPage == null) fallback.setVisibility(View.VISIBLE);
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
    private static final int INK = 0xff172c35, MUTED = 0xff51656e, ERROR = 0xffb12529;
    private int accent() { return team() ? 0xff24538f : 0xff106a5c; }
    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }
    private GradientDrawable box(int fill, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(radius));
        return shape;
    }
    private TextView label(String text, int size, int color) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextColor(color);
        t.setTextSize(size);
        return t;
    }
    private LinearLayout brand() {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        ImageView logo = new ImageView(this);
        logo.setImageDrawable(getApplicationInfo().loadIcon(getPackageManager()));
        logo.setBackground(box(accent(),10));
        logo.setClipToOutline(true);
        row.addView(logo,new LinearLayout.LayoutParams(dp(36),dp(36)));
        TextView name = label(product(),19,INK);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        name.setPadding(dp(10),0,0,0);
        row.addView(name);
        return row;
    }
    private void primary(Button button) {
        button.setTextColor(Color.WHITE);
        button.setTextSize(16);
        button.setMinHeight(dp(50));
        button.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x33ffffff),box(accent(),12),null));
    }
    private Button action(String text,View.OnClickListener listener) {
        Button b = new Button(this,null,android.R.attr.borderlessButtonStyle);
        b.setAllCaps(false); b.setText(text); b.setTextColor(accent()); b.setOnClickListener(listener);
        b.setTextSize(14); b.setMinHeight(dp(48)); return b;
    }
    private String parseOrigin(String input) {
        try {
            URI u = URI.create(input.trim());
            if (u.getScheme() == null) return null;
            String scheme = u.getScheme().toLowerCase(java.util.Locale.ROOT);
            if (!("https".equals(scheme)||"http".equals(scheme)) || u.getHost()==null || u.getUserInfo()!=null
                || u.getPort()>65535 || u.getPort()==0 || u.getQuery()!=null || u.getFragment()!=null
                || !u.getPath().matches("/?|/rteam/?")) return null;
            int port = u.getPort();
            return scheme + "://" + u.getHost().toLowerCase(java.util.Locale.ROOT)
                + (port==-1 || port==("https".equals(scheme)?443:80) ? "" : ":"+port);
        } catch (IllegalArgumentException e) { return null; }
    }
    private boolean connect(String input) {
        String next = parseOrigin(input);
        if (next == null) return false;
        if (!next.equals(origin)) updateBar.setVisibility(View.GONE);
        updates.select(next);
        origin = next;
        attempt = 0;
        loadHome();
        return true;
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

    private void closeSettings() {
        if (settingsPage == null) return;
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(settingsPage.getWindowToken(),0);
        layout.removeView(settingsPage);
        settingsPage = null;
        if (pageReady) web.setVisibility(View.VISIBLE);
        else fallback.setVisibility(View.VISIBLE);
    }

    // A single native form works before the first page loads and while changing servers.
    private void configure() {
        if (settingsPage != null) return;
        fallback.setVisibility(View.GONE);
        web.setVisibility(View.GONE);
        settingsPage = new ScrollView(this);
        settingsPage.setFillViewport(true);
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setGravity(Gravity.CENTER_HORIZONTAL);
        page.setPadding(dp(24),dp(20),dp(24),dp(20));
        settingsPage.addView(page);
        layout.addView(settingsPage,new LinearLayout.LayoutParams(-1,0,1));
        page.addView(new Space(this),new LinearLayout.LayoutParams(-1,0,2));

        LinearLayout form = new LinearLayout(this) {
            @Override protected void onMeasure(int width, int height) {
                int limit = Math.min(dp(400),MeasureSpec.getSize(width));
                super.onMeasure(MeasureSpec.makeMeasureSpec(limit,MeasureSpec.EXACTLY),height);
            }
        };
        form.setOrientation(LinearLayout.VERTICAL);
        page.addView(form,new LinearLayout.LayoutParams(-1,-2));
        page.addView(new Space(this),new LinearLayout.LayoutParams(-1,0,3));
        LinearLayout logo = brand();
        form.addView(logo);
        TextView title = label(origin == null ? "连接节点" : "节点设置",26,INK);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setPadding(0,dp(34),0,dp(22));
        form.addView(title);

        TextView fieldLabel = label("节点地址",14,INK);
        fieldLabel.setPadding(0,0,0,dp(8));
        form.addView(fieldLabel);
        LinearLayout field = new LinearLayout(this);
        field.setGravity(Gravity.CENTER_VERTICAL);
        field.setMinimumHeight(dp(54));
        form.addView(field);
        EditText input = new EditText(this);
        input.setId(View.generateViewId());
        fieldLabel.setLabelFor(input.getId());
        input.setSingleLine(true);
        input.setHint("https://node.example.com");
        input.setTextColor(INK);
        input.setHintTextColor(0xff73828a);
        input.setTextSize(16);
        input.setBackground(null);
        input.setPadding(dp(14),dp(12),0,dp(12));
        input.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO | EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        field.addView(input,new LinearLayout.LayoutParams(0,-2,1));
        Button clear = action("×",v -> { input.setText(""); input.requestFocus(); });
        clear.setContentDescription("清空地址");
        clear.setPadding(0,0,0,0);
        clear.setTextSize(22);
        clear.setTextColor(MUTED);
        field.addView(clear,new LinearLayout.LayoutParams(dp(48),dp(48)));
        TextView hint = label("",13,MUTED);
        hint.setPadding(0,dp(9),0,dp(24));
        hint.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        form.addView(hint);

        Button submit = action("连接",null);
        primary(submit);
        form.addView(submit,new LinearLayout.LayoutParams(-1,-2));
        if (origin != null) {
            Button cancel = action("取消",v -> closeSettings());
            cancel.setTextColor(MUTED);
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1,-2);
            params.topMargin = dp(6);
            form.addView(cancel,params);
            form.addView(action("检查客户端更新",v -> updates.check(true)),new LinearLayout.LayoutParams(-1,-2));
        }
        form.addView(action("从链接更新 APK",v -> updates.prompt()),new LinearLayout.LayoutParams(-1,-2));
        // Resize against the space above the IME, including split screen and landscape.
        settingsPage.addOnLayoutChangeListener((v,l,t,r,b,oldL,oldT,oldR,oldB) -> {
            if (b-t == oldB-oldT) return;
            int height = b-t;
            boolean compact = height < dp(420);
            boolean minimal = height < dp(295);
            logo.setVisibility(compact ? View.GONE : View.VISIBLE);
            title.setVisibility(minimal ? View.GONE : View.VISIBLE);
            page.setPadding(dp(24),dp(compact ? 8 : 20),dp(24),dp(compact ? 8 : 20));
            title.setPadding(0,dp(compact ? 0 : 34),0,dp(compact ? 10 : 22));
            hint.setPadding(0,dp(8),0,dp(compact ? 12 : 24));
        });
        if (origin != null) input.setText(origin);
        else if (team()) {
            try {
                Bundle saved = getContentResolver().call(Uri.parse("content://app.cordis.rharness.node"),"origin",null,null);
                if (saved != null) input.setText(saved.getString("url",""));
            } catch (IllegalArgumentException | SecurityException ignored) {}
        }
        String prefilled = input.getText().toString();
        Runnable update = () -> {
            String value = input.getText().toString().trim();
            boolean empty = value.isEmpty();
            boolean current = origin != null && origin.equals(parseOrigin(value));
            clear.setVisibility(empty ? View.GONE : View.VISIBLE);
            submit.setEnabled(!empty);
            submit.setAlpha(empty ? 0.48f : 1f);
            submit.setText(current ? (pageReady ? "刷新页面" : "重新连接") : origin == null ? "连接" : "切换节点");
            hint.setTextColor(MUTED);
            hint.setText(origin == null && !empty && value.equals(prefilled) ? "已填入 RHarness 使用的节点地址" : "请使用可信节点，远程连接建议使用 HTTPS。");
            paintField(field,input.hasFocus(),false);
        };
        input.addTextChangedListener(new android.text.TextWatcher() {
            public void beforeTextChanged(CharSequence s,int start,int count,int after) {}
            public void onTextChanged(CharSequence s,int start,int before,int count) {}
            public void afterTextChanged(android.text.Editable s) { update.run(); }
        });
        input.setOnFocusChangeListener((v,focused) -> paintField(field,focused,hint.getCurrentTextColor()==ERROR));
        submit.setOnClickListener(v -> {
            if (settingsPage == null) return;
            if (connect(input.getText().toString())) {
                closeSettings();
            } else {
                input.requestFocus();
                hint.setTextColor(ERROR);
                hint.setText("请输入完整的节点地址，例如 https://node.example.com");
                paintField(field,true,true);
            }
        });
        input.setOnEditorActionListener((v,id,event) -> {
            if (id != EditorInfo.IME_ACTION_GO && (event == null || event.getKeyCode() != KeyEvent.KEYCODE_ENTER)) return false;
            if (submit.isEnabled() && (event == null || event.getAction() == KeyEvent.ACTION_DOWN)) submit.performClick();
            return true;
        });
        update.run();
    }
    private void paintField(View field, boolean focused, boolean invalid) {
        GradientDrawable shape = box(focused ? Color.WHITE : 0xfff7f9fa,12);
        shape.setStroke(dp(focused ? 2 : 1),invalid ? ERROR : focused ? accent() : 0xffc4d0d5);
        field.setBackground(shape);
    }
    private void exitMovie() {
        if (movie == null) return;
        ((ViewGroup)movie.getParent()).removeView(movie);
        movie=null; layout.setVisibility(View.VISIBLE);
        movieExit.onCustomViewHidden();
    }
    private void goBack() {
        if (movie != null) { exitMovie(); return; }
        if (settingsPage != null) {
            if (origin == null) moveTaskToBack(true);
            else closeSettings();
            return;
        }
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
        layout.removeCallbacks(updateCheck);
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
        updates.resume();
        if (pageReady) layout.postDelayed(updateCheck, 1500);
        if (failed) layout.postDelayed(retry, 350);
        else if (resumed && web.isShown()) {
            web.evaluateJavascript("window.dispatchEvent(new Event('cordis-resume'))", null);
        }
        resumed=true;
    }
    @Override protected void onDestroy() {
        layout.removeCallbacks(updateCheck);
        if (pick != null) pick.onReceiveValue(null);
        layout.removeCallbacks(retry);
        if (web != null) { layout.removeView(web); web.destroy(); }
        super.onDestroy();
    }
}
