// SPDX-License-Identifier: MIT
#include "session_manager.hpp"

#include <optional>
#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <random>
#include <sstream>
#include <stdexcept>
#include <sys/wait.h>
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

std::string trim_str(std::string s) {
  while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back()))) s.pop_back();
  std::size_t i = 0;
  while (i < s.size() && std::isspace(static_cast<unsigned char>(s[i]))) ++i;
  return s.substr(i);
}

std::string read_text_file(const fs::path& p) {
  std::ifstream in(p);
  if (!in) return "";
  std::ostringstream ss;
  ss << in.rdbuf();
  return trim_str(ss.str());
}

int run_capture_stdout(const std::string& cmd, std::string& out) {
  out.clear();
  FILE* pipe = popen(cmd.c_str(), "r");
  if (!pipe) return -1;
  char buf[1024];
  while (std::fgets(buf, sizeof(buf), pipe) != nullptr) {
    out += buf;
  }
  int status = pclose(pipe);
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  return -1;
}

std::string last_non_empty_line(const std::string& text) {
  std::istringstream iss(text);
  std::string line, last;
  while (std::getline(iss, line)) {
    std::string t = trim_str(line);
    if (!t.empty()) last = std::move(t);
  }
  return last;
}

std::string ext_no_dot(const fs::path& p) {
  std::string e = p.extension().string();
  std::transform(e.begin(), e.end(), e.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  if (!e.empty() && e[0] == '.') e.erase(e.begin());
  return e;
}

} // namespace

void CadSession::emit(const std::string& type, const nlohmann::json& payload) {
  std::lock_guard<std::mutex> lock(ev_mu);
  events.push_back(SseEvent{next_seq++, type, payload.dump()});
  while (events.size() > 128) events.pop_front();
  ev_cv.notify_all();
}

SessionManager::SessionManager(WorkspaceFS& fs, std::string mitcad_cli_path,
                               std::string sw_converter_path)
    : fs_(fs),
      mitcad_cli_path_(std::move(mitcad_cli_path)),
      sw_converter_path_(std::move(sw_converter_path)) {}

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

bool SessionManager::check_sw_cache(const fs::path& abs_path, fs::path& out_step) const {
  if (sw_converter_path_.empty() || !fs::exists(sw_converter_path_)) return false;
  std::ostringstream cmd;
  cmd << "python3 " << shell_quote(sw_converter_path_) << " --check-cache "
      << shell_quote(abs_path.string()) << " 2>/dev/null";
  std::string out;
  int rc = run_capture_stdout(cmd.str(), out);
  std::string p = trim_str(out);
  if (rc == 0 && !p.empty() && fs::exists(p)) {
    out_step = fs::path(p);
    return true;
  }
  return false;
}

std::shared_ptr<CadSession> SessionManager::open_file(const std::string& rel_path,
                                                      const nlohmann::json& options) {
  fs::path abs = fs_.resolve(rel_path, true);
  fs::path open_path = abs;
  std::string orig_format;

  // .sldprt / .sldasm: MitCad's own reader first (no SolidWorks needed). With {"native": true} a failed
  // native import is an error, so the client can run the async converter and open again with
  // {"native": false}.
  bool native_done = false;
  std::optional<OpenResult> native_opened;
  nlohmann::json engine_options = options.is_object() ? options : nlohmann::json::object();
  const bool want_native = engine_options.value("native", true);
  engine_options.erase("native");
  if (WorkspaceFS::is_native_sw_file(abs) && want_native) {
    try {
      native_opened = EngineBridge::open_or_import(abs, engine_options);
      native_opened->import_report["importPath"] = "native";
      native_done = true;
    } catch (const std::exception& e) {
      if (options.is_object() && options.contains("native")) {
        throw std::runtime_error(std::string("Native import failed: ") + e.what());
      }
    }
  }

  if (!native_done && WorkspaceFS::is_sw_converted_file(abs)) {
    orig_format = ext_no_dot(abs);
    fs::path cached;
    if (!check_sw_cache(abs, cached)) {
      if (sw_converter_path_.empty() || !fs::exists(sw_converter_path_)) {
        throw std::runtime_error("SolidWorks converter script is not available on this server.");
      }
      fs::path work_dir = fs::temp_directory_path() / "mycad_converts";
      fs::create_directories(work_dir);
      fs::path err_file = work_dir / (gen_id("sync_") + ".err");
      std::ostringstream cmd;
      cmd << "python3 " << shell_quote(sw_converter_path_) << " "
          << shell_quote(abs.string()) << " 2>" << shell_quote(err_file.string());
      std::string out;
      int rc = run_capture_stdout(cmd.str(), out);
      std::string err = read_text_file(err_file);
      std::error_code ec;
      fs::remove(err_file, ec);
      std::string p = trim_str(out);
      if (rc != 0 || p.empty() || !fs::exists(p)) {
        std::string msg = last_non_empty_line(err);
        throw std::runtime_error(msg.empty() ? "SolidWorks conversion failed" : msg);
      }
      cached = fs::path(p);
    }
    open_path = cached;
  }

  OpenResult opened = native_done ? std::move(*native_opened) : EngineBridge::open_or_import(open_path, engine_options);
  if (!native_done && !orig_format.empty() && opened.import_report.is_object()) {
    opened.import_report["importPath"] = "solidworks-step";
  }

  auto sess = std::shared_ptr<CadSession>(new CadSession{
      gen_id("s_"),
      abs.filename().string(),
      fs_.to_relative(abs),
      orig_format.empty() ? opened.format : orig_format,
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
      nlohmann::json cmd = {{"cmd", "add_named_view"}, {"name", "MCView current view"}, {"replace", true},
                            {"eye", c.at("eye")}, {"target", c.at("target")}, {"up", c.at("up")},
                            {"perspective", true}, {"height", c.at("height")}};
      EngineBridge::run_command(*sess->doc, cmd);
      added = true;
      view = "MCView current view";
    }
    try {
      sess->doc->save_design(snap_file.string(), "single");
    } catch (...) {
      if (added) EngineBridge::run_command(*sess->doc, {{"cmd", "delete_named_view"}, {"name", "MCView current view"}});
      throw;
    }
    if (added) EngineBridge::run_command(*sess->doc, {{"cmd", "delete_named_view"}, {"name", "MCView current view"}});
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

nlohmann::json SessionManager::start_convert(const std::string& rel_path) {
  fs::path abs = fs_.resolve(rel_path, true);
  if (!WorkspaceFS::is_sw_converted_file(abs)) {
    return {{"cached", true}};
  }
  fs::path cached;
  if (check_sw_cache(abs, cached)) {
    return {{"cached", true}};
  }
  if (sw_converter_path_.empty() || !fs::exists(sw_converter_path_)) {
    throw std::runtime_error("SolidWorks converter script is not available on this server.");
  }

  const std::string norm_rel = fs_.to_relative(abs);
  {
    std::lock_guard<std::mutex> lock(convert_mu_);
    for (const auto& [id, j] : convert_jobs_) {
      if (j.rel_path == norm_rel && j.status == "running") {
        std::string st = read_text_file(j.status_file);
        return {
            {"cached", false},
            {"jobId", j.job_id},
            {"status", j.status},
            {"stage", st.empty() ? j.stage : st},
        };
      }
    }
  }

  const std::string job_id = gen_id("c_");
  fs::path work_dir = fs::temp_directory_path() / "mycad_converts";
  fs::create_directories(work_dir);
  fs::path status_file = work_dir / (job_id + ".status");
  fs::path err_file = work_dir / (job_id + ".err");
  const std::string init_stage = "Connecting to SolidWorks host…";

  {
    std::lock_guard<std::mutex> lock(convert_mu_);
    convert_jobs_[job_id] = ConvertJob{
        job_id, "running", init_stage, norm_rel, status_file.string(), "", "", now_ms()};
  }

  std::string script = sw_converter_path_;
  std::thread([this, job_id, abs, status_file, err_file, script]() {
    std::ostringstream cmd;
    cmd << "python3 " << shell_quote(script)
        << " " << shell_quote(abs.string())
        << " --status-file " << shell_quote(status_file.string())
        << " 2>" << shell_quote(err_file.string());
    std::string out;
    int rc = run_capture_stdout(cmd.str(), out);
    std::string err = read_text_file(err_file);
    std::string step_path = trim_str(out);

    std::error_code ec;
    fs::remove(status_file, ec);
    fs::remove(err_file, ec);

    std::lock_guard<std::mutex> lock(convert_mu_);
    auto it = convert_jobs_.find(job_id);
    if (it != convert_jobs_.end()) {
      if (rc == 0 && !step_path.empty() && fs::exists(step_path)) {
        it->second.status = "done";
        it->second.stage = "Converted";
        it->second.cached_step = step_path;
      } else {
        it->second.status = "error";
        std::string msg = last_non_empty_line(err);
        it->second.error = msg.empty() ? "SolidWorks conversion failed" : msg;
      }
    }
  }).detach();

  return {
      {"cached", false},
      {"jobId", job_id},
      {"status", "running"},
      {"stage", init_stage},
  };
}

nlohmann::json SessionManager::get_convert_job(const std::string& job_id) const {
  std::lock_guard<std::mutex> lock(convert_mu_);
  auto it = convert_jobs_.find(job_id);
  if (it == convert_jobs_.end()) {
    throw std::runtime_error("Unknown convert job");
  }
  std::string stage = it->second.stage;
  if (it->second.status == "running" && !it->second.status_file.empty()) {
    std::string live = read_text_file(it->second.status_file);
    if (!live.empty()) stage = live;
  }
  return {
      {"jobId", it->second.job_id},
      {"status", it->second.status},
      {"stage", stage},
      {"error", it->second.error},
      {"createdMs", it->second.created_ms},
  };
}

} // namespace mycad

namespace mycad {
namespace {
std::string fnv_hex(const std::string& bytes) {
  std::uint64_t h = 1469598103934665603ULL;
  for (unsigned char ch : bytes) { h ^= ch; h *= 1099511628211ULL; }
  char buf[17];
  std::snprintf(buf, sizeof(buf), "%016llx", static_cast<unsigned long long>(h));
  return buf;
}
std::string env_or(const char* name, const std::string& dflt) {
  const char* v = std::getenv(name);
  return (v && *v) ? std::string(v) : dflt;
}
}  // namespace

nlohmann::json SessionManager::start_tooling(const std::string& session_id, const nlohmann::json& opts) {
  auto sess = get(session_id);
  if (!sess) throw std::runtime_error("Session not found");
  std::string kind = opts.value("kind", "lines");
  if (kind != "lines" && kind != "blocks") throw std::runtime_error("kind must be lines or blocks");
  const char* home_c = std::getenv("HOME");
  fs::path home = home_c ? fs::path(home_c) : fs::temp_directory_path();
  fs::path cache_root = env_or("MYCAD_TOOLING_CACHE", (home / "Library/Caches/mycad/tooling").string());
  // the tooling engine folder: MYCAD_TOOLING_SCRIPTS, else TOOLING_ENGINE (the setting other projects use too), else this checkout's copy
  fs::path scripts = env_or("MYCAD_TOOLING_SCRIPTS", env_or("TOOLING_ENGINE", (home / "src/mycad/web/server/scripts/tooling").string()));
  std::string cadpy = env_or("MYCAD_CADPY", "cadpy");
  std::string wrapper = env_or("MYCAD_JOB_WRAPPER", "");  // e.g. a guard that runs the job at low priority

  // 1. export the visible design and key the cache on its content
  fs::create_directories(cache_root);
  fs::path tmp = cache_root / ("export_" + gen_id("") + ".step");
  {
    std::lock_guard<std::mutex> lock(sess->doc_mu);
    EngineBridge::run_command(*sess->doc, {{"cmd", "export"}, {"path", tmp.string()}, {"format", "step"}, {"visible", true}});
  }
  std::string bytes;
  {
    std::ifstream in(tmp, std::ios::binary);
    std::ostringstream ss; ss << in.rdbuf(); bytes = ss.str();
  }
  if (bytes.empty()) throw std::runtime_error("STEP export failed");
  // the cache key ignores what changes on every export: the header (date) and the temporary file / session names
  {
    std::size_t d = bytes.find("DATA;");
    if (d != std::string::npos) bytes.erase(0, d);
    for (const std::string& tok : {tmp.stem().string(), sess->id}) {
      for (std::size_t p = bytes.find(tok); p != std::string::npos; p = bytes.find(tok, p)) bytes.erase(p, tok.size());
    }
    // unnamed products get a counter that grows with every open ('Product 9.1.2.1', 'Product 10.1.2.1'): drop the numbers
    // (one pass into a new string: the export is tens of MB)
    const std::string pn = "'Product ";
    std::string out;
    out.reserve(bytes.size());
    std::size_t from = 0;
    for (std::size_t p = bytes.find(pn); p != std::string::npos; p = bytes.find(pn, from)) {
      p += pn.size();
      out.append(bytes, from, p - from);
      while (p < bytes.size() && ((bytes[p] >= '0' && bytes[p] <= '9') || bytes[p] == '.')) ++p;
      from = p;
    }
    out.append(bytes, from, std::string::npos);
    bytes.swap(out);
  }
  std::string dh = fnv_hex(bytes);
  bytes.clear();
  fs::path dir = cache_root / dh;
  fs::create_directories(dir);
  fs::path step = dir / "design.step";
  std::error_code ec;
  if (!fs::exists(step)) fs::rename(tmp, step, ec);
  if (ec || fs::exists(tmp)) { fs::copy_file(tmp, step, fs::copy_options::skip_existing, ec); fs::remove(tmp, ec); }

  // results also depend on the engine's own code: a changed script must not serve old results
  std::string code;
  for (const char* n : {"tooling_lib.py", "lines.py", "blocks.py", "analyze.py"}) code += read_text_file(scripts / n);
  const std::string ver = fnv_hex(code).substr(0, 8);

  std::string script, result, body, center;
  if (kind == "lines") {
    script = "analyze.py"; result = (dir / ("lines_" + ver + ".json")).string();
  } else {
    body = opts.value("body", "");
    if (body.empty()) throw std::runtime_error("body is required");
    if (opts.contains("center") && opts["center"].is_array() && opts["center"].size() == 3) {
      std::ostringstream cs;
      cs << opts["center"][0].get<double>() << "," << opts["center"][1].get<double>() << "," << opts["center"][2].get<double>();
      center = cs.str();
    }
    script = "blocks.py"; result = (dir / ("blocks_" + fnv_hex(body + "|" + center) + "_" + ver + ".json")).string();
  }
  std::string key = dh + "|" + ver + "|" + kind + "|" + body + "|" + center;

  std::lock_guard<std::mutex> lock(tooling_mu_);
  for (auto& [id, j] : tooling_jobs_) {
    if (j.key == key && j.status != "error") return {{"jobId", id}, {"status", j.status}, {"progress", j.progress}, {"stage", j.stage}};
  }
  std::string job_id = gen_id("t_");
  ToolingJob job{job_id, key, "running", "Queued", 0, result, "", now_ms()};
  if (fs::exists(result)) { job.status = "done"; job.progress = 1; job.stage = "Cached"; }
  tooling_jobs_[job_id] = job;
  if (job.status == "done") return {{"jobId", job_id}, {"status", "done"}, {"progress", 1.0}, {"stage", "Cached"}};

  std::ostringstream cmd;
  cmd << "cd " << shell_quote(scripts.string()) << " && ";
  if (!wrapper.empty()) cmd << wrapper << " -- ";
  cmd << shell_quote(cadpy) << " " << shell_quote(script) << " " << shell_quote(step.string());
  if (kind == "blocks") cmd << " " << shell_quote(body);
  cmd << " " << shell_quote(result + ".part");
  if (kind == "blocks" && !center.empty()) cmd << " " << shell_quote(center);
  cmd << " 2>" << shell_quote(result + ".log");
  std::string cmds = cmd.str();
  std::thread([this, job_id, cmds, result]() {
    FILE* pipe = popen(cmds.c_str(), "r");
    if (pipe) {
      char buf[1024];
      while (std::fgets(buf, sizeof(buf), pipe) != nullptr) {
        std::string line = trim_str(buf);
        if (line.rfind("PROGRESS ", 0) == 0) {
          std::istringstream ls(line.substr(9));
          double f = 0; ls >> f;
          std::string stage; std::getline(ls, stage);
          std::lock_guard<std::mutex> l(tooling_mu_);
          auto it = tooling_jobs_.find(job_id);
          if (it != tooling_jobs_.end()) { it->second.progress = f; it->second.stage = trim_str(stage); }
        }
      }
    }
    int status = pipe ? pclose(pipe) : -1;
    int rc = (status != -1 && WIFEXITED(status)) ? WEXITSTATUS(status) : -1;
    std::error_code ec2;
    bool ok = rc == 0 && fs::exists(result + ".part");
    if (ok) fs::rename(result + ".part", result, ec2);
    std::lock_guard<std::mutex> l(tooling_mu_);
    auto it = tooling_jobs_.find(job_id);
    if (it == tooling_jobs_.end()) return;
    if (ok && !ec2) { it->second.status = "done"; it->second.progress = 1; it->second.stage = "Done"; }
    else {
      it->second.status = "error";
      it->second.error = last_non_empty_line(read_text_file(result + ".log"));
      if (it->second.error.empty()) it->second.error = "analysis failed (exit " + std::to_string(rc) + ")";
    }
  }).detach();
  return {{"jobId", job_id}, {"status", "running"}, {"progress", 0.0}, {"stage", "Queued"}};
}

nlohmann::json SessionManager::get_tooling_job(const std::string& job_id) const {
  std::lock_guard<std::mutex> lock(tooling_mu_);
  auto it = tooling_jobs_.find(job_id);
  if (it == tooling_jobs_.end()) throw std::runtime_error("Unknown tooling job");
  const auto& j = it->second;
  return {{"jobId", j.job_id}, {"status", j.status}, {"progress", j.progress}, {"stage", j.stage}, {"error", j.error}};
}

fs::path SessionManager::tooling_result_path(const std::string& job_id) const {
  std::lock_guard<std::mutex> lock(tooling_mu_);
  auto it = tooling_jobs_.find(job_id);
  if (it == tooling_jobs_.end() || it->second.status != "done") throw std::runtime_error("Result not ready");
  return fs::path(it->second.result_file);
}

}  // namespace mycad
