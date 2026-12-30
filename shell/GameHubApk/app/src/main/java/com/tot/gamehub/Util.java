package com.tot.gamehub;

import android.content.res.AssetManager;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.Collections;
import java.util.Enumeration;

final class Util {

    private Util() {}

    static long copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        long total = 0;
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
            total += n;
        }
        out.flush();
        return total;
    }

    static void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteRecursively(k);
        }
        f.delete();
    }

    /** 把 assets 下的整个目录释放到目标目录（覆盖同名文件）。 */
    static void copyAssetTree(AssetManager am, String assetPath, File destDir) throws IOException {
        String[] kids = am.list(assetPath);
        if (kids == null || kids.length == 0) {
            // assetPath 是文件
            File parent = destDir.getParentFile();
            if (parent != null) parent.mkdirs();
            try (InputStream in = am.open(assetPath);
                 FileOutputStream out = new FileOutputStream(destDir)) {
                copy(in, out);
            }
            return;
        }
        if (!destDir.exists()) destDir.mkdirs();
        for (String name : kids) {
            String childAsset = assetPath.isEmpty() ? name : assetPath + "/" + name;
            File childDest = new File(destDir, name);
            String[] sub = am.list(childAsset);
            if (sub != null && sub.length > 0) {
                copyAssetTree(am, childAsset, childDest);
            } else {
                File parent = childDest.getParentFile();
                if (parent != null) parent.mkdirs();
                try (InputStream in = am.open(childAsset);
                     FileOutputStream out = new FileOutputStream(childDest)) {
                    copy(in, out);
                }
            }
        }
    }

    /** 取局域网 IPv4，没有则 null。 */
    static String lanIp() {
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            for (NetworkInterface ni : Collections.list(ifaces)) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InetAddress addr : Collections.list(ni.getInetAddresses())) {
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        return addr.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {}
        return null;
    }
}
