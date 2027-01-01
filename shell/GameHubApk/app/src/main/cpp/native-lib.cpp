#include <jni.h>
#include <cstring>
#include <cstdlib>
#include <cstdio>
#include <csignal>
#include <fcntl.h>
#include <unistd.h>
#include <unwind.h>
#include <dlfcn.h>
#include <cstdint>
#include <ctime>
#include <sys/syscall.h>
#include <sys/prctl.h>
#include <sys/types.h>
#include "node.h"

// native 致命信号（如 bionic FORTIFY 的 SIGABRT）时，把回溯直接落盘，
// 不依赖 logcat / adb，用户可通过“复制诊断信息”回传。
// 不使用 <execinfo.h> 的 backtrace（那是 API 33+），改用 _Unwind + dladdr。
// g_crash_path 追加累积；g_last_path 每次覆盖，只保留最近一次崩溃。
static char g_crash_path[512] = {0};
static char g_last_path[512] = {0};
static char g_summary_path[512] = {0};

struct GhTraceState {
    int fd;
    int count;
    int maxFrames;
};

static _Unwind_Reason_Code gh_unwind_cb(struct _Unwind_Context *ctx, void *arg) {
    auto *st = static_cast<GhTraceState *>(arg);
    if (st == nullptr || st->count >= st->maxFrames) return _URC_END_OF_STACK;

    uintptr_t pc = _Unwind_GetIP(ctx);
    if (pc != 0) {
        char line[320];
        Dl_info info;
        std::memset(&info, 0, sizeof(info));
        if (dladdr(reinterpret_cast<void *>(pc), &info) != 0 && info.dli_fname != nullptr) {
            uintptr_t base = reinterpret_cast<uintptr_t>(info.dli_fbase);
            uintptr_t fileOff = pc - base;
            const char *sym = info.dli_sname != nullptr ? info.dli_sname : "?";
            long symOff = info.dli_saddr != nullptr
                    ? static_cast<long>(pc - reinterpret_cast<uintptr_t>(info.dli_saddr))
                    : -1;
            int n = std::snprintf(line, sizeof(line),
                    "#%02d %s!%s+0x%lx (fileoff=0x%lx pc=%p)\n",
                    st->count, info.dli_fname, sym,
                    static_cast<unsigned long>(symOff),
                    static_cast<unsigned long>(fileOff),
                    reinterpret_cast<void *>(pc));
            if (n > 0) write(st->fd, line, static_cast<size_t>(n) < sizeof(line) ? n : sizeof(line) - 1);
        } else {
            int n = std::snprintf(line, sizeof(line), "#%02d pc=%p\n",
                    st->count, reinterpret_cast<void *>(pc));
            if (n > 0) write(st->fd, line, static_cast<size_t>(n) < sizeof(line) ? n : sizeof(line) - 1);
        }
        st->count++;
    }
    return _URC_NO_REASON;
}

static void gh_dump_trace(int fd, int maxFrames) {
    GhTraceState st{fd, 0, maxFrames};
    _Unwind_Backtrace(gh_unwind_cb, &st);
}

static void gh_write_banner(int fd, int sig) {
    if (fd < 0) return;
    char hdr[320];
    char tname[64] = {0};
    prctl(PR_GET_NAME, tname);
    long pid = static_cast<long>(getpid());
    long tid = static_cast<long>(syscall(SYS_gettid));
    long epoch = static_cast<long>(time(nullptr));
    int n = std::snprintf(hdr, sizeof(hdr),
            "signal=%d t=%ld pid=%ld tid=%ld thread=%s\n",
            sig, epoch, pid, tid, tname[0] ? tname : "?");
    if (n > 0) write(fd, hdr, static_cast<size_t>(n) < sizeof(hdr) ? n : sizeof(hdr) - 1);
}

static void gh_write_report(int fd, int sig, int maxFrames) {
    if (fd < 0) return;
    const char start[] = "\n===== native fatal =====\n";
    write(fd, start, sizeof(start) - 1);
    gh_write_banner(fd, sig);
    gh_dump_trace(fd, maxFrames);
    const char end[] = "===== end backtrace =====\n";
    write(fd, end, sizeof(end) - 1);
}

static void gh_crash_handler(int sig, siginfo_t * /*info*/, void * /*ctx*/) {
    // 追加历史日志。
    if (g_crash_path[0] != '\0') {
        int fd = open(g_crash_path, O_WRONLY | O_CREAT | O_APPEND, 0600);
        if (fd >= 0) { gh_write_report(fd, sig, 48); close(fd); }
    }
    // 覆盖写“最近一次”，诊断优先展示顶部帧。
    if (g_last_path[0] != '\0') {
        int lfd = open(g_last_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
        if (lfd >= 0) { gh_write_report(lfd, sig, 20); close(lfd); }
    }
    // 仅一行线程摘要，绝不被长栈截断。
    if (g_summary_path[0] != '\0') {
        int sfd = open(g_summary_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
        if (sfd >= 0) { gh_write_banner(sfd, sig); close(sfd); }
    }
    // 恢复默认处置并重新发信号，保留系统 tombstone / 崩溃弹窗行为。
    struct sigaction sa;
    std::memset(&sa, 0, sizeof(sa));
    sa.sa_handler = SIG_DFL;
    sigemptyset(&sa.sa_mask);
    sigaction(sig, &sa, nullptr);
    raise(sig);
}

extern "C" JNIEXPORT void JNICALL
Java_com_tot_gamehub_NodeBridge_installNativeCrashLogger(
        JNIEnv *env, jclass /*clazz*/, jstring dir) {
    if (dir == nullptr) return;
    const char *p = env->GetStringUTFChars(dir, nullptr);
    if (p != nullptr) {
        std::snprintf(g_crash_path, sizeof(g_crash_path), "%s/native-crash.log", p);
        std::snprintf(g_last_path, sizeof(g_last_path), "%s/native-last.log", p);
        std::snprintf(g_summary_path, sizeof(g_summary_path), "%s/native-summary.log", p);
        env->ReleaseStringUTFChars(dir, p);
    }
    struct sigaction sa;
    std::memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = gh_crash_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESETHAND;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGABRT, &sa, nullptr);
    sigaction(SIGSEGV, &sa, nullptr);
    sigaction(SIGBUS, &sa, nullptr);
    sigaction(SIGFPE, &sa, nullptr);
}

// 把 Java String[] 转成连续内存的 char* argv，调用 node::Start。
// 对应 Java 类：com.tot.gamehub.NodeBridge
extern "C" jint JNICALL
Java_com_tot_gamehub_NodeBridge_startNodeWithArguments(
        JNIEnv *env, jclass /*clazz*/, jobjectArray arguments) {

    const jsize count = env->GetArrayLength(arguments);

    size_t totalBytes = 0;
    for (jsize i = 0; i < count; i++) {
        auto s = (jstring) env->GetObjectArrayElement(arguments, i);
        const char *p = env->GetStringUTFChars(s, nullptr);
        totalBytes += std::strlen(p) + 1;
        env->ReleaseStringUTFChars(s, p);
        env->DeleteLocalRef(s);
    }

    char *buffer = static_cast<char *>(std::calloc(totalBytes ? totalBytes : 1, 1));
    char **argv = static_cast<char **>(std::calloc(static_cast<size_t>(count) + 1, sizeof(char *)));

    char *cursor = buffer;
    for (jsize i = 0; i < count; i++) {
        auto s = (jstring) env->GetObjectArrayElement(arguments, i);
        const char *p = env->GetStringUTFChars(s, nullptr);
        argv[i] = cursor;
        std::strcpy(cursor, p);
        cursor += std::strlen(p) + 1;
        env->ReleaseStringUTFChars(s, p);
        env->DeleteLocalRef(s);
    }
    argv[count] = nullptr;

    int result = node::Start(static_cast<int>(count), argv);

    std::free(buffer);
    std::free(argv);
    return result;
}
