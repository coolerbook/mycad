// SPDX-License-Identifier: MIT
// Markups: notes pinned to a design (a face, edge or point, with the view they were made in and an
// optional picture with drawn arrows), with replies, a status and a product-development role.
// They are a layer beside the design, never written into the design file (the viewer stays view only).
// Stored as one JSON file per design under the markup folder (outside the workspace), pictures beside it.
#pragma once

#include <cstdint>
#include <filesystem>
#include <mutex>
#include <string>

#include <nlohmann/json.hpp>

namespace mycad {

// The CAD version a design path stands for, from its name ("lamp_v12.step") or else its nearest versioned folder
// ("v12/base.step"). family is the same for every version of one design; empty number (0, "") = no version in the path.
struct DesignVersion {
  int number = 0;
  std::string letter; // "b" of v14b
  std::string family;
  std::string label() const; // "V14b", or "" without a version
  bool operator<(const DesignVersion& o) const { return number != o.number ? number < o.number : letter < o.letter; }
};
DesignVersion version_of(const std::string& path);

class MarkupStore {
public:
  // dir: where markups are kept; people_file: optional JSON {"default": "Name", "people": {"<sign-in id>": "Name"}}
  MarkupStore(std::filesystem::path dir, std::filesystem::path people_file);

  // Display name for the person behind a request (sign-in id from the front door, or empty for the owner).
  std::string person(const std::string& signin) const;

  // file: workspace-relative design path; stamp: {mtimeMs, size} of the design now (to mark older markups)
  nlohmann::json list(const std::string& file, const nlohmann::json& stamp) const;
  // markups not yet resolved on earlier versions (or other copies of this version) of the same design
  nlohmann::json earlier(const std::string& file) const;
  nlohmann::json create(const std::string& file, const nlohmann::json& body, const std::string& author,
                        const nlohmann::json& stamp);
  // hub_id: the reply's id on the review hub, when it was posted there too
  nlohmann::json reply(const std::string& id, const std::string& text, const std::string& author, std::int64_t hub_id = 0);
  nlohmann::json get(const std::string& id) const;
  // remembers the review hub comment this markup was sent as
  nlohmann::json link_hub(const std::string& id, const nlohmann::json& hub, const std::string& author);
  // takes over the replies and the open/closed state of the markup's thread on the review hub
  nlohmann::json merge_hub(const std::string& id, const nlohmann::json& thread);
  std::filesystem::path picture_path(const std::string& id) const; // empty when it has none
  nlohmann::json update(const std::string& id, const nlohmann::json& body, const std::string& author);
  void remove(const std::string& id);
  // the picture of a markup (PNG bytes); false when it has none
  bool snapshot(const std::string& id, std::string& out) const;
  // every markup of every design, newest first (for the "All designs" list)
  nlohmann::json all(std::size_t limit = 300) const;

private:
  std::filesystem::path dir_;
  std::filesystem::path people_file_;
  mutable std::mutex mu_;

  std::filesystem::path file_for(const std::string& design) const;
  std::filesystem::path img_for(const std::string& id) const;
  bool store_picture(const std::string& id, const nlohmann::json& body) const; // body.snapshot: a PNG data URL
  nlohmann::json load(const std::filesystem::path& p) const;
  void save(const std::filesystem::path& p, const nlohmann::json& j) const;
  // finds the design file that holds markup id; returns the loaded document and the index
  bool find(const std::string& id, std::filesystem::path& p, nlohmann::json& doc, std::size_t& idx) const;
};

} // namespace mycad
