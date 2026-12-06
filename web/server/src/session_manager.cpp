// SPDX-License-Identifier: MIT
#include "session_manager.hpp"

#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <random>
#include <sstream>
#include <stdexcept>
#include <thread>

namespace mycad {
namespace fs = std::filesystem;

namespace {

std::string gen_id(const char* prefix) {
  static thread_local std::mt19937_64 rng(std::random_device{}());
  static const char* hex = "0123456789abcdef";
  std::string out(prefix);
  for (int i = 0; i < 16; ++i) {
    out.push_back(hex[(rng() >> (i * 4)) & 0xf]);
  }
  return out;
}

std::int64_t now_ms() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
             std::chrono::system_clock::now().time_since_epoch())
      .count();
}

std::string shell_quote(const std::string& s) {
  std::string out = "'";
  for (char c : s) {
    if (c == '\'') {
      out += "'\\''";
    } else {
      out.push_back(c);
    }
  }
  out.push_back('\'');
  return out;
}

} // namespace

void CadSession::emit(const std::string& type, const nlohmann::json& payload) {
  std::lock_guard<std::mutex> lock(ev_mu);
  events.push_back(SseEvent{next_seq++, type, payload.dump()});
  while (events.size() > 128) events.pop_front();
  ev_cv.notify_all();
}

SessionManager::SessionManager(WorkspaceFS& fs, std::string mitcad_cli_path)
    : fs_(fs), mitcad_cli_path_(std::move(mitcad_cli_path)) {}

nlohmann::json SessionManager::list_sessions() const {
  std::lock_guard<std::mutex> lock(mu_);
  nlohmann::json arr = nlohmann::json::array();
  for (const auto& [id, s] : sessions_) {
    arr.push_back({
        {"sessionId", s->id},
        {"name", s->name},
        {"path", s->source_rel_path},
        {"format", s->source_format},
    });
  }
  return arr;
}

void SessionManager::evict_if_needed_locked() {
  constexpr std::size_t kMaxSessions = 12;
  while (sessions_.size() >= kMaxSessions) {
    auto oldest = sessions_.begin();
    for (auto it = sessions_.begin(); it != sessions_.end(); ++it) {
      if (it->second->last_access < oldest->second->last_access) {
        oldest = it;
      }
    }
    oldest->second->closed = true;
    oldest->second->ev_cv.notify_all();
    sessions_.erase(oldest);
  }
}

std::shared_ptr<CadSession> SessionManager::create_empty(const std::string& name,
                                                         const std::string& unit) {
  auto doc = EngineBridge::new_document(unit);
  auto sess = std::shared_ptr<CadSession>(new CadSession{
      gen_id("s_"),
      name.empty() ? "Untitled.mitcad" : name,
      "",
      "mitcad",
      0,
      std::chrono::steady_clock::now(),
      {},
      std::move(doc),
      nlohmann::json::object(),
      {},
      {},
      {},
      1,
      false,
  });

  std::lock_guard<std::mutex> lock(mu_);
  evict_if_needed_locked();
  sessions_[sess->id] = sess;
  return sess;
}

std::shared_ptr<CadSession> SessionManager::open_file(const std::string& rel_path,
                                                      const nlohmann::json& options) {
  fs::path abs = fs_.resolve(rel_path, true);
  OpenResult opened = EngineBridge::open_or_import(abs, options);

  auto sess = std::shared_ptr<CadSession>(new CadSession{
      gen_id("s_"),
      abs.filename().string(),
      fs_.to_relative(abs),
      opened.format,
      WorkspaceFS::file_mtime_ms(abs),
      std::chrono::steady_clock::now(),
      {},
      std::move(opened.doc),
      std::move(opened.import_report),
      {},
      {},
      {},
      1,
      false,
  });

  std::lock_guard<std::mutex> lock(mu_);
  evict_if_needed_locked();
  sessions_[sess->id] = sess;
  return sess;
}

std::shared_ptr<CadSession> SessionManager::get(const std::string& session_id) {
  std::lock_guard<std::mutex> lock(mu_);
  auto it = sessions_.find(session_id);
  if (it == sessions_.end()) return nullptr;
  it->second->last_access = std::chrono::steady_clock::now();
  return it->second;
}

bool SessionManager::close_session(const std::string& session_id) {
  std::lock_guard<std::mutex> lock(mu_);
  auto it = sessions_.find(session_id);
  if (it == sessions_.end()) return false;
  it->second->closed = true;
  it->second->ev_cv.notify_all();
  sessions_.erase(it);
  return true;
}

nlohmann::json SessionManager::start_render(const std::string& session_id,
                                            const nlohmann::json& opts) {
  auto sess = get(session_id);
  if (!sess) throw std::runtime_error("Unknown session");

  const std::string job_id = gen_id("r_");
  fs::path work_dir = fs::temp_directory_path() / "mycad_renders";
  fs::create_directories(work_dir);
  fs::path snap_file = work_dir / (job_id + ".mitcad");
  fs::path out_file = work_dir / (job_id + ".png");

  std::string view = opts.value("view", "iso");
  {
    std::lock_guard<std::mutex> dlock(sess->doc_mu);
    // "camera" {eye, target, up, height}: render what the viewer is looking at. The camera goes into the
    // snapshot as a named view and is taken out of the open design again straight away.
    bool added = false;
    if (opts.contains("camera") && opts["camera"].is_object()) {
      const auto& c = opts["camera"];
      nlohmann::json cmd = {{"cmd", "add_named_view"}, {"name", "MyCAD current view"}, {"replace", true},
                            {"eye", c.at("eye")}, {"target", c.at("target")}, {"up", c.at("up")},
                            {"perspective", true}, {"height", c.at("height")}};
      EngineBridge::run_command(*sess->doc, cmd);
      added = true;
      view = "MyCAD current view";
    }
    try {
      sess->doc->save_design(snap_file.string(), "single");
    } catch (...) {
      if (added) EngineBridge::run_command(*sess->doc, {{"cmd", "delete_named_view"}, {"name", "MyCAD current view"}});
      throw;
    }
    if (added) EngineBridge::run_command(*sess->doc, {{"cmd", "delete_named_view"}, {"name", "MyCAD current view"}});
  }

  std::string size = opts.value("size", "1280x720");
  int samples = std::clamp(opts.value("samples", 64), 8, 512);
  int time_limit = std::clamp(opts.value("timeLimit", 60), 5, 300);

  {
    std::lock_guard<std::mutex> rlock(render_mu_);
    render_jobs_[job_id] = RenderJob{job_id, "running", out_file.string(), "", now_ms()};
  }

  std::string cli = mitcad_cli_path_;
  std::thread([this, sess, job_id, snap_file, out_file, cli, view, size, samples, time_limit]() {
    sess->emit("render_status", {{"jobId", job_id}, {"status", "running"}});
    std::ostringstream cmd;
    cmd << shell_quote(cli) << " render " << shell_quote(snap_file.string())
        << " -o " << shell_quote(out_file.string())
        << " --view " << shell_quote(view)
        << " --size " << shell_quote(size)
        << " --samples " << samples
        << " --time-limit " << time_limit << " 2>&1";

    int rc = std::system(cmd.str().c_str());
    std::error_code ec;
    fs::remove(snap_file, ec);

    std::lock_guard<std::mutex> rlock(render_mu_);
    auto it = render_jobs_.find(job_id);
    if (it != render_jobs_.end()) {
      if (rc == 0 && fs::exists(out_file)) {
        it->second.status = "done";
        sess->emit("render_status", {{"jobId", job_id}, {"status", "done"}});
      } else {
        it->second.status = "error";
        it->second.error = "mitcad-cli render failed with exit code " + std::to_string(rc);
        sess->emit("render_status",
                   {{"jobId", job_id}, {"status", "error"}, {"error", it->second.error}});
      }
    }
  }).detach();

  return {{"jobId", job_id}, {"status", "running"}};
}

nlohmann::json SessionManager::get_render_job(const std::string& job_id) const {
  std::lock_guard<std::mutex> lock(render_mu_);
  auto it = render_jobs_.find(job_id);
  if (it == render_jobs_.end()) {
    throw std::runtime_error("Unknown render job");
  }
  return {
      {"jobId", it->second.job_id},
      {"status", it->second.status},
      {"error", it->second.error},
      {"createdMs", it->second.created_ms},
  };
}

fs::path SessionManager::render_output_path(const std::string& job_id) const {
  std::lock_guard<std::mutex> lock(render_mu_);
  auto it = render_jobs_.find(job_id);
  if (it == render_jobs_.end() || it->second.status != "done") {
    throw std::runtime_error("Render output not ready");
  }
  return fs::path(it->second.output_file);
}

} // namespace mycad
