// SPDX-License-Identifier: MIT
#pragma once

#include <cstdint>
#include <filesystem>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

#include <nlohmann/json.hpp>

namespace mycad {

struct UploadState {
  std::string id;
  std::string filename;
  std::filesystem::path temp_path;
  std::filesystem::path final_path;
  std::uint64_t total_bytes = 0;
  std::uint64_t received_bytes = 0;
};

class WorkspaceFS {
public:
  explicit WorkspaceFS(std::filesystem::path root);

  const std::filesystem::path& root() const { return root_; }
  std::filesystem::path uploads_dir() const { return root_ / "_mycad_uploads"; }

  // Resolves a relative path safely inside root_. Throws std::runtime_error on escape.
  std::filesystem::path resolve(const std::string& rel_path, bool must_exist = true) const;
  std::string to_relative(const std::filesystem::path& abs_path) const;

  // Lists directory entries (CAD files + subdirectories + MitCad project markers).
  nlohmann::json list_dir(const std::string& rel_path) const;

  // Search CAD files recursively (bounded count) for quick-open palette.
  nlohmann::json search_cad_files(const std::string& query, std::size_t limit = 60) const;

  // Chunked resumable upload helpers (supports >100 MB files through Cloudflare).
  nlohmann::json init_upload(const std::string& filename, std::uint64_t total_bytes,
                             const std::string& target_dir = "");
  nlohmann::json append_chunk(const std::string& upload_id, std::uint64_t offset,
                              const char* data, std::size_t len);
  nlohmann::json complete_upload(const std::string& upload_id);

  static bool is_supported_cad_file(const std::filesystem::path& p);
  static bool is_sw_converted_file(const std::filesystem::path& p);
  // .sldprt / .sldasm: read by MitCad itself since 0.87; the converter is only the fallback.
  static bool is_native_sw_file(const std::filesystem::path& p);
  static std::int64_t file_mtime_ms(const std::filesystem::path& p);

private:
  std::filesystem::path root_;
  mutable std::mutex upload_mu_;
  std::unordered_map<std::string, UploadState> uploads_;
};

} // namespace mycad
