package com.tot.gamehub;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import java.io.File;
import java.net.InetSocketAddress;
import java.net.Socket;

public class MainActivity extends Activity {

    private static final int PORT = 3000;
    private static final int REQ_FILE_CHOOSER = 2001;
    // 内置 assets 代码对应的版本；远程热更新版本会下载到独立目录并优先使用。
    private static final String BUILTIN_VERSION = "2.11.4";

    private File appDir;
    private File dataDir;

    private WebView web;
    private TextView statusText;
    private TextView loadingText;
    private FrameLayout loadingLayer;
    private boolean pageLoaded = false;

    private ValueCallback<Uri[]> filePathCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        dataDir = new File(getFilesDir(), "data");
        dataDir.mkdirs();

        setupEnvironment();
        buildUi();

        // 后台：热更新选版/释放代码 -> 启动 Node（node::Start 阻塞在该线程）
        new Thread(this::bootstrapAndStartNode, "node-bootstrap").start();

        // 独立线程探测端口，通了再让 WebView 加载
        new Thread(this::waitForPortAndLoad, "port-waiter").start();
    }

    /** 把数据/端口等通过环境变量传给 server.js。 */
    private void setupEnvironment() {
        try {
            android.system.Os.setenv("DATA_DIR", dataDir.getAbsolutePath(), true);
            android.system.Os.setenv("PORT", String.valueOf(PORT), true);
            android.system.Os.setenv("NODE_ENV", "production", true);
            android.system.Os.setenv("HOME", getFilesDir().getAbsolutePath(), true);
            android.system.Os.setenv("TMPDIR", getCacheDir().getAbsolutePath(), true);
        } catch (Throwable t) {
            // Os.setenv 失败时 server.js 会回退到默认 ./data
        }
    }

    private void bootstrapAndStartNode() {
        try {
            appDir = HotUpdate.resolve(this, dataDir, BUILTIN_VERSION, msg ->
                    runOnUiThread(() -> {
                        if (!pageLoaded && loadingText != null) loadingText.setText(msg);
                    }));

            File serverJs = new File(appDir, "server.js");
            int code = NodeBridge.startNodeWithArguments(
                    new String[]{"node", serverJs.getAbsolutePath()});

            runOnUiThread(() -> {
                if (!pageLoaded) {
                    loadingText.setText("本地服务已退出（退出码 " + code + "）。\n请重启 App；若反复出现，请把现象反馈给开发者。");
                }
            });
        } catch (Throwable t) {
            runOnUiThread(() -> {
                if (!pageLoaded) {
                    loadingText.setText("启动失败：" + t);
                }
            });
        }
    }

    private void waitForPortAndLoad() {
        long deadline = SystemClock.elapsedRealtime() + 90_000;
        boolean up = false;
        while (SystemClock.elapsedRealtime() < deadline) {
            try (Socket socket = new Socket()) {
                socket.connect(new InetSocketAddress("127.0.0.1", PORT), 800);
                up = true;
                break;
            } catch (Exception e) {
                try { Thread.sleep(500); } catch (InterruptedException ie) { return; }
            }
        }

        final boolean ready = up;
        runOnUiThread(() -> {
            if (ready) {
                pageLoaded = true;
                if (loadingLayer != null) loadingLayer.setVisibility(View.GONE);
                web.setVisibility(View.VISIBLE);
                updateAddressBar(true);
                web.loadUrl("http://127.0.0.1:" + PORT + "/");
            } else {
                loadingText.setText("服务启动超时。\n请重启 App；若反复出现，请把现象反馈给开发者。");
            }
        });
    }

    private void buildUi() {
        int pad = dp(10);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(0xFF0F1220);

        // 顶部地址条（按要求隐藏，仅保留对象避免空引用）
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(pad, dp(6), pad, dp(6));
        bar.setBackgroundColor(0xFF141830);

        statusText = new TextView(this);
        statusText.setTextColor(0xFFAEB6E8);
        statusText.setTextSize(11f);
        statusText.setTextIsSelectable(true);
        statusText.setText("正在启动 GameHub 本地服务…");
        LinearLayout.LayoutParams txtLp = new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        bar.addView(statusText, txtLp);

        Button reload = new Button(this);
        reload.setText("刷新");
        reload.setTextSize(11f);
        reload.setMinWidth(dp(56));
        reload.setPadding(dp(10), 0, dp(10), 0);
        reload.setOnClickListener(v -> {
            if (pageLoaded && web != null) web.reload();
            else Toast.makeText(this, "服务尚未就绪", Toast.LENGTH_SHORT).show();
        });
        bar.addView(reload);

        // 内容层：WebView + 加载遮罩
        FrameLayout content = new FrameLayout(this);

        web = new WebView(this);
        web.setVisibility(View.GONE);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setAllowContentAccess(true);
        WebView.setWebContentsDebuggingEnabled(true);
        web.setWebViewClient(new WebViewClient());
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view,
                                             ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;

                Intent intent;
                try {
                    intent = params.createIntent();
                } catch (Exception e) {
                    intent = new Intent(Intent.ACTION_GET_CONTENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                }
                intent.addCategory(Intent.CATEGORY_OPENABLE);

                try {
                    startActivityForResult(Intent.createChooser(intent, "选择文件"),
                            REQ_FILE_CHOOSER);
                } catch (Exception e) {
                    filePathCallback = null;
                    Toast.makeText(MainActivity.this, "无法打开文件选择器", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }
        });
        content.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        loadingLayer = new FrameLayout(this);
        loadingLayer.setBackgroundColor(0xFF0F1220);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        int boxPad = dp(28);
        box.setPadding(boxPad, boxPad, boxPad, boxPad);

        ProgressBar spinner = new ProgressBar(this);
        LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(dp(40), dp(40));
        spLp.bottomMargin = dp(18);
        box.addView(spinner, spLp);

        loadingText = new TextView(this);
        loadingText.setText("正在启动 GameHub 本地服务…\n首次启动可能需要十几秒");
        loadingText.setTextColor(0xFFC6CBE8);
        loadingText.setTextSize(13f);
        loadingText.setGravity(Gravity.CENTER);
        box.addView(loadingText);

        FrameLayout.LayoutParams boxLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        boxLp.gravity = Gravity.CENTER;
        loadingLayer.addView(box, boxLp);
        content.addView(loadingLayer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout.LayoutParams contentLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f);

        root.addView(bar);
        root.addView(content, contentLp);
        // 不显示顶部“本机/局域网”地址条，WebView 全屏。
        bar.setVisibility(View.GONE);
        setContentView(root);
    }

    private void updateAddressBar(boolean running) {
        if (statusText == null) return;
        statusText.setText(running ? "GameHub 本地服务" : "GameHub");
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_FILE_CHOOSER) {
            Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            if (filePathCallback != null) {
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && pageLoaded && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
