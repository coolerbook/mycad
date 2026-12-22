// SPDX-License-Identifier: MIT
#pragma once

// SINGLE UPSTREAM CONTRACT ADAPTER:
// All calls into MitCad's Rust/C++ FFI (mitcad_bridge/lib.h) go through this file.
// When syncing upstream mitcad/Mitcad, any FFI signature drift is isolated here.

#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>

#include <nlohmann/json.hpp>

#include "mitcad_bridge/lib.h"
#include "rust/cxx.h"
#include "tessellator.hpp"

namespace mycad {

struct OpenResult {
  rust::Box<mitcad::Document> doc;
  nlohmann::json import_report;
  std::string format;
};

class EngineBridge {
public:
  // Initialize process-wide MitCad memory guard (MiB, 0 = system default).
  static void init_memory_guard(double limit_mib);

  // Create a new empty design document (units: mm|cm|m|in|ft).
  static rust::Box<mitcad::Document> new_document(const std::string& unit = "mm");

  // Open a .mitcad file or import any MitCad-supported CAD/BIM/mesh format.
  static OpenResult open_or_import(const std::filesystem::path& abs_path,
                                   const nlohmann::json& options = nlohmann::json::object());

  // Save document to path (.mitcad).
  static void save_document(const mitcad::Document& doc, const std::filesystem::path& abs_path);

  // Execute a MitCad JSON command (or array of commands) and return parsed JSON result.
  static nlohmann::json run_command(mitcad::Document& doc, const nlohmann::json& cmd);

  // Execute a MitCad JSON query and return parsed JSON result.
  static nlohmann::json run_query(const mitcad::Document& doc, const nlohmann::json& query);

  // Evaluate transient feature preview without committing to undo stack.
  static nlohmann::json run_preview(mitcad::Document& doc, const nlohmann::json& cmd);
  static void clear_preview(mitcad::Document& doc);

  // Execute an analysis query (measure, properties, section, interference, datums).
  static nlohmann::json run_analysis(const mitcad::Document& doc, const nlohmann::json& query);

  // Assemble full document state snapshot for the web IDE UI.
  static nlohmann::json full_state(const mitcad::Document& doc, const std::string& design = {}); // design: its path, to keep what was measured

  // Build MCG1 binary mesh packet for all current bodies & instances (or preview bodies).
  static std::string build_mesh_packet(const mitcad::Document& doc, MeshTier tier,
                                       bool include_preview = false);

  // Build exact B-Rep section cut curves + area on an arbitrary plane.
  static nlohmann::json exact_section(const mitcad::Document& doc,
                                      const std::array<double, 3>& origin,
                                      const std::array<double, 3>& normal,
                                      const std::vector<std::string>& body_uids = {});

  // Run MitCad git project version-history command on a file's enclosing project.
  static nlohmann::json project_vcs(const std::filesystem::path& abs_path,
                                    const nlohmann::json& vcs_cmd);
};

} // namespace mycad
