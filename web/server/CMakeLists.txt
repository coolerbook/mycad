# SPDX-License-Identifier: MIT
find_package(httplib CONFIG REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)
find_package(zstd CONFIG REQUIRED)
find_package(Threads REQUIRED)

set(MYCAD_BUILD_INFO_HDR "${CMAKE_CURRENT_BINARY_DIR}/generated/mycad_build_info.hpp")
add_custom_target(mycad_build_info ALL
  COMMAND "${CMAKE_COMMAND}"
    "-DMITCAD_ROOT=${MITCAD_ROOT}"
    "-DOUT=${MYCAD_BUILD_INFO_HDR}"
    -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/gen_version.cmake"
  BYPRODUCTS "${MYCAD_BUILD_INFO_HDR}"
  COMMENT "Updating MitCad version metadata"
)
# Ensure header exists at configure time too for first clean build
execute_process(
  COMMAND "${CMAKE_COMMAND}"
    "-DMITCAD_ROOT=${MITCAD_ROOT}"
    "-DOUT=${MYCAD_BUILD_INFO_HDR}"
    -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/gen_version.cmake"
)

add_executable(mitcad-webd
  src/main.cpp
  src/workspace_fs.cpp
  src/workspace_fs.hpp
  src/tessellator.cpp
  src/tessellator.hpp
  src/engine_bridge.cpp
  src/engine_bridge.hpp
  src/session_manager.cpp
  src/session_manager.hpp
  src/markup_store.cpp
  src/markup_store.hpp
)
add_dependencies(mitcad-webd mycad_build_info)
target_include_directories(mitcad-webd PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/generated")

target_link_libraries(mitcad-webd PRIVATE
  mitcad_ffi
  mitcad_geometry
  mitcad_geometry_io
  mitcad_geometry_analysis
  httplib::httplib
  nlohmann_json::nlohmann_json
  $<IF:$<TARGET_EXISTS:zstd::libzstd_shared>,zstd::libzstd_shared,zstd::libzstd_static>
  Threads::Threads
  TKMesh TKTopAlgo TKGeomBase TKG3d TKBRep TKMath TKernel TKBO
)

target_compile_definitions(mitcad-webd PRIVATE
  MYCAD_VERSION="${PROJECT_VERSION}"
)
