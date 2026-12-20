// SPDX-License-Identifier: MIT
#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

#include <nlohmann/json.hpp>

#include "engine_bridge.hpp"
#include "workspace_fs.hpp"

namespace mycad {

struct SseEvent {
  std::uint64_t seq = 0;
  std::string type;
  std::string data;
};

struct RenderJob {
  std::string job_id;
  std::string status; // queued | running | done | error
  std::string output_file;
  std::string error;
  std::int64_t created_ms = 0;
};

struct ConvertJob {
  std::string job_id;
  std::string status; // running | done | error
  std::string stage;
  std::string rel_path;
  std::string status_file;
  std::string cached_step;
  std::string error;
  std::int64_t created_ms = 0;
};

struct ToolingJob {
  std::string job_id;
  std::string key;     // cache key: design hash + what was asked
  std::string status;  // running | done | error
  std::string stage;
  double progress = 0;
  std::string result_file;
  std::string error;
  std::int64_t created_ms = 0;
};

struct CadSession {
  std::string id;
  std::string name;
  std::string source_rel_path;
  std::string source_format;
  std::int64_t source_mtime_ms = 0;
  std::chrono::steady_clock::time_point last_access;

  mutable std::mutex doc_mu;
  rust::Box<mitcad::Document> doc;
  nlohmann::json import_report;

  // SSE event broadcast buffer
  mutable std::mutex ev_mu;
  std::condition_variable ev_cv;
  std::deque<SseEvent> events;
  std::uint64_t next_seq = 1;
  bool closed = false;

  void emit(const std::string& type, const nlohmann::json& payload);
};

class SessionManager {
public:
  explicit SessionManager(WorkspaceFS& fs, std::string mitcad_cli_path,
                          std::string sw_converter_path = "");

  nlohmann::json list_sessions() const;
  std::shared_ptr<CadSession> create_empty(const std::string& name, const std::string& unit);
  std::shared_ptr<CadSession> open_file(const std::string& rel_path,
                                        const nlohmann::json& options = nlohmann::json::object());
  std::shared_ptr<CadSession> get(const std::string& session_id);
  bool close_session(const std::string& session_id);

  // Start async Cycles render via mitcad-cli render
  nlohmann::json start_render(const std::string& session_id, const nlohmann::json& opts);
  nlohmann::json get_render_job(const std::string& job_id) const;
  std::filesystem::path render_output_path(const std::string& job_id) const;

  // Start / poll async SolidWorks-to-STEP conversion for formats like .x_t, .sldprt, .sldasm, etc.
  nlohmann::json start_convert(const std::string& rel_path);
  nlohmann::json get_convert_job(const std::string& job_id) const;

  // Split/tool lines of the whole (visible) design, or the tool blocks of one body: exports a STEP, runs
  // web/server/scripts/tooling/*.py in the background, caches the result per design content.
  nlohmann::json start_tooling(const std::string& session_id, const nlohmann::json& opts);
  nlohmann::json get_tooling_job(const std::string& job_id) const;
  std::filesystem::path tooling_result_path(const std::string& job_id) const;

private:
  void evict_if_needed_locked();
  bool check_sw_cache(const std::filesystem::path& abs_path, std::filesystem::path& out_step) const;

  WorkspaceFS& fs_;
  std::string mitcad_cli_path_;
  std::string sw_converter_path_;
  mutable std::mutex mu_;
  std::unordered_map<std::string, std::shared_ptr<CadSession>> sessions_;

  mutable std::mutex render_mu_;
  std::unordered_map<std::string, RenderJob> render_jobs_;

  mutable std::mutex tooling_mu_;
  std::unordered_map<std::string, ToolingJob> tooling_jobs_;

  mutable std::mutex convert_mu_;
  std::unordered_map<std::string, ConvertJob> convert_jobs_;
};

} // namespace mycad
