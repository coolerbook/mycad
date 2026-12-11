// SPDX-License-Identifier: MIT
#include "workspace_fs.hpp"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <fstream>
#include <random>
#include <sstream>
#include <stdexcept>
#include <unordered_set>

namespace mycad {
namespace fs = std::filesystem;

namespace {

std::string lower_ext(const fs::path& p) {
  std::string e = p.extension().string();
  std::transform(e.begin(), e.end(), e.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return e;
}

std::string sanitize_filename(const std::string& raw) {
  std::string name = fs::path(raw).filename().string();
  std::string out;
  out.reserve(name.size());
  for (unsigned char c : name) {
    if (c == '/' || c == '\\' || c < 0x20 || c == 0x7f) {
      out.push_back('_');
    } else {
      out.push_back(static_cast<char>(c));
    }
  }
  if (out.empty() || out == "." || out == "..") {
    out = "upload.bin";
  }
  return out;
}

std::string random_hex(std::size_t bytes = 12) {
  static thread_local std::mt19937_64 rng(std::random_device{}());
  static const char* hex = "0123456789abcdef";
  std::string out;
  out.reserve(bytes * 2);
  for (std::size_t i = 0; i < bytes; ++i) {
    auto v = static_cast<unsigned char>(rng() & 0xff);
    out.push_back(hex[v >> 4]);
    out.push_back(hex[v & 0x0f]);
  }
  return out;
}

bool is_ignored_dir(const std::string& name) {
  static const std::unordered_set<std::string> kIgnored = {
      ".git", "node_modules", ".venv", "venv", "__pycache__", ".obsidian",
      ".claude", ".claude-shared", ".DS_Store", ".Trash"};
  return kIgnored.count(name) > 0;
}

} // namespace

WorkspaceFS::WorkspaceFS(fs::path root) : root_(fs::weakly_canonical(root)) {
  if (!fs::exists(root_) || !fs::is_directory(root_)) {
    throw std::runtime_error("Workspace root does not exist or is not a directory: " + root_.string());
  }
  std::error_code ec;
  fs::create_directories(uploads_dir(), ec);
}

bool WorkspaceFS::is_sw_converted_file(const fs::path& p) {
  static const std::unordered_set<std::string> kSwExts = {
      ".x_t", ".x_b", ".xmt_txt", ".xmt_bin",
      ".sldprt", ".sldasm",
      ".sat", ".sab",
      ".catpart", ".catproduct",
      ".prt", ".asm",
      ".par", ".psm",
      ".jt", ".vda"};
  return kSwExts.count(lower_ext(p)) > 0;
}

bool WorkspaceFS::is_native_sw_file(const fs::path& p) {
  const std::string e = lower_ext(p);
  return e == ".sldprt" || e == ".sldasm";
}

bool WorkspaceFS::is_supported_cad_file(const fs::path& p) {
  static const std::unordered_set<std::string> kExts = {
      ".mitcad", ".step", ".stp", ".iges", ".igs", ".brep", ".brp",
      ".stl", ".obj", ".glb", ".gltf", ".3mf",
      ".f3d", ".f3z", ".fcstd", ".ipt", ".iam",
      ".ifc", ".ifczip", ".rvt", ".rfa",
      ".sc", ".solidcraft", ".dwg", ".3dm", ".serp"};
  return kExts.count(lower_ext(p)) > 0 || is_sw_converted_file(p);
}

std::int64_t WorkspaceFS::file_mtime_ms(const fs::path& p) {
  std::error_code ec;
  auto ft = fs::last_write_time(p, ec);
  if (ec) return 0;
  auto sctp = std::chrono::time_point_cast<std::chrono::milliseconds>(
      ft - fs::file_time_type::clock::now() + std::chrono::system_clock::now());
  return sctp.time_since_epoch().count();
}

fs::path WorkspaceFS::resolve(const std::string& rel_path, bool must_exist) const {
  std::string cleaned = rel_path;
  while (!cleaned.empty() && cleaned.front() == '/') {
    cleaned.erase(cleaned.begin());
  }
  fs::path candidate = cleaned.empty() ? root_ : (root_ / fs::path(cleaned));
  fs::path norm = fs::weakly_canonical(candidate);

  // Strict containment check
  auto root_it = root_.begin();
  auto norm_it = norm.begin();
  for (; root_it != root_.end(); ++root_it, ++norm_it) {
    if (norm_it == norm.end() || *root_it != *norm_it) {
      throw std::runtime_error("Path escapes workspace root: " + rel_path);
    }
  }
  if (must_exist && !fs::exists(norm)) {
    throw std::runtime_error("Path not found: " + rel_path);
  }
  return norm;
}

std::string WorkspaceFS::to_relative(const fs::path& abs_path) const {
  std::error_code ec;
  fs::path rel = fs::relative(fs::weakly_canonical(abs_path), root_, ec);
  if (ec || rel == ".") return "";
  return rel.generic_string();
}

nlohmann::json WorkspaceFS::list_dir(const std::string& rel_path) const {
  fs::path dir = resolve(rel_path, true);
  if (!fs::is_directory(dir)) {
    throw std::runtime_error("Not a directory: " + rel_path);
  }

  nlohmann::json dirs = nlohmann::json::array();
  nlohmann::json files = nlohmann::json::array();
  bool is_mitcad_project = fs::exists(dir / ".mitcad" / "project.json");

  std::error_code ec;
  for (const auto& entry : fs::directory_iterator(dir, ec)) {
    const std::string name = entry.path().filename().string();
    if (name.empty() || (name[0] == '.' && name != ".mitcad")) continue;
    if (is_ignored_dir(name)) continue;

    std::error_code st_ec;
    bool is_dir = entry.is_directory(st_ec);
    if (st_ec) continue;

    if (is_dir) {
      bool sub_proj = fs::exists(entry.path() / ".mitcad" / "project.json", st_ec);
      dirs.push_back({
          {"name", name},
          {"path", to_relative(entry.path())},
          {"kind", "dir"},
          {"isProject", sub_proj},
          {"mtimeMs", file_mtime_ms(entry.path())},
      });
    } else if (entry.is_regular_file(st_ec)) {
      bool cad = is_supported_cad_file(entry.path());
      auto sz = entry.file_size(st_ec);
      files.push_back({
          {"name", name},
          {"path", to_relative(entry.path())},
          {"kind", "file"},
          {"ext", lower_ext(entry.path())},
          {"cad", cad},
          {"size", st_ec ? 0 : sz},
          {"mtimeMs", file_mtime_ms(entry.path())},
      });
    }
  }

  auto by_name = [](const nlohmann::json& a, const nlohmann::json& b) {
    return a["name"].get<std::string>() < b["name"].get<std::string>();
  };
  std::sort(dirs.begin(), dirs.end(), by_name);
  std::sort(files.begin(), files.end(), by_name);

  nlohmann::json entries = nlohmann::json::array();
  for (auto& d : dirs) entries.push_back(std::move(d));
  for (auto& f : files) entries.push_back(std::move(f));

  return {
      {"path", to_relative(dir)},
      {"isProject", is_mitcad_project},
      {"entries", std::move(entries)},
  };
}

nlohmann::json WorkspaceFS::search_cad_files(const std::string& query, std::size_t limit) const {
  std::string q = query;
  std::transform(q.begin(), q.end(), q.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });

  nlohmann::json results = nlohmann::json::array();
  std::error_code ec;
  fs::recursive_directory_iterator it(
      root_, fs::directory_options::skip_permission_denied, ec);
  fs::recursive_directory_iterator end;

  while (it != end && results.size() < limit) {
    const fs::path& p = it->path();
    const std::string name = p.filename().string();
    if (it->is_directory(ec)) {
      if ((!name.empty() && name[0] == '.') || is_ignored_dir(name) || it.depth() > 5) {
        it.disable_recursion_pending();
      }
    } else if (it->is_regular_file(ec) && is_supported_cad_file(p)) {
      std::string rel = to_relative(p);
      std::string low = rel;
      std::transform(low.begin(), low.end(), low.begin(),
                     [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
      if (q.empty() || low.find(q) != std::string::npos) {
        std::error_code sz_ec;
        results.push_back({
            {"name", name},
            {"path", rel},
            {"ext", lower_ext(p)},
            {"size", it->file_size(sz_ec)},
            {"mtimeMs", file_mtime_ms(p)},
        });
      }
    }
    it.increment(ec);
    if (ec) {
      ec.clear();
      break;
    }
  }
  return {{"query", query}, {"results", std::move(results)}};
}

nlohmann::json WorkspaceFS::init_upload(const std::string& filename, std::uint64_t total_bytes,
                                        const std::string& target_dir) {
  fs::path dest_dir = target_dir.empty() ? uploads_dir() : resolve(target_dir, false);
  fs::create_directories(dest_dir);

  std::string safe = sanitize_filename(filename);
  std::string id = random_hex(12);
  fs::path temp_path = dest_dir / (".part_" + id + "_" + safe);
  fs::path final_path = dest_dir / safe;

  // Avoid overwriting an existing file silently by adding a numeric suffix if needed
  if (fs::exists(final_path)) {
    std::string stem = final_path.stem().string();
    std::string ext = final_path.extension().string();
    for (int i = 1; i < 10000; ++i) {
      fs::path cand = dest_dir / (stem + "_" + std::to_string(i) + ext);
      if (!fs::exists(cand)) {
        final_path = cand;
        break;
      }
    }
  }

  std::ofstream out(temp_path, std::ios::binary | std::ios::trunc);
  if (!out) {
    throw std::runtime_error("Cannot create upload staging file");
  }
  out.close();

  std::lock_guard<std::mutex> lock(upload_mu_);
  uploads_[id] = UploadState{id, safe, temp_path, final_path, total_bytes, 0};

  return {
      {"uploadId", id},
      {"path", to_relative(final_path)},
      {"chunkSize", 32 * 1024 * 1024},
  };
}

nlohmann::json WorkspaceFS::append_chunk(const std::string& upload_id, std::uint64_t offset,
                                         const char* data, std::size_t len) {
  fs::path temp_path;
  {
    std::lock_guard<std::mutex> lock(upload_mu_);
    auto it = uploads_.find(upload_id);
    if (it == uploads_.end()) {
      throw std::runtime_error("Unknown uploadId");
    }
    temp_path = it->second.temp_path;
  }

  std::fstream out(temp_path, std::ios::binary | std::ios::in | std::ios::out);
  if (!out) {
    throw std::runtime_error("Failed to open upload staging file");
  }
  out.seekp(static_cast<std::streamoff>(offset));
  out.write(data, static_cast<std::streamsize>(len));
  if (!out) {
    throw std::runtime_error("Failed writing upload chunk");
  }
  out.flush();

  std::uint64_t received = 0;
  {
    std::lock_guard<std::mutex> lock(upload_mu_);
    auto it = uploads_.find(upload_id);
    if (it != uploads_.end()) {
      it->second.received_bytes = std::max(it->second.received_bytes, offset + len);
      received = it->second.received_bytes;
    }
  }
  return {{"uploadId", upload_id}, {"received", received}};
}

nlohmann::json WorkspaceFS::complete_upload(const std::string& upload_id) {
  UploadState st;
  {
    std::lock_guard<std::mutex> lock(upload_mu_);
    auto it = uploads_.find(upload_id);
    if (it == uploads_.end()) {
      throw std::runtime_error("Unknown uploadId");
    }
    st = it->second;
    uploads_.erase(it);
  }
  fs::rename(st.temp_path, st.final_path);
  std::error_code ec;
  auto sz = fs::file_size(st.final_path, ec);
  return {
      {"path", to_relative(st.final_path)},
      {"name", st.final_path.filename().string()},
      {"size", ec ? 0 : sz},
      {"cad", is_supported_cad_file(st.final_path)},
  };
}

} // namespace mycad
