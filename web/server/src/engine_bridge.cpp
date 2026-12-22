// SPDX-License-Identifier: MIT
#include "engine_bridge.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <fstream>
#include <functional>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <unordered_map>

#include <BRepAdaptor_Curve.hxx>
#include <GCPnts_QuasiUniformDeflection.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Edge.hxx>

#include "mitcad/geometry/persist.hpp"
#include "mitcad/geometry/query.hpp"
#include "mitcad/geometry/shape.hpp"

namespace mycad {
namespace fs = std::filesystem;

namespace {

std::string lower_ext(const fs::path& p) {
  std::string e = p.extension().string();
  std::transform(e.begin(), e.end(), e.begin(),
                 [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  return e;
}

nlohmann::json parse_json_or_wrap(const std::string& raw) {
  if (raw.empty()) return nlohmann::json::object();
  try {
    return nlohmann::json::parse(raw);
  } catch (...) {
    return {{"raw", raw}};
  }
}

// A field that may be text, a list of ids (joined with '/') or missing.
std::string text_of(const nlohmann::json& j, const char* key, const std::string& fallback = "") {
  auto it = j.find(key);
  if (it == j.end() || it->is_null()) return fallback;
  if (it->is_string()) return it->get<std::string>();
  if (it->is_array()) {
    std::string out;
    for (const auto& x : *it) {
      if (!out.empty()) out.push_back('/');
      out += x.is_string() ? x.get<std::string>() : x.dump();
    }
    return out;
  }
  return it->dump();
}

bool flag_of(const nlohmann::json& j, const char* key, bool fallback) {
  auto it = j.find(key);
  return (it != j.end() && it->is_boolean()) ? it->get<bool>() : fallback;
}

std::array<double, 16> parse_transform_col_major(const nlohmann::json& jt) {
  // Identity default
  std::array<double, 16> m = {1, 0, 0, 0,
                              0, 1, 0, 0,
                              0, 0, 1, 0,
                              0, 0, 0, 1};
  if (!jt.is_array()) return m;

  // Row-major 4x4 (or 3x4) array of rows -> transpose to column-major for Three.js Matrix4
  if (!jt.empty() && jt[0].is_array()) {
    const std::size_t rows = std::min<std::size_t>(jt.size(), 4);
    for (std::size_t r = 0; r < rows; ++r) {
      const std::size_t cols = std::min<std::size_t>(jt[r].size(), 4);
      for (std::size_t c = 0; c < cols; ++c) {
        m[c * 4 + r] = jt[r][c].get<double>();
      }
    }
    return m;
  }
  // Flat 16-element row-major array
  if (jt.size() == 16) {
    for (std::size_t r = 0; r < 4; ++r) {
      for (std::size_t c = 0; c < 4; ++c) {
        m[c * 4 + r] = jt[r * 4 + c].get<double>();
      }
    }
  }
  return m;
}

std::unordered_map<std::string, std::array<float, 4>> build_appearance_colors(
    const mitcad::Document& doc) {
  std::unordered_map<std::string, std::array<float, 4>> map;
  try {
    auto apps = EngineBridge::run_query(doc, {{"query", "appearances"}});
    auto ingest = [&](const nlohmann::json& arr) {
      if (!arr.is_array()) return;
      for (const auto& item : arr) {
        if (!item.is_object() || !item.contains("id")) continue;
        std::string id = item["id"].get<std::string>();
        std::array<float, 4> col{0.72f, 0.76f, 0.82f, 1.0f};
        if (item.contains("base_color") && item["base_color"].is_array() &&
            item["base_color"].size() >= 3) {
          col[0] = item["base_color"][0].get<float>();
          col[1] = item["base_color"][1].get<float>();
          col[2] = item["base_color"][2].get<float>();
        }
        if (item.contains("opacity") && item["opacity"].is_number()) {
          col[3] = item["opacity"].get<float>();
        }
        map[id] = col;
      }
    };
    if (apps.is_array()) {
      ingest(apps);
    } else if (apps.is_object()) {
      if (apps.contains("library")) ingest(apps["library"]);
      if (apps.contains("document")) ingest(apps["document"]);
      if (apps.contains("appearances")) ingest(apps["appearances"]);
    }
  } catch (...) {
  }
  return map;
}

// One line per stage of an opening in the server log, so that a slow one says where its time went.
class StageLog {
public:
  explicit StageLog(std::string name) : name_(std::move(name)), last_(std::chrono::steady_clock::now()) {}
  void stage(const char* what) {
    const auto now = std::chrono::steady_clock::now();
    std::cerr << "open " << name_ << ": " << what << " " << std::chrono::duration<double>(now - last_).count() << " s" << std::endl;
    last_ = now;
  }

private:
  std::string name_;
  std::chrono::steady_clock::time_point last_;
};

// Results that took at least this long to compute are kept (quicker ones when small), as mitcad-cli does.
constexpr double kStoreMinMs = 100.0;

// Where finished shapes are kept between openings: MYCAD_RESULT_STORE ("off" for none), else the user's cache folder.
std::string result_store_dir() {
  if (const char* dir = std::getenv("MYCAD_RESULT_STORE")) {
    const std::string set(dir);
    return set == "off" ? std::string() : set;
  }
  const char* home = std::getenv("HOME");
  return home != nullptr ? (fs::path(home) / "Library/Caches/mycad/results").string() : std::string();
}

// The most disk they may take (MYCAD_RESULT_STORE_MB); the ones used longest ago go first.
std::uint64_t result_store_budget_mb() {
  if (const char* mb = std::getenv("MYCAD_RESULT_STORE_MB")) {
    const long value = std::strtol(mb, nullptr, 10);
    if (value > 0) return static_cast<std::uint64_t>(value);
  }
  return 2048;
}

} // namespace

void EngineBridge::init_memory_guard(double limit_mib) {
  mitcad::guard_command_memory(limit_mib);
}

rust::Box<mitcad::Document> EngineBridge::new_document(const std::string& unit) {
  if (unit.empty() || unit == "mm") {
    return mitcad::new_design_document();
  }
  return mitcad::new_design_document_in(unit);
}

OpenResult EngineBridge::open_or_import(const fs::path& abs_path, const nlohmann::json& options) {
  const std::string ext = lower_ext(abs_path);
  const std::string path_str = abs_path.string();
  std::string opts_str = options.is_object() ? options.dump() : "{}";

  if (ext == ".mitcad") {
    auto doc = mitcad::load_design(path_str);
    // Finished shapes kept from earlier openings, also those of linked files (a cache, never the design file).
    const std::string store = result_store_dir();
    if (!store.empty()) {
      doc->set_result_store(store, mitcad::geometry::kernel_build_id(), abs_path.filename().string());
    }
    StageLog log(abs_path.filename().string());
    std::string base = abs_path.parent_path().string();
    if (base.empty()) base = ".";
    try {
      doc->command(nlohmann::json({{"cmd", "update_links"}, {"base", base}}).dump());
    } catch (...) {
    }
    log.stage("links");
    auto recomputed = parse_json_or_wrap(std::string(doc->command(R"({"cmd":"recompute"})")));
    try {
      doc->command(R"({"cmd":"build_upgrade"})");
    } catch (...) {
    }
    if (!store.empty()) {
      doc->persist_results(kStoreMinMs);
      mitcad::result_store_gc(store, result_store_budget_mb());
    }
    log.stage("recompute and keep");
    return OpenResult{std::move(doc), recomputed, "mitcad"};
  }

  auto doc = mitcad::new_design_document();
  nlohmann::json report = nlohmann::json::object();

  if (ext == ".f3d" || ext == ".f3z") {
    bool bodies_only = options.value("bodiesOnly", false);
    if (bodies_only) {
      report = parse_json_or_wrap(std::string(doc->import_f3d(path_str, opts_str)));
    } else {
      report = parse_json_or_wrap(std::string(doc->import_f3d_timeline(path_str, opts_str)));
    }
  } else if (ext == ".fcstd") {
    report = parse_json_or_wrap(std::string(doc->import_fcstd(path_str, opts_str)));
  } else if (ext == ".ipt") {
    report = parse_json_or_wrap(std::string(doc->import_ipt(path_str, opts_str)));
  } else if (ext == ".iam") {
    report = parse_json_or_wrap(std::string(doc->import_iam(path_str, opts_str)));
  } else if (ext == ".ifc" || ext == ".ifczip") {
    report = parse_json_or_wrap(std::string(doc->import_ifc(path_str, opts_str)));
  } else if (ext == ".rvt" || ext == ".rfa") {
    report = parse_json_or_wrap(std::string(doc->import_rvt(path_str, opts_str)));
  } else if (ext == ".sc" || ext == ".solidcraft") {
    report = parse_json_or_wrap(std::string(doc->import_solidcraft(path_str, opts_str)));
  } else if (ext == ".dwg") {
    report = parse_json_or_wrap(std::string(doc->import_dwg(path_str, opts_str)));
  } else if (ext == ".sldprt" || ext == ".sldasm") {
    // Native reader (MitCad 0.87+). Its options struct refuses unknown fields, so none are passed.
    report = parse_json_or_wrap(std::string(doc->import_sldprt(path_str, "{}")));
    // Accept only a clean import: every check passed and at least one body. Otherwise the caller
    // falls back to the remote converter.
    if (report.contains("checks") && report["checks"].is_array()) {
      for (const auto& c : report["checks"]) {
        if (c.is_object() && !c.value("pass", true)) {
          throw std::runtime_error("native import check failed: " + c.value("name", std::string("check")));
        }
      }
    }
    auto bodies = parse_json_or_wrap(std::string(doc->query(R"({"query":"bodies"})")));
    const auto& list = bodies.is_object() && bodies.contains("bodies") ? bodies["bodies"] : bodies;
    if (!list.is_array() || list.empty()) throw std::runtime_error("native import gave no bodies");
  } else if (ext == ".3dm") {
    report = parse_json_or_wrap(std::string(doc->import_3dm(path_str, opts_str)));
  } else {
    // Generic MitCad import_file: .step, .stp, .iges, .igs, .brep, .brp, .stl, .obj, .glb, .gltf, .3mf, .serp
    nlohmann::json cmd = {{"cmd", "import_file"}, {"path", path_str}};
    if (options.contains("unit_mm")) cmd["unit_mm"] = options["unit_mm"];
    if (options.contains("structure")) cmd["structure"] = options["structure"];
    report = parse_json_or_wrap(std::string(doc->command(cmd.dump())));
  }

  return OpenResult{std::move(doc), report, ext.empty() ? "unknown" : ext.substr(1)};
}

void EngineBridge::save_document(const mitcad::Document& doc, const fs::path& abs_path) {
  doc.save_design(abs_path.string(), "auto");
}

nlohmann::json EngineBridge::run_command(mitcad::Document& doc, const nlohmann::json& cmd) {
  std::string out(doc.command(cmd.dump()));
  return parse_json_or_wrap(out);
}

nlohmann::json EngineBridge::run_query(const mitcad::Document& doc, const nlohmann::json& query) {
  std::string out(doc.query(query.dump()));
  return parse_json_or_wrap(out);
}

nlohmann::json EngineBridge::run_preview(mitcad::Document& doc, const nlohmann::json& cmd) {
  std::string out(doc.preview(cmd.dump()));
  return parse_json_or_wrap(out);
}

void EngineBridge::clear_preview(mitcad::Document& doc) {
  doc.clear_preview();
}

nlohmann::json EngineBridge::run_analysis(const mitcad::Document& doc, const nlohmann::json& query) {
  std::string out(doc.analysis(query.dump(), true));
  return parse_json_or_wrap(out);
}

namespace {

// The bodies with their volume, area, centre, box and face and edge counts, as the `bodies` query with `properties`
// gives them. Measuring a large assembly takes a minute, so what was measured is kept per body version (a version
// changes with the shape) in one file per design beside the finished shapes; only new shapes are measured.
nlohmann::json measured_bodies(const mitcad::Document& doc, const std::string& design) {
  auto bodies = EngineBridge::run_query(doc, {{"query", "bodies"}, {"versions", true}});
  if (!bodies.is_array()) return bodies;

  const std::string build = mitcad::geometry::kernel_build_id();
  const std::string store = design.empty() ? std::string() : result_store_dir();
  fs::path file;
  nlohmann::json known = nlohmann::json::object();
  if (!store.empty()) {
    std::ostringstream name;
    name << std::hex << std::hash<std::string>{}(design) << ".json";
    file = fs::path(store) / "properties" / name.str();
    try {
      std::ifstream in(file);
      auto kept = in ? nlohmann::json::parse(in) : nlohmann::json::object();
      if (kept.value("build", std::string()) == build && kept["bodies"].is_object()) known = std::move(kept["bodies"]);
    } catch (...) {
    }
  }

  nlohmann::json now = nlohmann::json::object();
  bool measured = false;
  for (auto& body : bodies) {
    const std::string version = text_of(body, "version");
    nlohmann::json props;
    if (!version.empty() && known.contains(version)) {
      props = known[version];
    } else {
      try {
        auto shape = doc.body_shape(text_of(body, "uid"));
        if (!shape) continue;
        const auto mass = mitcad::geometry::mass_properties(*shape);
        props = {{"volume", mass.volume},
                 {"area", mass.area},
                 {"center", {mass.center.X(), mass.center.Y(), mass.center.Z()}},
                 {"faces", shape->face_count()},
                 {"edges", shape->edge_count()}};
        const auto box = mitcad::geometry::bounding_box(*shape);
        if (!box.empty) {
          props["bbox"] = {{"min", {box.min.X(), box.min.Y(), box.min.Z()}}, {"max", {box.max.X(), box.max.Y(), box.max.Z()}}};
        }
      } catch (...) {
        continue; // listed without its measures
      }
      measured = true;
    }
    body.update(props);
    if (!version.empty()) now[version] = std::move(props);
  }

  if (measured && !file.empty()) {
    std::error_code ec;
    fs::create_directories(file.parent_path(), ec);
    const fs::path tmp = file.string() + ".tmp";
    {
      std::ofstream out(tmp);
      out << nlohmann::json({{"build", build}, {"bodies", std::move(now)}}).dump();
    }
    fs::rename(tmp, file, ec);
  }
  return bodies;
}

} // namespace

nlohmann::json EngineBridge::full_state(const mitcad::Document& doc, const std::string& design) {
  StageLog log(design.empty() ? "design" : design);
  auto safe_q = [&](const nlohmann::json& q) -> nlohmann::json {
    try {
      return run_query(doc, q);
    } catch (const std::exception& e) {
      return {{"error", e.what()}};
    }
  };
  auto safe_a = [&](const nlohmann::json& q) -> nlohmann::json {
    try {
      return run_analysis(doc, q);
    } catch (const std::exception& e) {
      return {{"error", e.what()}};
    }
  };

  nlohmann::json bodies;
  try {
    bodies = measured_bodies(doc, design);
  } catch (const std::exception& e) {
    bodies = {{"error", e.what()}};
  }
  log.stage("measure bodies");

  return {
      {"document", safe_q({{"query", "document"}})},
      {"timeline", safe_q({{"query", "timeline"}})},
      {"parameters", safe_q({{"query", "parameters"}})},
      {"bodies", bodies},
      {"components", safe_q({{"query", "components"}})},
      {"instances", safe_q({{"query", "instances"}, {"hidden", true}})},
      {"profiles", safe_q({{"query", "profiles"}})},
      {"joints", safe_q({{"query", "joints"}})},
      {"drawings", safe_q({{"query", "drawings"}})},
      {"explodeViews", safe_q({{"query", "explode_views"}})},
      {"namedViews", safe_q({{"query", "named_views"}})},
      {"datums", safe_a({{"query", "datums"}, {"origin", true}})},
  };
}

std::string EngineBridge::build_mesh_packet(const mitcad::Document& doc, MeshTier tier,
                                            bool include_preview) {
  auto doc_info = run_query(doc, {{"query", "document"}});
  std::uint64_t rev = doc_info.value("revision", static_cast<std::uint64_t>(0));

  auto bodies_json = run_query(doc, {{"query", "bodies"}});
  auto instances_json = run_query(doc, {{"query", "instances"}, {"hidden", true}});
  auto app_colors = build_appearance_colors(doc);

  static const std::array<std::array<float, 4>, 8> kPalette = {{
      {0.58f, 0.67f, 0.78f, 1.0f},
      {0.76f, 0.64f, 0.52f, 1.0f},
      {0.55f, 0.73f, 0.63f, 1.0f},
      {0.73f, 0.58f, 0.68f, 1.0f},
      {0.62f, 0.71f, 0.76f, 1.0f},
      {0.78f, 0.73f, 0.56f, 1.0f},
      {0.65f, 0.63f, 0.78f, 1.0f},
      {0.58f, 0.75f, 0.73f, 1.0f},
  }};

  std::vector<BodyRenderInput> bodies;
  std::size_t color_idx = 0;

  if (bodies_json.is_array()) {
    for (const auto& jb : bodies_json) {
      std::string uid = text_of(jb, "uid");
      if (uid.empty()) continue;

      BodyRenderInput bi;
      bi.uid = uid;
      bi.name = text_of(jb, "name", uid);
      bi.component = text_of(jb, "component", "C0");
      bi.visible = flag_of(jb, "visible", true);
      bi.is_mesh = flag_of(jb, "mesh", false);
      bi.color = kPalette[color_idx++ % kPalette.size()];

      if (jb.contains("appearance") && jb["appearance"].is_string()) {
        auto it = app_colors.find(jb["appearance"].get<std::string>());
        if (it != app_colors.end()) bi.color = it->second;
      }

      std::shared_ptr<mitcad::geometry::Shape> shp;
      if (include_preview) {
        shp = doc.preview_body_shape(uid);
      }
      if (!shp) {
        shp = doc.body_shape(uid);
      }
      bi.shape = shp;
      bodies.push_back(std::move(bi));
    }
  }

  // Optional transient preview tool body
  if (include_preview) {
    auto tool = doc.preview_tool_shape();
    if (tool && !tool->occt().IsNull()) {
      BodyRenderInput ti;
      ti.uid = "__preview_tool__";
      ti.name = "Preview";
      ti.component = "C0";
      ti.visible = true;
      ti.color = {0.22f, 0.65f, 0.98f, 0.55f};
      ti.shape = tool;
      bodies.push_back(std::move(ti));
    }
  }

  std::vector<OccurrenceRenderInput> instances;
  if (instances_json.is_array()) {
    for (const auto& ji : instances_json) {
      OccurrenceRenderInput oi;
      oi.body_uid = text_of(ji, "body");
      oi.occurrence_path = text_of(ji, "path");
      oi.occurrence_name = text_of(ji, "occurrence");
      oi.component = text_of(ji, "component", "C0");
      oi.visible = flag_of(ji, "visible", true);
      if (ji.contains("transform")) {
        oi.matrix_col_major = parse_transform_col_major(ji["transform"]);
      }
      if (!oi.body_uid.empty()) {
        instances.push_back(std::move(oi));
      }
    }
  }

  // Fallback if instances query returned empty (e.g., single root bodies)
  if (instances.empty()) {
    for (const auto& b : bodies) {
      OccurrenceRenderInput oi;
      oi.body_uid = b.uid;
      oi.component = b.component;
      oi.visible = b.visible;
      instances.push_back(std::move(oi));
    }
  } else if (include_preview) {
    for (const auto& b : bodies) {
      if (b.uid == "__preview_tool__") {
        OccurrenceRenderInput oi;
        oi.body_uid = b.uid;
        oi.component = "C0";
        oi.visible = true;
        instances.push_back(std::move(oi));
      }
    }
  }

  return build_mcg1_packet(bodies, instances, tier, rev);
}

nlohmann::json EngineBridge::exact_section(const mitcad::Document& doc,
                                           const std::array<double, 3>& origin,
                                           const std::array<double, 3>& normal,
                                           const std::vector<std::string>& body_uids) {
  nlohmann::json q = {
      {"query", "section"},
      {"plane", {{"origin", {origin[0], origin[1], origin[2]}},
                 {"normal", {normal[0], normal[1], normal[2]}}}},
      {"world", true},
  };
  if (!body_uids.empty()) {
    q["bodies"] = body_uids;
  }
  nlohmann::json summary = run_analysis(doc, q);

  // Extract 3D polylines of the exact section intersection curves for crisp overlay rendering
  nlohmann::json loops = nlohmann::json::array();
  if (summary.contains("bodies") && summary["bodies"].is_array()) {
    for (const auto& sb : summary["bodies"]) {
      if (text_of(sb, "clip") != "cut") continue;
      std::string buid = text_of(sb, "uid", text_of(sb, "body"));
      if (buid.empty()) continue;

      nlohmann::json req = {
          {"shape", "section"},
          {"plane", q["plane"]},
          {"body", buid},
          {"curves", true},
      };
      if (sb.contains("occurrence") && sb["occurrence"].is_string() &&
          !sb["occurrence"].get<std::string>().empty()) {
        req["occurrence"] = sb["occurrence"];
      }
      try {
        auto shp = doc.analysis_shape(req.dump());
        if (!shp || shp->occt().IsNull()) continue;
        for (TopExp_Explorer exp(shp->occt(), TopAbs_EDGE); exp.More(); exp.Next()) {
          const TopoDS_Edge& edge = TopoDS::Edge(exp.Current());
          BRepAdaptor_Curve c(edge);
          GCPnts_QuasiUniformDeflection disc(c, 0.05);
          nlohmann::json pts = nlohmann::json::array();
          if (disc.IsDone() && disc.NbPoints() >= 2) {
            for (int i = 1; i <= disc.NbPoints(); ++i) {
              gp_Pnt p = disc.Value(i);
              pts.push_back({p.X(), p.Y(), p.Z()});
            }
          }
          if (!pts.empty()) {
            loops.push_back({{"body", buid}, {"points", std::move(pts)}});
          }
        }
      } catch (const std::exception& e) {
        summary["curvesError"] = e.what();
      }
    }
  }
  summary["curves3d"] = std::move(loops);
  return summary;
}

nlohmann::json EngineBridge::project_vcs(const fs::path& abs_path, const nlohmann::json& vcs_cmd) {
  auto proj = mitcad::open_project(abs_path.string());
  std::string out(proj->command(vcs_cmd.dump()));
  return parse_json_or_wrap(out);
}

} // namespace mycad
