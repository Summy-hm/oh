#include <jni.h>
#include <cstring>
#include <cstdlib>
#include "node.h"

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
