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
import java.util.Date;
import java.util.Locale;

/**
 * 轻量崩溃/诊断记录：
 * - Java 未捕获异常写入 files/crash-java.log；
 * - running.flag 用于判断上一次是否异常死亡（native 崩溃/被系统杀掉时 onDestroy 不会清）；
 * - 汇总 Java 堆栈、server.js 的 crash.log / boot.log 尾部，供“复制诊断信息”直接贴给开发者。
 *
 * 不申请任何权限；外部目录优先使用 getExternalFilesDir，用户也可用文件管理器取到。
 */
final class CrashReporter {

    private static final String JAVA_LOG = "crash-java.log";
    private static final String RUN_FLAG = "running.flag";
    private static final String SAFE_FLAG = "safe-mode.flag";
    private static final int TAIL_BYTES = 16_000;

    private CrashReporter() {}

    private static String now() {
        return new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS", Locale.US).format(new Date());
    }

    static File filesDir(Context c) {
        return c.getFilesDir();
    }

    static File externalDir(Context c) {
        File ext = c.getExternalFilesDir(null);
        return ext != null ? ext : c.getFilesDir();
    }

    static File javaLog(Context c) {
        return new File(c.getFilesDir(), JAVA_LOG);
    }

    private static File runFlag(Context c) {
        return new File(c.getFilesDir(), RUN_FLAG);
    }

    private static File safeFlag(Context c) {
        return new File(c.getFilesDir(), SAFE_FLAG);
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

    /** 安装全局 Java 异常记录；记录后仍交给系统默认处理器（保留“停止运行”弹窗）。 */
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

    /** 进程启动时打上运行标记；正常 onDestroy 清除。下次启动若仍在，说明上次异常死亡。 */
    static void markRunning(Context c) {
        writeText(runFlag(c), now());
        append(javaLog(c), "\n[" + now() + "] === process start ===\n");
    }

    static void markStopped(Context c) {
        try { runFlag(c).delete(); } catch (Throwable ignored) {}
    }

    static boolean wasAbnormalExit(Context c) {
        try { return runFlag(c).exists(); } catch (Throwable e) { return false; }
    }

    static boolean consumeSafeMode(Context c) {
        File f = safeFlag(c);
        boolean exists = f.exists();
        if (exists) {
            try { f.delete(); } catch (Throwable ignored) {}
        }
        return exists;
    }

    static void requestSafeMode(Context c) {
        writeText(safeFlag(c), now());
    }

    /** 重新拉起启动 Activity 并结束当前进程（Node 一个进程只能启动一次，不能在进程内软重启）。 */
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

    static String tail(File f) {
        if (f == null || !f.exists()) return "(无)";
        RandomAccessFile raf = null;
        try {
            raf = new RandomAccessFile(f, "r");
            long len = raf.length();
            long start = Math.max(0, len - TAIL_BYTES);
            raf.seek(start);
            int count = (int) (len - start);
            byte[] buf = new byte[count];
            raf.readFully(buf);
            String s = new String(buf, "UTF-8");
            return start > 0 ? "…(仅尾部)…\n" + s : s;
        } catch (Throwable e) {
            return "(读取失败: " + e + ")";
        } finally {
            if (raf != null) try { raf.close(); } catch (Exception ignored) {}
        }
    }

    private static String versionInfo(Context c) {
        String vn = "?";
        int vc = -1;
        try {
            vn = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
            vc = c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionCode;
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
        return "GameHub " + vn + " (code " + vc + ")\n"
                + "设备: " + Build.MANUFACTURER + " " + Build.MODEL
                + " / Android " + Build.VERSION.RELEASE + " (api " + Build.VERSION.SDK_INT + ")\n"
                + "ABI: " + abis + "\n";
    }

    /** 汇总所有诊断文本，供复制后发给开发者。 */
    static String collect(Context c, File dataDir) {
        StringBuilder sb = new StringBuilder();
        sb.append("===== GameHub 诊断信息 =====\n");
        sb.append("时间: ").append(now()).append("\n");
        sb.append(versionInfo(c));

        File current = new File(c.getFilesDir(), "apps/current");
        try {
            if (current.exists()) {
                FileInputStream fis = new FileInputStream(current);
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[256];
                int n;
                while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
                fis.close();
                sb.append("热更 current: ").append(
                        new String(bos.toByteArray(), "UTF-8").trim()).append("\n");
            }
        } catch (Throwable ignored) {}

        sb.append("\n----- Java 崩溃日志 -----\n");
        sb.append(tail(javaLog(c)));

        if (dataDir != null) {
            sb.append("\n----- server crash.log -----\n");
            sb.append(tail(new File(dataDir, "crash.log")));
            sb.append("\n----- server boot.log -----\n");
            sb.append(tail(new File(dataDir, "boot.log")));
            sb.append("\n----- hotupdate.log -----\n");
            sb.append(tail(new File(dataDir, "hotupdate.log")));
            sb.append("\n----- bootstrap.log -----\n");
            sb.append(tail(new File(dataDir, "bootstrap.log")));
            sb.append("\n----- node-stdio.log -----\n");
            sb.append(tail(new File(dataDir, "node-stdio.log")));
            sb.append("\n----- native-crash.log -----\n");
            sb.append(tail(new File(dataDir, "native-crash.log")));
        }
        sb.append("\n===========================\n");
        return sb.toString();
    }
}
