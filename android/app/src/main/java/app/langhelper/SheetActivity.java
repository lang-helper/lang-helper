package app.langhelper;

import android.app.Activity;
import android.app.UiModeManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * 全屏窗口 + WebView，打开 GitHub Pages 上的 sheet.html（界面全部由网页画）。
 *
 * 和网页的约定（window.AndroidBridge，见 web/js/sheet.js 开头）：
 *   getInitial()  → {"text": 选中的文字, "readonly": 能不能替换回去, "source": "select" | "launcher"}
 *   postMessage() ← {"action": "close"} 关闭；{"action": "replace", "text": ...} 把结果替换回原来的输入框
 *   copy(text) / paste() / showKeyboard()
 *   setTheme("dark" | "light" | "system")：网页的外观设置，状态栏、导航栏和加载时的底色跟着变
 *   saveFile(name, text)：历史「导出」——WebView 不支持网页下载，改成系统的「另存为」
 *   历史「导入」的 <input type=file>：由下面的 WebChromeClient 打开系统的选文件
 *   返回键：先问网页（window.lhBack()，有结果时 → 回到输入），网页没处理就关闭
 */
public class SheetActivity extends Activity {

    private static final Uri HOME = Uri.parse(BuildConfig.SHEET_URL);
    /** 只允许在这个目录下跳转（sheet.html、设置页 index.html#settings 等） */
    private static final String SCOPE = HOME.getPath().substring(0, HOME.getPath().lastIndexOf('/') + 1);

    private static final int REQ_SAVE = 1;
    private static final int REQ_PICK = 2;

    private WebView web;
    private ClipboardManager clipboard;
    /** 「另存为」选好位置后要写进去的内容：先存成缓存目录里的文件，这里是文件名（窗口被系统回收也不会丢） */
    private String pendingSave;
    /** 网页在等选好的文件 */
    private ValueCallback<Uri[]> fileCallback;
    private String initial = "{}";
    /** 当前页面是不是我们自己的网页（AndroidBridge 只给自己的网页用） */
    private volatile boolean trusted = false;
    private boolean done = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (savedInstanceState != null) pendingSave = savedInstanceState.getString("pendingSave");
        clipboard = getSystemService(ClipboardManager.class);
        initial = buildInitial(getIntent());

        web = new WebView(this);
        applyTheme();
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // localStorage（设置、API key）
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportZoom(false);
        s.setTextZoom(100); // 卡片高度是固定的，不跟着系统字体大小缩放
        s.setMediaPlaybackRequiresUserGesture(true);
        web.addJavascriptInterface(new Bridge(), "AndroidBridge");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        setContentView(web);
        trusted = true; // 第一页就是我们自己的网页；之后每次跳转都会重新判断
        web.loadUrl(startUrl());
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putString("pendingSave", pendingSave);
    }

    /** 网页上次告诉我们的外观设置；没说过就是暗色（和网页的默认一样） */
    private String savedTheme() {
        return getSharedPreferences("ui", MODE_PRIVATE).getString("theme", null);
    }

    private boolean isDark() {
        String theme = savedTheme();
        if ("light".equals(theme)) return false;
        if (!"system".equals(theme)) return true;
        int night = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return night == Configuration.UI_MODE_NIGHT_YES;
    }

    /** 窗口底色、状态栏、导航栏跟网页同色，加载时不闪。半屏窗口（SelectActivity）是透明的，只改导航栏 */
    @SuppressWarnings("deprecation")
    private void applyTheme() {
        boolean dark = isDark();
        int bg = dark ? 0xFF161616 : 0xFFFFFFFF; // 和 web/css/sheet.css 的 --bg 一样
        Window w = getWindow();
        View decor = w.getDecorView();
        int flags = decor.getSystemUiVisibility();
        w.setNavigationBarColor(bg);
        flags = dark ? flags & ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : flags | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        if (!halfWindow()) {
            w.setBackgroundDrawable(new ColorDrawable(bg));
            w.setStatusBarColor(bg);
            flags = dark ? flags & ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR : flags | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        }
        decor.setSystemUiVisibility(flags);
        if (web != null) web.setBackgroundColor(halfWindow() ? Color.TRANSPARENT : bg);
    }

    private void changeTheme(String theme) {
        if (theme.equals(savedTheme())) return;
        getSharedPreferences("ui", MODE_PRIVATE).edit().putString("theme", theme).apply();
        // 安卓 12 起：让系统也记住，启动画面和 values-night 资源才会跟着这个设置走
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            getSystemService(UiModeManager.class).setApplicationNightMode(
                    "dark".equals(theme) ? UiModeManager.MODE_NIGHT_YES
                            : "light".equals(theme) ? UiModeManager.MODE_NIGHT_NO
                            : UiModeManager.MODE_NIGHT_AUTO);
        }
        applyTheme();
    }

    /** 系统切换深色 / 浅色时不重建窗口（manifest 的 configChanges），只换颜色 */
    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applyTheme();
    }

    /** 打开哪一页 */
    protected String startUrl() {
        return BuildConfig.SHEET_URL;
    }

    /** 透明的半屏窗口（选中文字进来的 SelectActivity）。网页从 getInitial() 的 "window" 知道该怎么画 */
    protected boolean halfWindow() {
        return false;
    }

    /** 选中文字进来的：带着文字；能不能「替换」要看来源 App 是不是在等结果、文字是不是只读 */
    private String buildInitial(Intent intent) {
        boolean fromSelect = intent != null && Intent.ACTION_PROCESS_TEXT.equals(intent.getAction());
        CharSequence text = fromSelect ? intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT) : null;
        boolean readonly = !fromSelect
                || intent.getBooleanExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, false)
                || getCallingActivity() == null;
        JSONObject o = new JSONObject();
        try {
            o.put("text", text == null ? "" : text.toString());
            o.put("readonly", readonly);
            o.put("source", fromSelect ? "select" : "launcher");
            o.put("window", halfWindow() ? "half" : "full");
        } catch (JSONException ignored) {
            // 不会发生
        }
        return o.toString();
    }

    private static boolean isOurs(Uri uri) {
        return uri != null
                && "https".equals(uri.getScheme())
                && HOME.getHost().equals(uri.getHost())
                && uri.getPath() != null
                && uri.getPath().startsWith(SCOPE);
    }

    private void close(Intent result) {
        if (done) return;
        done = true;
        if (result != null) setResult(RESULT_OK, result);
        finish();
    }

    private void handleMessage(String json) {
        try {
            JSONObject m = new JSONObject(json);
            String action = m.optString("action");
            if ("close".equals(action)) {
                close(null);
            } else if ("replace".equals(action)) {
                Intent r = new Intent();
                r.putExtra(Intent.EXTRA_PROCESS_TEXT, m.optString("text"));
                close(r);
            }
        } catch (JSONException ignored) {
            // 忽略格式不对的消息
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        web.evaluateJavascript("window.lhBack ? window.lhBack() : ''", value -> {
            if (!"\"handled\"".equals(value)) close(null);
        });
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_PICK) {
            if (fileCallback != null) {
                Uri uri = resultCode == RESULT_OK && data != null ? data.getData() : null;
                fileCallback.onReceiveValue(uri == null ? null : new Uri[] { uri });
                fileCallback = null;
            }
            return;
        }
        if (requestCode == REQ_SAVE) {
            String name = pendingSave;
            pendingSave = null;
            Uri uri = resultCode == RESULT_OK && data != null ? data.getData() : null;
            File file = name == null ? null : new File(getCacheDir(), name);
            try {
                if (resultCode == RESULT_OK) {
                    if (uri == null || file == null) throw new java.io.IOException("missing export");
                    try (FileInputStream in = new FileInputStream(file);
                         OutputStream os = getContentResolver().openOutputStream(uri, "w")) {
                        if (os == null) throw new java.io.IOException("no stream");
                        byte[] buffer = new byte[8192];
                        int n;
                        while ((n = in.read(buffer)) != -1) os.write(buffer, 0, n);
                    }
                    Toast.makeText(this, R.string.saved, Toast.LENGTH_SHORT).show();
                }
            } catch (Exception e) {
                Toast.makeText(this, R.string.save_failed, Toast.LENGTH_LONG).show();
            } finally {
                if (file != null) file.delete();
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.removeJavascriptInterface("AndroidBridge");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private void openExternally(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (Exception ignored) {
            // 没有能打开的 App
        }
    }

    private void failAndClose() {
        if (done) return;
        Toast.makeText(this, R.string.offline, Toast.LENGTH_LONG).show();
        close(null);
    }

    private final class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isOurs(uri)) return false;
            openExternally(uri); // 外部链接（如 DeepSeek 控制台）用浏览器打开
            return true;
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
            trusted = isOurs(Uri.parse(url));
        }

        @Override
        public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            trusted = isOurs(Uri.parse(url));
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) failAndClose();
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (request.isForMainFrame() && response.getStatusCode() >= 500) failAndClose();
        }
    }

    /** 网页里的 <input type=file>（历史「导入」）：打开系统的选文件 */
    private final class Chrome extends WebChromeClient {
        @Override
        @SuppressWarnings("deprecation")
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (!trusted) return false;
            if (fileCallback != null) fileCallback.onReceiveValue(null); // 上一次没选完的就当取消
            fileCallback = callback;
            // 不用网页给的类型（.json 在很多文件管理器里不算 application/json），什么文件都能选，由网页自己检查内容
            Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
            try {
                startActivityForResult(pick, REQ_PICK);
                return true;
            } catch (Exception e) {
                fileCallback = null;
                return false;
            }
        }
    }

    /** 网页里的 window.AndroidBridge。这些方法在后台线程上被调用。 */
    final class Bridge {
        @JavascriptInterface
        @SuppressWarnings("deprecation")
        public void saveFile(String name, String text) {
            if (!trusted || text == null) return;
            runOnUiThread(() -> {
                File file = null;
                try {
                    file = File.createTempFile("export-", ".json", getCacheDir());
                    try (FileOutputStream out = new FileOutputStream(file)) {
                        out.write(text.getBytes(StandardCharsets.UTF_8));
                    }
                    pendingSave = file.getName();
                } catch (Exception e) {
                    if (file != null) file.delete();
                    Toast.makeText(SheetActivity.this, R.string.save_failed, Toast.LENGTH_LONG).show();
                    return;
                }
                Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("application/json")
                        .putExtra(Intent.EXTRA_TITLE, name == null || name.isEmpty() ? "lang-helper.json" : name);
                try {
                    startActivityForResult(save, REQ_SAVE);
                } catch (Exception e) {
                    new File(getCacheDir(), pendingSave).delete();
                    pendingSave = null;
                    Toast.makeText(SheetActivity.this, R.string.save_failed, Toast.LENGTH_LONG).show();
                }
            });
        }

        @JavascriptInterface
        public void setTheme(String theme) {
            if (!trusted) return;
            if (!"dark".equals(theme) && !"light".equals(theme) && !"system".equals(theme)) return;
            runOnUiThread(() -> changeTheme(theme));
        }

        @JavascriptInterface
        public String getInitial() {
            return trusted ? initial : "{}";
        }

        @JavascriptInterface
        public void postMessage(String json) {
            if (!trusted || json == null) return;
            runOnUiThread(() -> handleMessage(json));
        }

        @JavascriptInterface
        public void copy(String text) {
            if (!trusted || text == null) return;
            runOnUiThread(() -> clipboard.setPrimaryClip(ClipData.newPlainText("lang-helper", text)));
        }

        @JavascriptInterface
        public String paste() {
            if (!trusted) return "";
            try {
                ClipData clip = clipboard.getPrimaryClip();
                if (clip == null || clip.getItemCount() == 0) return "";
                CharSequence t = clip.getItemAt(0).coerceToText(SheetActivity.this);
                return t == null ? "" : t.toString();
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void showKeyboard() {
            if (!trusted) return;
            runOnUiThread(() -> {
                if (web == null) return;
                web.requestFocus();
                InputMethodManager imm = getSystemService(InputMethodManager.class);
                if (imm != null) imm.showSoftInput(web, InputMethodManager.SHOW_IMPLICIT);
            });
        }
    }
}
