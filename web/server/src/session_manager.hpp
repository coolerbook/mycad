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
  explicit SessionManager(WorkspaceFS& fs, std::string mitcad_cli_path);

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

private:
  void evict_if_needed_locked();

  WorkspaceFS& fs_;
  std::string mitcad_cli_path_;
  mutable std::mutex mu_;
  std::unordered_map<std::string, std::shared_ptr<CadSession>> sessions_;

  mutable std::mutex render_mu_;
  std::unordered_map<std::string, RenderJob> render_jobs_;
};

} // namespace mycad
