# SPDX-License-Identifier: MIT
# Standalone headless CMake root for MCView (web/server -> mitcad-webd).
# Touches ZERO upstream MitCad files so upstream merges remain conflict-free.
cmake_minimum_required(VERSION 3.25)

set(MITCAD_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/..")
set(BUILD_TESTING OFF CACHE BOOL "Disable upstream desktop/kernel test suite in web-only build" FORCE)

# Mirror ccache/vcpkg cache setup from upstream
include("${MITCAD_ROOT}/cmake/VcpkgCompilerCache.cmake")

project(MyCadWeb
  VERSION 0.1.0
  DESCRIPTION "Headless web CAD engine server for MCView (MitCad fork)"
  LANGUAGES CXX)

mitcad_vcpkg_compiler_cache_done()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# Geometry's embedded font step references ${PROJECT_SOURCE_DIR}/third_party/fonts/droid-sans.
if(NOT EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/third_party")
  file(CREATE_LINK "${MITCAD_ROOT}/third_party" "${CMAKE_CURRENT_SOURCE_DIR}/third_party" SYMBOLIC)
endif()

# ccache for C++
find_program(MITCAD_CCACHE ccache)
if(MITCAD_CCACHE AND NOT CMAKE_CXX_COMPILER_LAUNCHER)
  set(CMAKE_CXX_COMPILER_LAUNCHER "${MITCAD_CCACHE}" "base_dir=${MITCAD_ROOT}" "hash_dir=false")
endif()

# sccache for Rust
set(MITCAD_RUST_CACHE_ENVIRONMENT)
find_program(MITCAD_SCCACHE sccache)
if(MITCAD_SCCACHE)
  set(MITCAD_SCCACHE_FOLDER "$ENV{HOME}/Library/Caches/Mozilla.sccache")
  set(MITCAD_RUST_CACHE_ENVIRONMENT
    "RUSTC_WRAPPER=${MITCAD_SCCACHE}" "CARGO_INCREMENTAL=0"
    "SCCACHE_DIR=${MITCAD_SCCACHE_FOLDER}" "SCCACHE_IGNORE_SERVER_IO_ERROR=0")
endif()

# Persistent cargo target dir outside build tree (if configured)
set(MITCAD_CARGO_TARGET_DIR "" CACHE PATH "Persistent folder for cargo builds")
set(MITCAD_CARGO_TARGET_ROOT "")
if(MITCAD_CARGO_TARGET_DIR)
  cmake_path(ABSOLUTE_PATH MITCAD_CARGO_TARGET_DIR NORMALIZE OUTPUT_VARIABLE MITCAD_CARGO_TARGET_ROOT)
  string(REGEX REPLACE "/+$" "" MITCAD_CARGO_TARGET_ROOT "${MITCAD_CARGO_TARGET_ROOT}")
  set(mitcad_cargo_library "${MITCAD_CARGO_TARGET_ROOT}/lib")
  set(mitcad_cargo_link "${CMAKE_BINARY_DIR}/cargo")
  file(MAKE_DIRECTORY "${mitcad_cargo_library}")
  if(IS_SYMLINK "${mitcad_cargo_link}")
    file(REMOVE "${mitcad_cargo_link}")
  endif()
  if(NOT EXISTS "${mitcad_cargo_link}")
    file(CREATE_LINK "${mitcad_cargo_library}" "${mitcad_cargo_link}" SYMBOLIC)
  endif()
endif()

include(FetchContent)
FetchContent_Declare(Corrosion
  URL https://github.com/corrosion-rs/corrosion/archive/refs/tags/v0.6.1.tar.gz
  URL_HASH SHA256=e9e95b1ee2bad52681f347993fb1a5af5cce458c5ce8a2636c9e476e4babf8e3)
FetchContent_MakeAvailable(Corrosion)

find_package(OpenCASCADE CONFIG REQUIRED)
if(OpenCASCADE_VERSION VERSION_LESS 8.0)
  message(FATAL_ERROR "OCCT 8.0 or newer is required, found ${OpenCASCADE_VERSION}")
endif()

if(NOT WIN32)
  add_compile_definitions(OCC_CONVERT_SIGNALS)
endif()

option(MITCAD_OCCT_RELEASE_IN_DEBUG "Link OCCT release libraries in Debug builds" ON)
if(MITCAD_OCCT_RELEASE_IN_DEBUG AND NOT WIN32)
  foreach(occt_toolkit IN LISTS OpenCASCADE_LIBRARIES)
    if(TARGET ${occt_toolkit})
      set_target_properties(${occt_toolkit} PROPERTIES MAP_IMPORTED_CONFIG_DEBUG "Release")
    endif()
  endforeach()
endif()

if(APPLE)
  add_link_options(LINKER:-no_warn_duplicate_libraries)
endif()

add_library(mitcad_warnings INTERFACE)
target_compile_options(mitcad_warnings INTERFACE
  $<$<COMPILE_LANG_AND_ID:CXX,GNU,Clang,AppleClang>:-Wall -Wextra -Wpedantic>)

# Add upstream headless geometry + Rust FFI core (zero Qt!)
set(MITCAD_RUST_LINK_ONLY OFF)
add_subdirectory("${MITCAD_ROOT}/geometry" geometry)
add_subdirectory("${MITCAD_ROOT}/core" core)

# Add MCView headless web server
add_subdirectory(server)
