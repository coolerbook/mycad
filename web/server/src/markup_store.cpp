// SPDX-License-Identifier: MIT
#include "markup_store.hpp"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <fstream>
#include <random>
#include <set>
#include <sstream>
#include <stdexcept>
#include <vector>

namespace fs = std::filesystem;
using json = nlohmann::json;

namespace mycad {

namespace {

const std::set<std::string> kRoles = {"", "PRD", "ID", "ME", "EE", "SW", "SCM"};
const std::set<std::string> kStatus = {"open", "addressed", "resolved"};

std::int64_t now_ms() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string hex64(std::uint64_t v) {
  static const char* d = "0123456789abcdef";
  std::string s(16, '0');
  for (int i = 15; i >= 0; --i, v >>= 4) s[i] = d[v & 15];
  return s;
}

// FNV-1a: a stable name for a design path's markup file.
std::uint64_t fnv(const std::string& s) {
  std::uint64_t h = 1469598103934665603ULL;
  for (unsigned char c : s) {
    h ^= c;
    h *= 1099511628211ULL;
  }
  return h;
}

std::string new_id() {
  static std::mt19937_64 rng{std::random_device{}()};
  return "m" + hex64(static_cast<std::uint64_t>(now_ms())).substr(5) + hex64(rng()).substr(0, 6);
}

bool valid_id(const std::string& id) {
  if (id.size() < 4 || id.size() > 40 || id[0] != 'm') return false;
  return std::all_of(id.begin() + 1, id.end(), [](char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); });
}

std::string clip_text(const json& v, std::size_t max) {
  std::string s = v.is_string() ? v.get<std::string>() : "";
  if (s.size() > max) s.resize(max);
  return s;
}

bool b64decode(const std::string& in, std::string& out) {
  static int T[256];
  static bool init = false;
  if (!init) {
    std::fill(std::begin(T), std::end(T), -1);
    const char* a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (int i = 0; i < 64; ++i) T[static_cast<unsigned char>(a[i])] = i;
    init = true;
  }
  out.clear();
  int val = 0, bits = -8;
  for (unsigned char c : in) {
    if (c == '=') break;
    if (T[c] < 0) {
      if (c == '\n' || c == '\r' || c == ' ') continue;
      return false;
    }
    val = (val << 6) + T[c];
    bits += 6;
    if (bits >= 0) {
      out.push_back(static_cast<char>((val >> bits) & 0xFF));
      bits -= 8;
    }
  }
  return true;
}

// Only plain numbers and short strings go into a stored target / view.
json clean(const json& v, int depth = 0) {
  if (depth > 4) return nullptr;
  if (v.is_number() || v.is_boolean() || v.is_null()) return v;
  if (v.is_string()) return clip_text(v, 300);
  if (v.is_array()) {
    json a = json::array();
    for (std::size_t i = 0; i < v.size() && i < 2000; ++i) a.push_back(clean(v[i], depth + 1));
    return a;
  }
  if (v.is_object()) {
    json o = json::object();
    for (auto it = v.begin(); it != v.end(); ++it)
      if (it.key().size() <= 40 && o.size() < 40) o[it.key()] = clean(it.value(), depth + 1);
    return o;
  }
  return nullptr;
}

} // namespace

DesignVersion version_of(const std::string& path) {
  // Every "v<number><letter?>" standing on its own becomes "v#"; the last one in the file name, else in the folders, counts.
  struct Hit { int n; std::string letter; };
  auto alnum = [](char c) { return std::isalnum(static_cast<unsigned char>(c)) != 0; };
  auto digit = [](char c) { return c >= '0' && c <= '9'; };
  auto scan = [&](const std::string& s, std::string& out) {
    std::vector<Hit> hits;
    for (std::size_t i = 0; i < s.size();) {
      std::size_t j = i + 1;
      if ((s[i] == 'v' || s[i] == 'V') && (i == 0 || !alnum(s[i - 1]))) {
        while (j < s.size() && digit(s[j]) && j - i <= 3) ++j;
        std::size_t k = j;
        if (k < s.size() && std::isalpha(static_cast<unsigned char>(s[k]))) ++k;
        if (j > i + 1 && (k == s.size() || !alnum(s[k]))) {
          std::string letter = s.substr(j, k - j);
          for (char& c : letter) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
          hits.push_back({std::stoi(s.substr(i + 1, j - i - 1)), letter});
          out += "v#";
          i = k;
          continue;
        }
      }
      out += static_cast<char>(std::tolower(static_cast<unsigned char>(s[i++])));
    }
    return hits;
  };
  const fs::path p(path);
  std::string name, folder;
  auto in_name = scan(p.stem().string(), name), in_folder = scan(p.parent_path().string(), folder);
  DesignVersion v;
  if (in_name.empty() && in_folder.empty()) {
    v.family = folder + "/" + name;
    return v;
  }
  const Hit& h = in_name.empty() ? in_folder.back() : in_name.back();
  v.number = h.n;
  v.letter = h.letter;
  // A telling name ("wall-clock_v3") is the same design wherever its versions are kept in the project; "v3" alone is not.
  std::string bare = name;
  for (std::size_t at; (at = bare.find("v#")) != std::string::npos;) bare.erase(at, 2);
  const auto letters = std::count_if(bare.begin(), bare.end(), [](unsigned char c) { return std::isalpha(c) != 0; });
  v.family = !in_name.empty() && letters >= 4 ? folder.substr(0, folder.find('/')) + "//" + name : folder + "/" + name;
  return v;
}

std::string DesignVersion::label() const { return number || !letter.empty() ? "V" + std::to_string(number) + letter : ""; }

MarkupStore::MarkupStore(fs::path dir, fs::path people_file) : dir_(std::move(dir)), people_file_(std::move(people_file)) {
  std::error_code ec;
  fs::create_directories(dir_ / "designs", ec);
  fs::create_directories(dir_ / "img", ec);
}

std::string MarkupStore::person(const std::string& signin) const {
  std::ifstream in(people_file_);
  json p = json::object();
  if (in) {
    try {
      in >> p;
    } catch (...) {
      p = json::object();
    }
  }
  if (!p.is_object()) p = json::object();
  if (!signin.empty() && p.contains("people") && p["people"].is_object() && p["people"].contains(signin) && p["people"][signin].is_string())
    return p["people"][signin].get<std::string>();
  if (!signin.empty()) {
    auto at = signin.find('@');
    return at == std::string::npos ? signin : signin.substr(0, at);
  }
  return p.value("default", std::string("Owner"));
}

fs::path MarkupStore::file_for(const std::string& design) const {
  return dir_ / "designs" / (hex64(fnv(design)) + ".json");
}
fs::path MarkupStore::img_for(const std::string& id) const { return dir_ / "img" / (id + ".png"); }

bool MarkupStore::store_picture(const std::string& id, const json& body) const {
  if (!body.contains("snapshot") || !body["snapshot"].is_string()) return false;
  const std::string s = body["snapshot"].get<std::string>();
  const std::string head = "data:image/png;base64,";
  std::string png;
  if (s.rfind(head, 0) != 0 || !b64decode(s.substr(head.size()), png)) return false;
  if (png.size() <= 8 || png.size() >= 12 * 1024 * 1024 || png.compare(1, 3, "PNG") != 0) return false;
  std::ofstream out(img_for(id), std::ios::binary | std::ios::trunc);
  out.write(png.data(), static_cast<std::streamsize>(png.size()));
  return static_cast<bool>(out);
}

json MarkupStore::load(const fs::path& p) const {
  std::ifstream in(p);
  if (!in) return json::object();
  try {
    json j;
    in >> j;
    return j.is_object() ? j : json::object();
  } catch (...) {
    return json::object();
  }
}

void MarkupStore::save(const fs::path& p, const json& j) const {
  fs::path tmp = p;
  tmp += ".tmp";
  {
    std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
    if (!out) throw std::runtime_error("cannot write markups");
    out << j.dump(1);
  }
  fs::rename(tmp, p);
}

json MarkupStore::list(const std::string& file, const json& stamp) const {
  std::lock_guard<std::mutex> lk(mu_);
  json d = load(file_for(file));
  json out = json::array();
  for (auto m : d.value("markups", json::array())) {
    // made on an older copy of the design: the file changed since
    const json& s = m.value("stamp", json::object());
    m["older"] = stamp.is_object() && s.is_object() && !s.empty() && s.value("mtimeMs", 0LL) != stamp.value("mtimeMs", 0LL);
    m["version"] = version_of(file).label();
    out.push_back(m);
  }
  return out;
}

json MarkupStore::earlier(const std::string& file) const {
  const DesignVersion now = version_of(file);
  json out = json::array();
  if (now.label().empty()) return out;
  std::lock_guard<std::mutex> lk(mu_);
  std::error_code ec;
  for (auto& e : fs::directory_iterator(dir_ / "designs", ec)) {
    if (e.path().extension() != ".json") continue;
    json d = load(e.path());
    const std::string other = d.value("file", "");
    if (other.empty() || other == file) continue;
    const DesignVersion v = version_of(other);
    if (v.family != now.family || now < v) continue;
    for (auto m : d.value("markups", json::array())) {
      if (m.value("status", "") == "resolved") continue;
      m["version"] = v.label();
      out.push_back(m);
    }
  }
  std::sort(out.begin(), out.end(), [](const json& a, const json& b) { return a.value("created", 0LL) < b.value("created", 0LL); });
  return out;
}

json MarkupStore::create(const std::string& file, const json& body, const std::string& author, const json& stamp) {
  std::string text = clip_text(body.value("text", json()), 4000);
  std::string role = clip_text(body.value("role", json("")), 8);
  if (text.empty() && !body.contains("snapshot")) throw std::runtime_error("A markup needs a note or a picture");
  if (!kRoles.count(role)) throw std::runtime_error("Unknown role " + role);
  std::lock_guard<std::mutex> lk(mu_);
  fs::path p = file_for(file);
  json d = load(p);
  if (!d.contains("markups")) d = {{"file", file}, {"next", 1}, {"markups", json::array()}};
  // native: the comment of the design file itself (MitCad's "C1") that this markup carries to the reviewers
  json native = clean(body.value("native", json()));
  if (native.is_object())
    for (auto& x : d["markups"])
      if (x.contains("native") && x["native"] == native) return x; // one layer entry for each comment
  json m = {
      {"id", new_id()},
      {"n", d.value("next", 1)},
      {"file", file},
      {"created", now_ms()},
      {"updated", now_ms()},
      {"author", author},
      {"text", text},
      {"role", role},
      {"status", "open"},
      {"target", clean(body.value("target", json()))},
      {"view", clean(body.value("view", json()))},
      {"strokes", clean(body.value("strokes", json::array()))},
      {"stamp", stamp},
      {"replies", json::array()},
      {"log", json::array({{{"at", now_ms()}, {"by", author}, {"what", "created"}}})},
      {"hasSnapshot", false},
  };
  if (native.is_object()) m["native"] = native;
  if (store_picture(m["id"].get<std::string>(), body)) m["hasSnapshot"] = true;
  d["next"] = d.value("next", 1) + 1;
  d["markups"].push_back(m);
  save(p, d);
  return m;
}

bool MarkupStore::find(const std::string& id, fs::path& p, json& doc, std::size_t& idx) const {
  if (!valid_id(id)) return false;
  std::error_code ec;
  for (auto& e : fs::directory_iterator(dir_ / "designs", ec)) {
    if (e.path().extension() != ".json") continue;
    json d = load(e.path());
    auto& ms = d["markups"];
    if (!ms.is_array()) continue;
    for (std::size_t i = 0; i < ms.size(); ++i)
      if (ms[i].value("id", "") == id) {
        p = e.path();
        doc = std::move(d);
        idx = i;
        return true;
      }
  }
  return false;
}

json MarkupStore::reply(const std::string& id, const std::string& text_in, const std::string& author, std::int64_t hub_id) {
  std::string text = clip_text(json(text_in), 4000);
  if (text.empty()) throw std::runtime_error("Empty reply");
  std::lock_guard<std::mutex> lk(mu_);
  fs::path p;
  json d;
  std::size_t i = 0;
  if (!find(id, p, d, i)) throw std::out_of_range("No such markup");
  auto& m = d["markups"][i];
  if (hub_id)
    for (auto& r : m["replies"])
      if (r.value("hubId", 0LL) == hub_id) return m; // a refresh brought it in first
  json r = {{"author", author}, {"text", text}, {"created", now_ms()}};
  if (hub_id) r["hubId"] = hub_id;
  m["replies"].push_back(r);
  m["updated"] = now_ms();
  save(p, d);
  return m;
}

json MarkupStore::update(const std::string& id, const json& body, const std::string& author) {
  std::lock_guard<std::mutex> lk(mu_);
  fs::path p;
  json d;
  std::size_t i = 0;
  if (!find(id, p, d, i)) throw std::out_of_range("No such markup");
  auto& m = d["markups"][i];
  auto log = [&](const std::string& what) { m["log"].push_back({{"at", now_ms()}, {"by", author}, {"what", what}}); };
  if (body.contains("status")) {
    std::string s = clip_text(body["status"], 12);
    if (!kStatus.count(s)) throw std::runtime_error("Unknown status " + s);
    const std::string in = version_of(clip_text(body.value("seenIn", json("")), 1000)).label(); // the version open when it was pressed
    if (s != m.value("status", "")) log((s == "open" ? "reopened" : s) + (in.empty() ? "" : " in " + in));
    m["status"] = s;
  }
  if (body.contains("stillOpenIn")) { // looked at on a newer version: the point still stands there
    const std::string in = version_of(clip_text(body["stillOpenIn"], 1000)).label();
    if (in.empty()) throw std::runtime_error("That design has no version in its name");
    if (m.value("checkedIn", "") != in) log("still open in " + in);
    m["checkedIn"] = in;
  }
  if (body.contains("role")) {
    std::string r = clip_text(body["role"], 8);
    if (!kRoles.count(r)) throw std::runtime_error("Unknown role " + r);
    if (r != m.value("role", "")) log(r.empty() ? "unassigned" : "passed to " + r);
    m["role"] = r;
  }
  if (body.contains("text")) {
    std::string t = clip_text(body["text"], 4000);
    if (t != m.value("text", "")) log("edited");
    m["text"] = t;
  }
  if (store_picture(id, body)) m["hasSnapshot"] = true;
  m["updated"] = now_ms();
  save(p, d);
  return m;
}

json MarkupStore::get(const std::string& id) const {
  std::lock_guard<std::mutex> lk(mu_);
  fs::path p;
  json d;
  std::size_t i = 0;
  if (!find(id, p, d, i)) throw std::out_of_range("No such markup");
  return d["markups"][i];
}

fs::path MarkupStore::picture_path(const std::string& id) const {
  std::error_code ec;
  return valid_id(id) && fs::exists(img_for(id), ec) ? img_for(id) : fs::path();
}

json MarkupStore::link_hub(const std::string& id, const json& hub, const std::string& author) {
  std::lock_guard<std::mutex> lk(mu_);
  fs::path p;
  json d;
  std::size_t i = 0;
  if (!find(id, p, d, i)) throw std::out_of_range("No such markup");
  auto& m = d["markups"][i];
  m["hub"] = clean(hub);
  m["hub"]["sent"] = now_ms();
  m["log"].push_back({{"at", now_ms()}, {"by", author}, {"what", "sent to the review hub, " + hub.value("project", "") + " " + hub.value("space", "")}});
  m["updated"] = now_ms();
  save(p, d);
  return m;
}

json MarkupStore::merge_hub(const std::string& id, const json& thread) {
  std::lock_guard<std::mutex> lk(mu_);
  fs::path p;
  json d;
  std::size_t i = 0;
  if (!find(id, p, d, i)) throw std::out_of_range("No such markup");
  auto& m = d["markups"][i];
  const json before = m;
  if (thread.contains("replies")) {
    std::set<std::int64_t> have, there;
    for (auto& r : thread["replies"]) there.insert(r.value("id", 0LL));
    json keep = json::array();
    for (auto& r : m["replies"]) {
      auto h = r.value("hubId", 0LL);
      if (h && !there.count(h)) continue; // taken back on the hub
      if (h) have.insert(h);
      keep.push_back(r);
    }
    for (auto& r : thread["replies"])
      if (!have.count(r.value("id", 0LL)))
        keep.push_back({{"author", clip_text(r.value("author", json()), 120)}, {"text", clip_text(r.value("text", json()), 4000)},
                        {"created", r.value("created", 0LL)}, {"hubId", r.value("id", 0LL)}, {"files", r.value("files", 0)}, {"fromHub", true}});
    std::stable_sort(keep.begin(), keep.end(), [](const json& a, const json& b) { return a.value("created", 0LL) < b.value("created", 0LL); });
    m["replies"] = keep;
  }
  // Only a change on the hub moves the status here, so "addressed" (a state of this viewer) is not lost at each refresh.
  auto closed = [](const std::string& s) { return s == "resolved" || s == "declined" || s == "duplicate"; };
  const std::string was = m["hub"].value("status", "open"), now = clip_text(thread.value("status", json("open")), 20);
  if (closed(was) != closed(now)) {
    m["status"] = closed(now) ? "resolved" : "open";
    std::string by = clip_text(thread.value("resolved_by", json("")), 120), why = clip_text(thread.value("reason", json("")), 500);
    m["log"].push_back({{"at", now_ms()}, {"by", by.empty() ? "Review hub" : by},
                        {"what", (closed(now) ? now : std::string("reopened")) + " on the review hub" + (why.empty() ? "" : ": " + why)}});
  }
  m["hub"]["status"] = now;
  if (m == before) return m;
  m["updated"] = now_ms();
  save(p, d);
  return m;
}

void MarkupStore::remove(const std::string& id) {
  std::lock_guard<std::mutex> lk(mu_);
  fs::path p;
  json d;
  std::size_t i = 0;
  if (!find(id, p, d, i)) throw std::out_of_range("No such markup");
  d["markups"].erase(i);
  save(p, d);
  std::error_code ec;
  fs::remove(img_for(id), ec);
}

bool MarkupStore::snapshot(const std::string& id, std::string& out) const {
  if (!valid_id(id)) return false;
  std::ifstream in(img_for(id), std::ios::binary);
  if (!in) return false;
  std::ostringstream ss;
  ss << in.rdbuf();
  out = ss.str();
  return true;
}

json MarkupStore::all(std::size_t limit) const {
  std::lock_guard<std::mutex> lk(mu_);
  json out = json::array();
  std::error_code ec;
  for (auto& e : fs::directory_iterator(dir_ / "designs", ec)) {
    if (e.path().extension() != ".json") continue;
    json d = load(e.path());
    for (auto& m : d.value("markups", json::array())) {
      json s = m;
      s.erase("strokes");
      s.erase("view");
      s["version"] = version_of(m.value("file", "")).label();
      out.push_back(s);
    }
  }
  std::sort(out.begin(), out.end(), [](const json& a, const json& b) { return a.value("updated", 0LL) > b.value("updated", 0LL); });
  if (out.size() > limit) out.erase(out.begin() + static_cast<std::ptrdiff_t>(limit), out.end());
  return out;
}

} // namespace mycad
