package com.tot.gamehub;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.RandomAccessFile;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 轻量崩溃/诊断记录。
 *
 * 诊断文本做了压缩：各日志只取尾部若干行、折叠/去重重复帧、过滤已知 WebView 噪音，
 * 并对总长度封顶，避免复制后超出聊天输入框/剪贴板上限。
 */
final class CrashReporter {

    private static final String JAVA_LOG = "crash-java.log";
    private static final String RUN_FLAG = "running.flag";
    private static final String SAFE_FLAG = "safe-mode.flag";
    private static final String CRASH_COUNT = "crash-count";

    // 单段与总文本的字符预算（按 char 计，中文也只算 1）。
    private static final int LINE_MAX = 220;
    private static final int SECTION_MAX = 1100;
    private static final int TOTAL_MAX = 8000;

    private CrashReporter() {}

    private static String now() {
        return new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS", Locale.US).format(new Date());
    }

    static File javaLog(Context c) {
        return new File(c.getFilesDir(), JAVA_LOG);
    }

    static synchronized void append(File f, String text) {
        FileOutputStream fos = null;
        try {
            File p = f.getParentFile();
            if (p != null) p.mkdirs();
            fos = new FileOutputStream(f, true);
            fos.write(text.getBytes("UTF-8"));
        } catch (Throwable ignored) {
        } finally {
            if (fos != null) try { fos.close(); } catch (Exception ignored) {}
        }
    }

    private static void writeText(File f, String text) {
        FileOutputStream fos = null;
        try {
            File p = f.getParentFile();
            if (p != null) p.mkdirs();
            fos = new FileOutputStream(f, false);
            fos.write(text.getBytes("UTF-8"));
        } catch (Throwable ignored) {
        } finally {
            if (fos != null) try { fos.close(); } catch (Exception ignored) {}
        }
    }

    /** 安装全局 Java 异常记录；记录后仍交给系统默认处理器。 */
    static void install(final Context c) {
        try {
            final Thread.UncaughtExceptionHandler previous =
                    Thread.getDefaultUncaughtExceptionHandler();
            Thread.setDefaultUncaughtExceptionHandler((thread, ex) -> {
                try {
                    append(javaLog(c.getApplicationContext()),
                            "[" + now() + "] FATAL thread=" + thread.getName() + "\n"
                                    + Log.getStackTraceString(ex) + "\n");
                } catch (Throwable ignored) {}
                if (previous != null) {
                    previous.uncaughtException(thread, ex);
                }
            });
        } catch (Throwable ignored) {}
    }

    static void markRunning(Context c) {
        writeText(new File(c.getFilesDir(), RUN_FLAG), now());
        append(javaLog(c), "\n[" + now() + "] === process start ===\n");
    }

    static void markStopped(Context c) {
        try { new File(c.getFilesDir(), RUN_FLAG).delete(); } catch (Throwable ignored) {}
    }

    static boolean wasAbnormalExit(Context c) {
        try { return new File(c.getFilesDir(), RUN_FLAG).exists(); } catch (Throwable e) { return false; }
    }

    static boolean consumeSafeMode(Context c) {
        File f = new File(c.getFilesDir(), SAFE_FLAG);
        boolean exists = f.exists();
        if (exists) {
            try { f.delete(); } catch (Throwable ignored) {}
        }
        return exists;
    }

    static void requestSafeMode(Context c) {
        writeText(new File(c.getFilesDir(), SAFE_FLAG), now());
    }

    /** 连续异常退出计数：每次残留 running.flag（非正常 onDestroy）时 +1。 */
    static int bumpCrashCount(Context c) {
        try {
            File f = new File(c.getFilesDir(), CRASH_COUNT);
            int n = 0;
            if (f.exists()) {
                byte[] b = new byte[32];
                try (FileInputStream fis = new FileInputStream(f)) {
                    int r = fis.read(b);
                    if (r > 0) n = Integer.parseInt(new String(b, 0, r, "UTF-8").trim());
                }
            }
            n++;
            writeText(f, String.valueOf(n));
            return n;
        } catch (Throwable e) {
            return 1;
        }
    }

    static void clearCrashCount(Context c) {
        writeText(new File(c.getFilesDir(), CRASH_COUNT), "0");
    }

    /** 重新拉起启动 Activity 并结束当前进程（Node 一个进程只能启动一次）。 */
    static void restartApp(Context c) {
        try {
            android.content.Intent i = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
            if (i != null) {
                i.addFlags(android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP
                        | android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(i);
            }
        } catch (Throwable ignored) {}
        android.os.Process.killProcess(android.os.Process.myPid());
        System.exit(0);
    }

    // ---------- 日志读取与压缩 ----------

    /** 读取文件末尾最多 maxBytes 字节；文件不存在返回 null。 */
    private static String readTail(File f, int maxBytes) {
        if (f == null || !f.exists() || f.length() == 0) return null;
        RandomAccessFile raf = null;
        try {
            raf = new RandomAccessFile(f, "r");
            long len = raf.length();
            long start = Math.max(0, len - maxBytes);
            raf.seek(start);
            int count = (int) (len - start);
            byte[] buf = new byte[count];
            raf.readFully(buf);
            String s = new String(buf, "UTF-8");
            return start > 0 ? "…(更早内容已省略)…\n" + s : s;
        } catch (Throwable e) {
            return "(读取失败: " + e + ")";
        } finally {
            if (raf != null) try { raf.close(); } catch (Exception ignored) {}
        }
    }

    private static List<String> lastLines(String text, int maxLines) {
        List<String> out = new ArrayList<>();
        if (text == null) return out;
        String[] arr = text.split("\n", -1);
        int begin = Math.max(0, arr.length - maxLines);
        for (int i = begin; i < arr.length; i++) {
            String l = arr[i].trim();
            if (!l.isEmpty()) out.add(l);
        }
        return out;
    }

    private static String clipLine(String l) {
        if (l == null) return "";
        return l.length() > LINE_MAX ? l.substring(0, LINE_MAX) + "…" : l;
    }

    private static String cap(StringBuilder sb, int maxChars) {
        if (sb.length() > maxChars) {
            return sb.substring(0, maxChars) + "\n…(本段已截断)…\n";
        }
        return sb.toString();
    }

    /** 时间线类日志超长时保留“最新”的尾部，而不是开头。 */
    private static String capTail(StringBuilder sb, int maxChars) {
        if (sb.length() > maxChars) {
            int start = sb.length() - maxChars;
            // 尽量从整行边界开始，避免截出半行。
            int nl = sb.indexOf("\n", start);
            if (nl >= 0 && nl < start + 200) start = nl + 1;
            return "…(更早内容已截断)…\n" + sb.substring(start);
        }
        return sb.toString();
    }

    /** 时间线类日志（Java/hotupdate/bootstrap）：只留最后 N 行。 */
    private static String compactTimeline(File f, int maxLines, int maxChars) {
        String raw = readTail(f, 32000);
        if (raw == null) return "(无)\n";
        List<String> lines = lastLines(raw, maxLines);
        StringBuilder sb = new StringBuilder();
        for (String l : lines) sb.append(clipLine(l)).append('\n');
        if (sb.length() == 0) return "(无)\n";
        return capTail(sb, maxChars);
    }

    /** 最近一次 native 崩溃：保留线程头与最顶部的 abort/锁帧（崩溃入口）。 */
    private static String compactLastNative(File f) {
        String raw = readTail(f, 12000);
        if (raw == null) return "(无)\n";
        String[] arr = raw.split("\n", -1);
        StringBuilder sb = new StringBuilder();
        int n = 0;
        for (String l0 : arr) {
            String l = l0.trim();
            if (l.isEmpty()) continue;
            sb.append(clipLine(l)).append('\n');
            if (++n >= 16) break;
        }
        if (sb.length() == 0) return "(无)\n";
        return cap(sb, 1500);
    }

    /** 崩溃线程摘要（native handler 单独写的一行），极短、优先展示。 */
    private static String compactSummary(File f) {
        String raw = readTail(f, 1024);
        if (raw == null) return "(无)\n";
        List<String> lines = lastLines(raw, 3);
        StringBuilder sb = new StringBuilder();
        for (String l : lines) sb.append(clipLine(l)).append('\n');
        return sb.length() == 0 ? "(无)\n" : cap(sb, 500);
    }

    /** server crash/boot：最后若干行。 */
    private static String compactServerLog(File f) {
        return compactTimeline(f, 8, 600);
    }

    private static boolean isWebViewNoise(String l) {
        return l.startsWith("[INFO:crashpad")
                || l.startsWith("[INFO:dns_session")
                || l.startsWith("[INFO:parse_config")
                || l.startsWith("[INFO:aw_ssl")
                || l.startsWith("[INFO:hw_plugin")
                || l.startsWith("[ERROR:simple_file_enumerator")
                || l.startsWith("[ERROR:simple_index_file");
    }

    private static boolean isImportant(String l) {
        return l.contains("FORTIFY") || l.contains("signal ") || l.contains("SIG")
                || l.contains("FATAL") || l.contains("Exception") || l.contains("Error:")
                || l.contains("abort") || l.contains("node:") || l.contains("at ");
    }

    /** Node stdio：丢弃已知 WebView 噪音，保留关键/错误行与最后若干行。 */
    private static String compactStdio(File f) {
        String raw = readTail(f, 30000);
        if (raw == null) return "(无)\n";
        List<String> all = lastLines(raw, 400);
        List<String> kept = new ArrayList<>();
        for (String l : all) {
            if (!isWebViewNoise(l) || isImportant(l)) kept.add(l);
        }
        if (kept.isEmpty()) kept = lastLines(raw, 8);
        int from = Math.max(0, kept.size() - 24);
        StringBuilder sb = new StringBuilder();
        for (int i = from; i < kept.size(); i++) sb.append(clipLine(kept.get(i))).append('\n');
        if (sb.length() == 0) return "(无)\n";
        return cap(sb, SECTION_MAX);
    }

    /** 从一帧 native 回溯提取“库 + 文件偏移”作为去重键。 */
    private static String frameKey(String line) {
        String lib = "?";
        int bang = line.indexOf('!');
        if (bang > 0) {
            int slash = line.lastIndexOf('/', bang);
            lib = line.substring(slash + 1, bang);
        }
        String off = "";
        int oi = line.indexOf("fileoff=");
        if (oi >= 0) {
            int end = line.indexOf(' ', oi);
            off = end > oi ? line.substring(oi, end) : line.substring(oi);
        }
        return lib + "|" + off;
    }

    /** native 回溯：HWUI 递归会重复同一批帧，按 库+偏移 去重并标注次数。 */
    private static String compactNative(File f) {
        String raw = readTail(f, 40000);
        if (raw == null) return "(无)\n";
        String[] lines = raw.split("\n", -1);

        // key -> 次数；sample 保留首次样例行与出现顺序。
        LinkedHashMap<String, int[]> counts = new LinkedHashMap<>();
        LinkedHashMap<String, String> sample = new LinkedHashMap<>();
        String lastBanner = "";
        for (String original : lines) {
            String l = original.trim();
            if (l.isEmpty()) continue;
            if (l.startsWith("=====")) { lastBanner = l; continue; }
            String key = l.startsWith("#") ? frameKey(l) : ("msg|" + clipLine(l));
            int[] n = counts.get(key);
            if (n == null) {
                counts.put(key, new int[]{1});
                sample.put(key, clipLine(l));
            } else {
                n[0]++;
            }
        }

        StringBuilder sb = new StringBuilder();
        if (!lastBanner.isEmpty()) sb.append(lastBanner).append('\n');
        int shown = 0;
        int hiddenKinds = 0;
        for (Map.Entry<String, int[]> e : counts.entrySet()) {
            if (shown >= 24) { hiddenKinds++; continue; }
            int n = e.getValue()[0];
            sb.append(sample.get(e.getKey()));
            if (n > 1) sb.append("  (×").append(n).append(")");
            sb.append('\n');
            shown++;
        }
        if (hiddenKinds > 0) sb.append("…另有 ").append(hiddenKinds).append(" 类帧未列出\n");
        if (sb.length() == 0) return "(无)\n";
        return cap(sb, SECTION_MAX);
    }

    private static String versionInfo(Context c) {
        String vn = "?";
        int vc = -1;
        int target = -1;
        try {
            vn = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
            vc = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionCode;
            target = c.getApplicationInfo().targetSdkVersion;
        } catch (Throwable ignored) {}
        StringBuilder abis = new StringBuilder();
        try {
            String[] arr = Build.SUPPORTED_ABIS;
            if (arr != null) {
                for (int i = 0; i < arr.length; i++) {
                    if (i > 0) abis.append(",");
                    abis.append(arr[i]);
                }
            }
        } catch (Throwable ignored) {}
        return "GameHub " + vn + " (code " + vc + ", targetSdk " + target + ")\n"
                + "设备: " + Build.MANUFACTURER + " " + Build.MODEL
                + " / Android " + Build.VERSION.RELEASE + " (api " + Build.VERSION.SDK_INT + ")\n"
                + "ABI: " + abis + "\n";
    }

    private static String readCurrentVersion(Context c) {
        try {
            File current = new File(c.getFilesDir(), "apps/current");
            if (!current.exists()) return null;
            FileInputStream fis = new FileInputStream(current);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[256];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            fis.close();
            return new String(bos.toByteArray(), "UTF-8").trim();
        } catch (Throwable ignored) {
            return null;
        }
    }

    /** 汇总压缩后的诊断文本。 */
    static String collect(Context c, File dataDir) {
        StringBuilder sb = new StringBuilder(TOTAL_MAX + 200);
        sb.append("===== GameHub 诊断（精简） =====\n");
        sb.append("时间: ").append(now()).append("\n");
        sb.append(versionInfo(c));
        String cur = readCurrentVersion(c);
        if (cur != null && !cur.isEmpty()) sb.append("热更 current: ").append(cur).append("\n");

        sb.append("\n-- Java(末8行) --\n").append(compactTimeline(javaLog(c), 8, 800));

        if (dataDir != null) {
            sb.append("\n-- server crash --\n").append(compactServerLog(new File(dataDir, "crash.log")));
            sb.append("\n-- server boot --\n").append(compactServerLog(new File(dataDir, "boot.log")));
            sb.append("\n-- hotupdate(末10行) --\n").append(compactTimeline(new File(dataDir, "hotupdate.log"), 10, 700));
            sb.append("\n-- bootstrap(末24行) --\n").append(compactTimeline(new File(dataDir, "bootstrap.log"), 24, 1900));
            sb.append("\n-- native-thread --\n").append(compactSummary(new File(dataDir, "native-summary.log")));
            sb.append("\n-- native-last(顶部帧) --\n").append(compactLastNative(new File(dataDir, "native-last.log")));
            sb.append("\n-- node-child(末40行) --\n").append(compactTimeline(new File(dataDir, "node-child.log"), 40, 2600));
            sb.append("\n-- node-stdio(关键行) --\n").append(compactStdio(new File(dataDir, "node-stdio.log")));
            sb.append("\n-- native-crash(历史去重) --\n").append(compactNative(new File(dataDir, "native-crash.log")));
        }

        sb.append("===========================\n");
        if (sb.length() > TOTAL_MAX) {
            return sb.substring(0, TOTAL_MAX) + "\n…(总长度超限已截断)…\n===========================\n";
        }
        return sb.toString();
    }
}
