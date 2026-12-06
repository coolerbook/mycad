# SPDX-License-Identifier: MIT
find_package(httplib CONFIG REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)
find_package(zstd CONFIG REQUIRED)
find_package(Threads REQUIRED)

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
)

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
