package com.tot.gamehub;

import android.content.Context;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Iterator;

/**
 * 热更新：启动 Node 前选择代码目录。
 *
 * 目录结构（files/apps/）：
 *   current                内容为当前版本目录名
 *   <version>/server.js    某个版本的完整代码（内置或远程下载）
 *   <version>.tmp/         下载解压临时目录，成功后 rename
 *
 * 更新协议（静态 JSON，可放在 Gitee raw / 任意静态空间）：
 *   version.json: { "version": "x.y.z", "package": "gamehub-package.json",
 *                   "sha256": "<package 文件 sha256>", "notes": "..." }
 *   package.json: { "version": "x.y.z",
 *                   "files": { "相对路径": "<base64>", ... } }
 *
 * 任何网络/校验/解压失败都静默回退到当前可用版本，绝不阻塞启动。
 * 更新源可用 data/update-url.txt 覆盖（第一行 URL），否则用 DEFAULT_URL。
 */
public final class HotUpdate {

    public static final String DEFAULT_MANIFEST_URL =
            "https://gitee.com/tot130/oh/raw/main/mobile-update/version.json";

    private HotUpdate() {}

    public interface Logger { void log(String msg); }

    public static File resolve(Context ctx, File dataDir, String builtinVersion, Logger logger) {
        File appsRoot = new File(ctx.getFilesDir(), "apps");
        if (!appsRoot.exists()) appsRoot.mkdirs();
        File currentFile = new File(appsRoot, "current");

        File codeDir = readCurrent(appsRoot, currentFile);
        if (codeDir == null) {
            File builtin = new File(appsRoot, safeName(builtinVersion));
            try {
                if (!new File(builtin, "server.js").exists()) {
                    Util.deleteRecursively(builtin);
                    Util.copyAssetTree(ctx.getAssets(), "nodejs-project", builtin);
                }
                writeCurrent(currentFile, builtin.getName());
                codeDir = builtin;
            } catch (Exception e) {
                // 释放失败时仍返回该目录，交给 Node 启动报错并显示
                return builtin;
            }
        }

        try {
            String manifestUrl = manifestUrl(dataDir);
            byte[] manifestBytes = httpGet(manifestUrl, 5000, 8000);
            JSONObject manifest = new JSONObject(new String(manifestBytes, "UTF-8"));
            String remoteVer = manifest.optString("version", "").trim();
            String currentVer = codeDir.getName();

            if (remoteVer.isEmpty() || compareVersion(remoteVer, currentVer) <= 0) {
                return codeDir;
            }
            if (logger != null) logger.log("发现新版本 " + remoteVer + "，正在更新…");

            String pkgName = manifest.optString("package", "gamehub-package.json");
            String pkgUrl = resolveUrl(manifestUrl, pkgName);
            byte[] pkgBytes = httpGet(pkgUrl, 8000, 25000);

            String expectSha = manifest.optString("sha256", "").trim();
            if (!expectSha.isEmpty()) {
                String actualSha = sha256Hex(pkgBytes);
                if (!expectSha.equalsIgnoreCase(actualSha)) {
                    throw new Exception("更新包校验失败");
                }
            }

            JSONObject pkgJson = new JSONObject(new String(pkgBytes, "UTF-8"));
            JSONObject files = pkgJson.getJSONObject("files");

            File tmp = new File(appsRoot, safeName(remoteVer) + ".tmp");
            File next = new File(appsRoot, safeName(remoteVer));
            Util.deleteRecursively(tmp);
            tmp.mkdirs();

            Iterator<String> keys = files.keys();
            while (keys.hasNext()) {
                String rel = keys.next();
                if (rel == null || rel.contains("..") || rel.startsWith("/")) continue;
                byte[] data = android.util.Base64.decode(
                        files.getString(rel), android.util.Base64.DEFAULT);
                File out = new File(tmp, rel);
                if (!out.getCanonicalPath().startsWith(tmp.getCanonicalPath() + File.separator)
                        && !out.getCanonicalPath().equals(tmp.getCanonicalPath())) {
                    continue; // 防路径穿越
                }
                File parent = out.getParentFile();
                if (parent != null) parent.mkdirs();
                FileOutputStream fos = new FileOutputStream(out);
                try { fos.write(data); } finally { fos.close(); }
            }

            if (!new File(tmp, "server.js").exists()) {
                throw new Exception("更新包缺少 server.js");
            }

            Util.deleteRecursively(next);
            if (!tmp.renameTo(next)) {
                throw new Exception("无法切换到新版本目录");
            }
            writeCurrent(currentFile, next.getName());
            codeDir = next;
            if (logger != null) logger.log("已更新到 " + remoteVer + "，正在启动…");
        } catch (Throwable t) {
            // 无网 / 超时 / 校验失败 / 解析失败：继续使用当前 codeDir
            if (logger != null) logger.log("更新检查未完成，使用当前版本启动。");
        }
        return codeDir;
    }

    private static String manifestUrl(File dataDir) {
        try {
            File f = new File(dataDir, "update-url.txt");
            if (f.exists()) {
                FileInputStream fis = new FileInputStream(f);
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[1024];
                int n;
                while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
                fis.close();
                String url = new String(bos.toByteArray(), "UTF-8").trim();
                if (!url.isEmpty()) return url;
            }
        } catch (Exception ignore) {}
        String env = System.getenv("GAMEHUB_UPDATE_URL");
        if (env != null && !env.trim().isEmpty()) return env.trim();
        return DEFAULT_MANIFEST_URL;
    }

    private static File readCurrent(File appsRoot, File currentFile) {
        try {
            if (!currentFile.exists()) return null;
            FileInputStream fis = new FileInputStream(currentFile);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[256];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            fis.close();
            String name = new String(bos.toByteArray(), "UTF-8").trim();
            if (name.isEmpty() || name.contains("..") || name.contains("/") || name.contains("\\")) {
                return null;
            }
            File dir = new File(appsRoot, name);
            if (new File(dir, "server.js").exists()) return dir;
        } catch (Exception ignore) {}
        return null;
    }

    private static void writeCurrent(File currentFile, String versionDirName) {
        try {
            FileOutputStream fos = new FileOutputStream(currentFile);
            fos.write(versionDirName.getBytes("UTF-8"));
            fos.close();
        } catch (Exception ignore) {}
    }

    private static String safeName(String v) {
        return v.replaceAll("[^0-9A-Za-z._-]", "_");
    }

    /** 按数字/字母段比较版本号；返回 >0 表示 a 更新。 */
    public static int compareVersion(String a, String b) {
        String[] pa = a.split("[^0-9A-Za-z]+");
        String[] pb = b.split("[^0-9A-Za-z]+");
        int len = Math.max(pa.length, pb.length);
        for (int i = 0; i < len; i++) {
            String x = i < pa.length && !pa[i].isEmpty() ? pa[i] : "0";
            String y = i < pb.length && !pb[i].isEmpty() ? pb[i] : "0";
            try {
                BigInteger bx = new BigInteger(x.replaceFirst("^0+(?=\\d)", ""));
                BigInteger by = new BigInteger(y.replaceFirst("^0+(?=\\d)", ""));
                int c = bx.compareTo(by);
                if (c != 0) return c;
            } catch (NumberFormatException e) {
                int c = x.compareTo(y);
                if (c != 0) return c;
            }
        }
        return 0;
    }

    private static String resolveUrl(String base, String ref) throws Exception {
        if (ref.startsWith("http://") || ref.startsWith("https://")) return ref;
        return new URL(new URL(base), ref).toString();
    }

    private static byte[] httpGet(String urlStr, int connectTimeout, int readTimeout) throws Exception {
        URL url = new URL(urlStr);
        for (int hop = 0; hop < 4; hop++) {
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(connectTimeout);
            conn.setReadTimeout(readTimeout);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("User-Agent", "GameHub-Updater/1.0");
            int code = conn.getResponseCode();
            if (code >= 300 && code < 400) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null) throw new Exception("重定向缺少 Location");
                url = new URL(url, loc);
                continue;
            }
            if (code != 200) throw new Exception("HTTP " + code);
            InputStream is = conn.getInputStream();
            try {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
                return bos.toByteArray();
            } finally {
                is.close();
                conn.disconnect();
            }
        }
        throw new Exception("重定向次数过多");
    }

    private static String sha256Hex(byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] digest = md.digest(data);
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) sb.append(Character.forDigit((b >> 4) & 0xF, 16))
                .append(Character.forDigit(b & 0xF, 16));
        return sb.toString();
    }
}
