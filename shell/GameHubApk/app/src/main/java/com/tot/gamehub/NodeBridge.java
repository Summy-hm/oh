package com.tot.gamehub;

/**
 * JNI 桥：在当前进程内启动 Node.js 事件循环。
 * node::Start 会阻塞，必须放在子线程调用。
 * nodejs-mobile 一个进程只支持启动一次，且结束后不能重启。
 */
public final class NodeBridge {

    static {
        try {
            System.loadLibrary("c++_shared");
        } catch (Throwable ignored) {
            // 部分构建里 c++_shared 已由 libnode 自身带入，忽略重复加载失败
        }
        System.loadLibrary("node");
        System.loadLibrary("ghbridge");
    }

    private NodeBridge() {}

    public static native int startNodeWithArguments(String[] arguments);

    /** 安装 native 致命信号回溯落盘到 <dir>/native-crash.log。 */
    public static native void installNativeCrashLogger(String dir);
}
