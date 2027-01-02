package com.tot.gamehub;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.provider.Settings;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.TimeUnit;

public class MainActivity extends Activity {

    private static final int PORT = 3000;
    private static final int REQ_FILE_CHOOSER = 2001;
    // 内置 assets 代码对应的版本；必须与 assets/nodejs-project/package.json 对齐。
    // 覆盖安装后若旧热更目录比内置版本旧，会回退/释放内置版本，避免沿用损坏的 current。
    private static final String BUILTIN_VERSION = "3.5.9";

    // APK 只运行随包内置并在覆盖安装时释放的 GameHub 源码：
    // Node 监听 127.0.0.1:3000，WebView 只访问本机服务。
    // 帽子云仅用于公网网页部署，不能作为 APK 启动地址或失败后的静默跳转地址。
    // 连续崩溃时进入原生诊断模式，便于排查个别机型的 nodejs-mobile 兼容问题。

    private File appDir;
    private File dataDir;
    private File stdioLog;

    private WebView web;
    private TextView statusText;
    private TextView loadingText;
    private LinearLayout recoveryRow;
    private LinearLayout readyRow;
    private LinearLayout safeActionRow;
    private FrameLayout loadingLayer;
    private FrameLayout contentHolder;
    private boolean pageLoaded = false;
    private boolean recoveryShown = false;
    private boolean pipelineStarted = false;

    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingWebPermission;
    private boolean cameraPermissionRequestInFlight = false;
    private static final int REQ_WEB_CAMERA = 2002;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        CrashReporter.install(this);
        dataDir = new File(getFilesDir(), "data");
        dataDir.mkdirs();

        // 覆盖安装新内置版本时，清掉旧版本连续崩溃计数，避免用户永远被锁在诊断壳。
        android.content.SharedPreferences hubPrefs =
                getSharedPreferences("gamehub-runtime", MODE_PRIVATE);
        String lastBuiltin = hubPrefs.getString("builtinVersion", "");
        if (!BUILTIN_VERSION.equals(lastBuiltin)) {
            CrashReporter.clearCrashCount(this);
            hubPrefs.edit().putString("builtinVersion", BUILTIN_VERSION).apply();
        }

        final boolean abnormalExit = CrashReporter.wasAbnormalExit(this);
        final boolean manualSafe = CrashReporter.consumeSafeMode(this);
        // 连续异常退出 >=2 次：自动进入“不启动 Node”的诊断壳，避免无限秒退、来不及操作。
        final int crashes = abnormalExit ? CrashReporter.bumpCrashCount(this) : 0;
        final boolean autoSafe = !manualSafe && crashes >= 2;
        final boolean safeMode = manualSafe || autoSafe;
        CrashReporter.markRunning(this);

        setupEnvironment();
        setupNodeLogging();
        blog("onCreate safeMode=" + safeMode + " manualSafe=" + manualSafe
                + " autoSafe=" + autoSafe + " abnormalExit=" + abnormalExit
                + " crashCount=" + crashes
                + " DATA_DIR=" + dataDir.getAbsolutePath());
        buildUi();

        if (safeMode) {
            // 诊断/安全模式：默认不启动 Node、不探测端口、不创建 WebView，
            // 只保留可复制诊断的原生静态界面，用于二分“Node 原生启动”与“UI/图形”崩溃。
            try {
                if (web != null) web.clearCache(true);
            } catch (Throwable ignored) {}
            loadingText.setText((autoSafe ? "检测到连续异常退出，已自动进入诊断模式。\n\n"
                                           : "安全/诊断模式。\n\n")
                    + "当前【未启动本地服务】，界面是纯原生静态页。\n"
                    + "· 若本页能稳定停留，说明问题出在 Node/网页启动链路；\n"
                    + "· 可点“手动启动本地服务”复现，或“复制诊断信息”反馈。");
            if (recoveryRow != null) recoveryRow.setVisibility(View.VISIBLE);
            if (safeActionRow != null) safeActionRow.setVisibility(View.VISIBLE);
        } else {
            if (abnormalExit) {
                loadingText.setText("检测到上次异常退出。\n若再次闪退，重开后会自动进入诊断模式，"
                        + "也可点下方“安全模式重启”。\n\n正在正常启动…");
                if (recoveryRow != null) recoveryRow.setVisibility(View.VISIBLE);
            }
            startPipelines(false);
        }
    }

    /** 启动 Node 引导线程 + 端口探测线程；整个进程只允许一次（Node 一个进程只能 Start 一次）。 */
    private synchronized void startPipelines(final boolean forceBuiltin) {
        if (pipelineStarted) {
            blog("startPipelines ignored: already started");
            return;
        }
        pipelineStarted = true;
        // V8/node 引导调用栈较深，显式给 8MiB 栈。
        Thread nodeThread = new Thread(null,
                () -> bootstrapAndStartNode(forceBuiltin),
                "node-bootstrap", 8L * 1024 * 1024);
        nodeThread.start();
        new Thread(this::waitForPortAndLoad, "port-waiter").start();
    }

    /** 诊断模式下手动触发 Node，用于确认是否“一启动 Node 就崩”。 */
    private void manualStartNode() {
        blog("manualStartNode from safe shell");
        if (safeActionRow != null) safeActionRow.setVisibility(View.GONE);
        if (loadingText != null) loadingText.setText("正在手动启动本地服务…");
        startPipelines(true);
    }

    /** 清掉连续崩溃计数并以普通模式重启。 */
    private void normalRestart() {
        try {
            CrashReporter.clearCrashCount(this);
            CrashReporter.markStopped(this);
        } catch (Throwable ignored) {}
        CrashReporter.restartApp(this);
    }

    /** 把 Node 的 stdout/stderr 重定向到 data/node-stdio.log；
     *  node::Start 打开脚本失败、链接/abort 等信息都会落盘（早于 JS 自身日志）。 */
    private void setupNodeLogging() {
        try {
            stdioLog = new File(dataDir, "node-stdio.log");
            CrashReporter.append(stdioLog,
                    "\n===== stdio session " + new java.util.Date() + " =====\n");
            FileOutputStream fos = new FileOutputStream(stdioLog, true);
            android.system.Os.dup2(fos.getFD(), 1);
            android.system.Os.dup2(fos.getFD(), 2);
        } catch (Throwable t) {
            CrashReporter.append(CrashReporter.javaLog(this),
                    "stdio redirect failed: " + t + "\n");
        }
    }

    /** 原生启动链路日志（不依赖 Node/JS），写入 data/bootstrap.log。 */
    private void blog(String msg) {
        try {
            CrashReporter.append(new File(dataDir, "bootstrap.log"),
                    "[" + new java.util.Date() + "] " + msg + "\n");
        } catch (Throwable ignored) {}
    }

    /** 列出 data 目录关键文件及大小，判断 JS 日志到底有没有写出来。 */
    private void listDataDir() {
        try {
            File[] fs = dataDir.listFiles();
            if (fs == null) { blog("dataDir list: null"); return; }
            StringBuilder sb = new StringBuilder("dataDir files:");
            String[] want = {"boot.log", "crash.log", "node-stdio.log", "bootstrap.log",
                    "hotupdate.log", "native-crash.log", "native-last.log", "native-summary.log"};
            for (String name : want) {
                File f = new File(dataDir, name);
                sb.append(' ').append(name).append('=');
                if (!f.exists()) sb.append("missing");
                else sb.append(f.length()).append('B');
            }
            blog(sb.toString());
        } catch (Throwable t) {
            blog("listDataDir failed: " + t);
        }
    }

    /** 记录当前加载层（已 attach）是否处于硬件加速窗口。 */
    private void logHwState(String stage) {
        try {
            boolean hv = loadingLayer != null && loadingLayer.isHardwareAccelerated();
            blog("hwState[" + stage + "] loadingLayer.isHardwareAccelerated=" + hv
                    + " sdk=" + android.os.Build.VERSION.SDK_INT
                    + " target=" + getApplicationInfo().targetSdkVersion);
        } catch (Throwable t) {
            blog("hwState failed: " + t);
        }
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

    private void bootstrapAndStartNode(final boolean safeMode) {
        try {
            appDir = HotUpdate.resolve(this, dataDir, BUILTIN_VERSION, msg ->
                    runOnUiThread(() -> {
                        if (!pageLoaded && loadingText != null && !recoveryShown) {
                            loadingText.setText(msg);
                        }
                    }), safeMode);

            File serverJs = new File(appDir, "server.js");
            blog("codeDir=" + appDir.getAbsolutePath()
                    + " serverJs=" + serverJs.getAbsolutePath()
                    + " exists=" + serverJs.exists()
                    + " length=" + serverJs.length()
                    + " canRead=" + serverJs.canRead()
                    + " DATA_DIR=" + System.getenv("DATA_DIR"));
            listDataDir();

            // v2.13.7+：APK 内置 Termux/Bionic Node，以独立子进程运行完整服务端。
            // v2.13.8 增加 --version 预检、独立 node-child.log，并在直接 exec 失败时
            // 尝试 Android linker64 显式加载，避免只拿到退出码 1 而没有链接器错误。
            File nativeDir = new File(getApplicationInfo().nativeLibraryDir);
            File nodeBin = new File(nativeDir, "libghnode.so");
            File childLog = new File(dataDir, "node-child.log");
            blog("external node bin=" + nodeBin.getAbsolutePath()
                    + " exists=" + nodeBin.exists()
                    + " canExecute=" + nodeBin.canExecute()
                    + " nativeDir=" + nativeDir.getAbsolutePath());
            if (!nodeBin.exists()) {
                throw new java.io.IOException("内置 Node 运行时缺失：" + nodeBin);
            }

            File linkDir = prepareRuntimeLinks(nativeDir);
            appendChildLog(childLog, "\n===== session " + new java.util.Date() + " =====\n");
            CmdResult directVersion = runNodeQuick(
                    Arrays.asList(nodeBin.getAbsolutePath(), "--version"),
                    nativeDir, linkDir);
            appendChildLog(childLog, "preflight exit=" + directVersion.code
                    + " timeout=" + directVersion.timeout + "\n" + directVersion.output + "\n");
            blog("node preflight code=" + directVersion.code
                    + " out=" + oneLine(directVersion.output, 500));

            List<String> serverCmd = Arrays.asList(
                    nodeBin.getAbsolutePath(), serverJs.getAbsolutePath());

            ProcessBuilder pb = new ProcessBuilder(serverCmd);
            configureNodeEnv(pb, nativeDir, linkDir);
            appendChildLog(childLog, "start cmd=" + serverCmd + "\n");
            blog("starting node direct: " + serverJs.getName());
            Process nodeProcess = pb.start();
            blog("external node process started");

            final InputStream nodeOut = nodeProcess.getInputStream();
            final Thread pump = new Thread(() -> {
                byte[] buf = new byte[8192];
                try (FileOutputStream child = new FileOutputStream(childLog, true);
                     FileOutputStream stdio = stdioLog != null
                             ? new FileOutputStream(stdioLog, true) : null) {
                    int n;
                    while ((n = nodeOut.read(buf)) >= 0) {
                        child.write(buf, 0, n);
                        child.flush();
                        if (stdio != null) {
                            stdio.write(buf, 0, n);
                            stdio.flush();
                        }
                    }
                } catch (Throwable ignored) {
                }
            }, "node-output-pump");
            pump.setDaemon(true);
            pump.start();

            int code = nodeProcess.waitFor();
            try { pump.join(800); } catch (InterruptedException ignored) {}
            String tail = readFileTail(childLog, 5000);
            blog("external node exited code=" + code + " tail=" + oneLine(tail, 1200));

            runOnUiThread(() -> showRecovery(
                    "本地 Node 进程已退出（退出码 " + code + "）。\n"
                            + "请复制诊断信息；node-child.log 会保留具体链接或脚本错误。"));
        } catch (Throwable t) {
            blog("bootstrap throw: " + android.util.Log.getStackTraceString(t));
            CrashReporter.append(CrashReporter.javaLog(this),
                    "[bootstrap] " + android.util.Log.getStackTraceString(t) + "\n");
            runOnUiThread(() -> showRecovery("启动失败：" + t
                    + "\n\n可尝试“安全模式重启”，或“复制诊断信息”反馈。"));
        }
    }

    private File prepareRuntimeLinks(File nativeDir) throws Exception {
        File linkDir = new File(getFilesDir(), "termux-libs");
        if (!linkDir.exists() && !linkDir.mkdirs()) {
            throw new java.io.IOException("无法创建运行时库链接目录：" + linkDir);
        }

        Properties props = new Properties();
        try (InputStream in = getAssets().open("termux-runtime.properties")) {
            props.load(in);
        }

        for (String originalName : props.stringPropertyNames()) {
            if ("node".equals(originalName)) continue;
            String packagedName = props.getProperty(originalName);
            File target = new File(nativeDir, packagedName);
            File link = new File(linkDir, originalName);
            String targetPath = target.getAbsolutePath();

            if (!target.exists()) {
                blog("runtime library target missing: " + targetPath);
                continue;
            }

            boolean same = false;
            boolean isSymlink = false;
            try {
                String current = android.system.Os.readlink(link.getAbsolutePath());
                isSymlink = true;
                same = targetPath.equals(current);
            } catch (Throwable ignored) {
                // 不是符号链接时 readlink 会抛异常；下面按普通文件/目录处理。
            }
            if (!same) {
                if (link.exists() || isSymlink) link.delete();
                android.system.Os.symlink(targetPath, link.getAbsolutePath());
            }
        }
        File etcDir = new File(getFilesDir(), "termux-etc");
        if (!etcDir.exists() && !etcDir.mkdirs()) {
            throw new java.io.IOException("无法创建运行时配置目录：" + etcDir);
        }
        File caFile = new File(etcDir, "cert.pem");
        try (InputStream in = getAssets().open("termux-ca-cert.pem");
             FileOutputStream out = new FileOutputStream(caFile, false)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
        } catch (Throwable t) {
            blog("extract CA bundle failed: " + t);
        }

        blog("runtime linkDir=" + linkDir.getAbsolutePath()
                + " caExists=" + caFile.exists());
        return linkDir;
    }

    private void configureNodeEnv(ProcessBuilder pb, File nativeDir, File linkDir) {
        pb.directory(dataDir);
        pb.redirectErrorStream(true);
        Map<String, String> env = pb.environment();
        env.put("DATA_DIR", dataDir.getAbsolutePath());
        env.put("PORT", String.valueOf(PORT));
        env.put("NODE_ENV", "production");
        env.put("HOME", getFilesDir().getAbsolutePath());
        env.put("TMPDIR", getCacheDir().getAbsolutePath());
        env.put("LD_LIBRARY_PATH",
                linkDir.getAbsolutePath() + File.pathSeparator + nativeDir.getAbsolutePath());
        // Termux libcrypto 默认读取 com.termux 私有目录中的 openssl.cnf；本应用无权访问，
        // 空配置可跳过该硬编码路径。CA 证书使用随包释放的 cert.pem。
        env.put("OPENSSL_CONF", "/dev/null");
        File caFile = new File(getFilesDir(), "termux-etc/cert.pem");
        if (caFile.exists() && caFile.length() > 0) {
            env.put("SSL_CERT_FILE", caFile.getAbsolutePath());
            env.put("NODE_EXTRA_CA_CERTS", caFile.getAbsolutePath());
        }
        env.put("GAMEHUB_NODE_RUNTIME", "termux-bionic-process");
    }

    private static class CmdResult {
        int code = -1;
        boolean timeout;
        String output = "";
    }

    private CmdResult runNodeQuick(List<String> cmd, File nativeDir, File linkDir) throws Exception {
        ProcessBuilder pb = new ProcessBuilder(cmd);
        configureNodeEnv(pb, nativeDir, linkDir);
        Process p = pb.start();
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        InputStream is = p.getInputStream();
        int n;
        while ((n = is.read(buf)) >= 0) {
            if (bos.size() < 20000) bos.write(buf, 0, Math.min(n, 20000 - bos.size()));
        }
        boolean finished = p.waitFor(15, TimeUnit.SECONDS);
        CmdResult r = new CmdResult();
        if (!finished) {
            p.destroyForcibly();
            r.timeout = true;
            r.code = -999;
        } else {
            r.code = p.exitValue();
        }
        r.output = bos.toString("UTF-8");
        return r;
    }

    private static void appendChildLog(File f, String text) {
        try (FileOutputStream out = new FileOutputStream(f, true)) {
            out.write(text.getBytes("UTF-8"));
        } catch (Throwable ignored) {
        }
    }

    private static String readFileTail(File f, int maxBytes) {
        try {
            long len = f.length();
            int start = (int) Math.max(0, len - maxBytes);
            try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
                raf.seek(start);
                byte[] buf = new byte[(int) Math.min(maxBytes, len - start)];
                raf.readFully(buf);
                return new String(buf, "UTF-8");
            }
        } catch (Throwable t) {
            return "(read tail failed: " + t + ")";
        }
    }

    private static String oneLine(String s, int max) {
        if (s == null) return "";
        String v = s.replace('\r', ' ').replace('\n', ' ').trim();
        return v.length() > max ? v.substring(0, max) + "…" : v;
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
        if (ready) {
            try { CrashReporter.clearCrashCount(MainActivity.this); } catch (Throwable ignored) {}
        }
        blog(ready ? "port 3000 ready; show open chooser (webview NOT auto-created)"
                   : "port wait timeout");
        runOnUiThread(() -> {
            if (recoveryShown) return; // 启动线程已报告致命错误
            if (ready) {
                logHwState("port-ready");
                if (loadingText != null) {
                    loadingText.setText("本地服务已就绪，正在进入…");
                }
                // 正常安装包直接进入内置 WebView；若 WebView 渲染进程崩溃，
                // onRenderProcessGone 会切到恢复层并提供诊断/系统浏览器兜底。
                enterBuiltin();
            } else {
                showRecovery("服务启动超时。\n可尝试“安全模式重启”，或“复制诊断信息”反馈。");
            }
        });
    }

    /** 手动进入内置 WebView；每一步落盘，定位是否崩在创建/加载。 */
    private void enterBuiltin() {
        try {
            blog("enterBuiltin clicked");
            logHwState("before-create-webview");
            if (web == null) {
                blog("before new WebView()");
                createAndAttachWebView();
                blog("after createAndAttachWebView web=" + (web != null));
            }
            // 加载层保留到 WebView onPageFinished，避免白屏或页面尚未读取时提前消失。
            pageLoaded = false;
            if (readyRow != null) readyRow.setVisibility(View.GONE);
            if (loadingLayer != null) {
                loadingLayer.setVisibility(View.VISIBLE);
                if (loadingText != null) loadingText.setText("正在读取 GameHub 页面…");
            }
            if (web != null) {
                web.setVisibility(View.INVISIBLE);
                updateAddressBar(true);
                blog("before loadUrl");
                web.loadUrl("http://127.0.0.1:" + PORT + "/");
                blog("after loadUrl returned");
            }
        } catch (Throwable t) {
            blog("enterBuiltin throw: " + android.util.Log.getStackTraceString(t));
            showRecovery("内置网页启动异常：" + t
                    + "\n\n请改用“系统浏览器打开”，并复制诊断信息反馈。");
        }
    }

    /** 用外部浏览器访问本机服务；独立进程，内置 WebView 崩溃不影响它。 */
    private void openInSystemBrowser() {
        try {
            blog("openInSystemBrowser");
            Intent i = new Intent(Intent.ACTION_VIEW,
                    Uri.parse("http://127.0.0.1:" + PORT + "/"));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            Toast.makeText(this, "已尝试用系统浏览器打开本地服务", Toast.LENGTH_SHORT).show();
        } catch (Throwable t) {
            blog("openInSystemBrowser failed: " + t);
            Toast.makeText(this, "未找到可用浏览器：" + t, Toast.LENGTH_LONG).show();
        }
    }

    /** 重新显示加载层并给出恢复操作（Node 退出/启动失败/渲染进程崩溃）。 */
    private void showRecovery(String message) {
        recoveryShown = true;
        pageLoaded = false;
        if (loadingText != null) loadingText.setText(message);
        if (recoveryRow != null) recoveryRow.setVisibility(View.VISIBLE);
        if (web != null) web.setVisibility(View.GONE);
        if (loadingLayer != null) loadingLayer.setVisibility(View.VISIBLE);
    }

    private void copyDiagnostics() {
        try {
            String text = CrashReporter.collect(this, dataDir);
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText("gamehub-diagnostics", text));
                Toast.makeText(this, "诊断信息已复制，可粘贴发给开发者", Toast.LENGTH_LONG).show();
            }
        } catch (Throwable t) {
            Toast.makeText(this, "复制失败：" + t, Toast.LENGTH_LONG).show();
        }
    }

    private void safeRestart() {
        try {
            CrashReporter.requestSafeMode(this);
            Toast.makeText(this, "正在以安全模式重启…", Toast.LENGTH_SHORT).show();
        } catch (Throwable ignored) {}
        CrashReporter.restartApp(this);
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

        // 内容层：加载遮罩；WebView 延迟到本地端口就绪后再创建。
        FrameLayout content = new FrameLayout(this);
        contentHolder = content;

        loadingLayer = new FrameLayout(this);
        loadingLayer.setBackgroundColor(0xFF0F1220);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        int boxPad = dp(28);
        box.setPadding(boxPad, boxPad, boxPad, boxPad);

        // 诊断版不使用不确定进度条动画：持续重绘会干扰图形崩溃二分，仅保留静态文本。
        TextView brand = new TextView(this);
        brand.setText("GameHub");
        brand.setTextColor(0xFFE6E9FF);
        brand.setTextSize(22f);
        brand.setPadding(0, 0, 0, dp(14));
        box.addView(brand);

        loadingText = new TextView(this);
        loadingText.setText("正在启动 GameHub 本地服务…\n首次启动可能需要十几秒");
        loadingText.setTextColor(0xFFC6CBE8);
        loadingText.setTextSize(13f);
        loadingText.setGravity(Gravity.CENTER);

        ScrollView textScroll = new ScrollView(this);
        textScroll.setFillViewport(true);
        LinearLayout.LayoutParams tsLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tsLp.bottomMargin = dp(14);
        textScroll.addView(loadingText);
        box.addView(textScroll, tsLp);

        // 异常恢复按钮（默认隐藏）
        recoveryRow = new LinearLayout(this);
        recoveryRow.setOrientation(LinearLayout.HORIZONTAL);
        recoveryRow.setGravity(Gravity.CENTER);
        Button copyBtn = new Button(this);
        copyBtn.setText("复制诊断信息");
        copyBtn.setTextSize(12f);
        copyBtn.setOnClickListener(v -> copyDiagnostics());
        Button safeBtn = new Button(this);
        safeBtn.setText("安全模式重启");
        safeBtn.setTextSize(12f);
        Button browserBtn = new Button(this);
        browserBtn.setText("系统浏览器");
        browserBtn.setTextSize(12f);
        LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bLp.setMargins(dp(8), 0, dp(8), 0);
        recoveryRow.addView(copyBtn, bLp);
        recoveryRow.addView(browserBtn, bLp);
        recoveryRow.addView(safeBtn, bLp);
        safeBtn.setOnClickListener(v -> safeRestart());
        browserBtn.setOnClickListener(v -> openInSystemBrowser());
        recoveryRow.setVisibility(View.GONE);
        box.addView(recoveryRow);

        // 服务就绪后的“打开方式”行（默认隐藏）：内置 WebView / 系统浏览器。
        readyRow = new LinearLayout(this);
        readyRow.setOrientation(LinearLayout.HORIZONTAL);
        readyRow.setGravity(Gravity.CENTER);
        Button enterBtn = new Button(this);
        enterBtn.setText("进入应用");
        enterBtn.setTextSize(12f);
        enterBtn.setOnClickListener(v -> enterBuiltin());
        Button externalBtn = new Button(this);
        externalBtn.setText("用系统浏览器打开");
        externalBtn.setTextSize(12f);
        LinearLayout.LayoutParams eLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        eLp.setMargins(dp(8), 0, dp(8), 0);
        readyRow.addView(enterBtn, eLp);
        readyRow.addView(externalBtn, eLp);
        externalBtn.setOnClickListener(v -> openInSystemBrowser());
        readyRow.setVisibility(View.GONE);
        box.addView(readyRow);

        // 诊断模式操作行（默认隐藏）：手动启动 Node / 清计数正常重启。
        safeActionRow = new LinearLayout(this);
        safeActionRow.setOrientation(LinearLayout.HORIZONTAL);
        safeActionRow.setGravity(Gravity.CENTER);
        Button manualNodeBtn = new Button(this);
        manualNodeBtn.setText("手动启动本地服务");
        manualNodeBtn.setTextSize(12f);
        manualNodeBtn.setOnClickListener(v -> manualStartNode());
        Button normalRestartBtn = new Button(this);
        normalRestartBtn.setText("正常模式重启");
        normalRestartBtn.setTextSize(12f);
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        sLp.setMargins(dp(8), 0, dp(8), 0);
        safeActionRow.addView(manualNodeBtn, sLp);
        safeActionRow.addView(normalRestartBtn, sLp);
        normalRestartBtn.setOnClickListener(v -> normalRestart());
        safeActionRow.setVisibility(View.GONE);
        box.addView(safeActionRow);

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

    /** 端口就绪后才创建并挂载 WebView：避开 Node 引导与 Chromium 初始化在同进程叠加。 */
    private void createAndAttachWebView() {
        if (contentHolder == null || web != null) return;
        web = new WebView(this);
        web.setVisibility(View.GONE);
        // 宿主窗口已关闭硬件加速；显式软件层，避免部分 ROM 仍给 WebView 挂硬件层。
        try { web.setLayerType(View.LAYER_TYPE_SOFTWARE, null); } catch (Throwable ignored) {}
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setAllowContentAccess(true);
        // GameHub 前端按桌面宽度设计；手机 WebView 整体缩小预览，避免触发长滚动移动布局。
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        WebView.setWebContentsDebuggingEnabled(true);
        web.addJavascriptInterface(new Object() {
            @android.webkit.JavascriptInterface
            public boolean hasCameraPermission() {
                return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
            }

            @android.webkit.JavascriptInterface
            public void requestCameraPermission() {
                runOnUiThread(() -> requestNativeCameraPermission());
            }

            @android.webkit.JavascriptInterface
            public void openAppSettings() {
                runOnUiThread(() -> {
                    try {
                        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                        intent.setData(Uri.fromParts("package", getPackageName(), null));
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                    } catch (Exception e) {
                        Toast.makeText(MainActivity.this, "无法打开系统应用设置", Toast.LENGTH_SHORT).show();
                    }
                });
            }
        }, "GameHubNative");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                blog("webview onPageFinished url=" + url);
                pageLoaded = true;
                if (web != null) web.setVisibility(View.VISIBLE);
                if (loadingLayer != null) loadingLayer.setVisibility(View.GONE);
                super.onPageFinished(view, url);
            }

            @Override
            public void onReceivedError(WebView view, int errorCode,
                                        String description, String failingUrl) {
                blog("webview onReceivedError code=" + errorCode
                        + " desc=" + description + " url=" + failingUrl);
                super.onReceivedError(view, errorCode, description, failingUrl);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // Android 8+：网页渲染进程崩溃/被系统回收时，默认会直接让整个 App 闪退。
                boolean crashed = false;
                try { crashed = detail != null && detail.didCrash(); } catch (Throwable ignored) {}
                CrashReporter.append(CrashReporter.javaLog(MainActivity.this),
                        "[webview] render process gone, didCrash=" + crashed + "\n");
                final String goneMsg = "网页渲染进程" + (crashed ? "崩溃" : "被系统回收")
                        + "。\n这通常与覆盖安装后的缓存或显存占用有关，"
                        + "建议点“安全模式重启”；也可复制诊断信息反馈。";
                runOnUiThread(() -> {
                    try {
                        if (web != null) {
                            ((ViewGroup) web.getParent()).removeView(web);
                            web.destroy();
                        }
                    } catch (Throwable ignored) {}
                    web = null;
                    showRecovery(goneMsg);
                });
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    boolean cameraRequest = false;
                    for (String resource : request.getResources()) {
                        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) cameraRequest = true;
                    }
                    if (!cameraRequest) {
                        request.deny();
                        return;
                    }
                    if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                    } else {
                        if (pendingWebPermission != null) pendingWebPermission.deny();
                        pendingWebPermission = request;
                        requestNativeCameraPermission();
                    }
                });
            }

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
        contentHolder.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void updateAddressBar(boolean running) {
        if (statusText == null) return;
        statusText.setText(running ? "GameHub 本地服务" : "GameHub");
    }

    private void requestNativeCameraPermission() {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            notifyCameraPermissionResult(true);
            return;
        }
        if (cameraPermissionRequestInFlight) return;
        cameraPermissionRequestInFlight = true;
        requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_WEB_CAMERA);
    }

    private void notifyCameraPermissionResult(boolean granted) {
        if (web == null) return;
        final String js = "window.__gamehubCameraResult && window.__gamehubCameraResult(" + granted + ");";
        web.post(() -> {
            if (web != null) web.evaluateJavascript(js, null);
        });
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_WEB_CAMERA) {
            cameraPermissionRequestInFlight = false;
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (pendingWebPermission != null) {
                if (granted) {
                    pendingWebPermission.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    pendingWebPermission.deny();
                    Toast.makeText(this, "未授予相机权限，可在系统设置中开启，或改用图片识别二维码", Toast.LENGTH_SHORT).show();
                }
                pendingWebPermission = null;
            }
            notifyCameraPermissionResult(granted);
        }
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
        CrashReporter.markStopped(this);
        if (web != null) {
            try {
                ((ViewGroup) web.getParent()).removeView(web);
                web.destroy();
            } catch (Throwable ignored) {}
            web = null;
        }
        super.onDestroy();
    }
}
