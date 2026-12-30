cmake_minimum_required(VERSION 3.22.1)
project(gamehubbridge)

# 预编译的 nodejs-mobile 共享库
add_library(node SHARED IMPORTED)
set_target_properties(node PROPERTIES IMPORTED_LOCATION
        ${CMAKE_CURRENT_SOURCE_DIR}/libnode/bin/${ANDROID_ABI}/libnode.so)

# 我们自己的 JNI 桥
add_library(ghbridge SHARED
        src/main/cpp/native-lib.cpp)

target_include_directories(ghbridge PRIVATE
        ${CMAKE_CURRENT_SOURCE_DIR}/libnode/include/node)

target_compile_features(ghbridge PRIVATE cxx_std_17)

find_library(log-lib log)

target_link_libraries(ghbridge node ${log-lib})
