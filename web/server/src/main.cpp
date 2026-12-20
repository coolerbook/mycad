// SPDX-License-Identifier: MIT
// mitcad-webd: Native headless HTTP/SSE + MCG1 binary mesh server for MyCAD.
// Binds strictly to 127.0.0.1 (exposed externally ONLY via Cloudflare Tunnel + Access).

#include <atomic>
#include <chrono>
#include <cmath>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <thread>

#include <httplib.h>
#include <nlohmann/json.hpp>

#include "engine_bridge.hpp"
#include "markup_store.hpp"
#include "mitcad/geometry/persist.hpp"
#include "mycad_build_info.hpp"
#include "session_manager.hpp"
#include "workspace_fs.hpp"

namespace fs = std::filesystem;
using json = nlohmann::json;

namespace {

httplib::Server* g_server = nullptr;

void handle_signal(int) {
  if (g_server) g_server->stop();
}

void send_json(httplib::Response& res, const json& body, int status = 200) {
  res.status = status;
  res.set_content(body.dump(), "application/json; charset=utf-8");
}

void send_error(httplib::Response& res, int status, const std::string& msg) {
  send_json(res, {{"error", msg}}, status);
}

json parse_body(const httplib::Request& req) {
  if (req.body.empty()) return json::object();
  return json::parse(req.body);
}

std::string mime_for_ext(const std::string& ext) {
  if (ext == ".html") return "text/html; charset=utf-8";
  if (ext == ".js" || ext == ".mjs") return "application/javascript; charset=utf-8";
  if (ext == ".css") return "text/css; charset=utf-8";
  if (ext == ".svg") return "image/svg+xml";
  if (ext == ".png") return "image/png";
  if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
  if (ext == ".pdf") return "application/pdf";
  if (ext == ".json") return "application/json; charset=utf-8";
  if (ext == ".webmanifest") return "application/manifest+json; charset=utf-8";
  if (ext == ".wasm") return "application/wasm";
  if (ext == ".usdz") return "model/vnd.usdz+zip";
  if (ext == ".glb") return "model/gltf-binary";
  if (ext == ".step" || ext == ".stp") return "application/step";
  if (ext == ".stl") return "model/stl";
  if (ext == ".3mf") return "model/3mf";
  if (ext == ".dxf") return "image/vnd.dxf";
  return "application/octet-stream";
}

bool read_file_bytes(const fs::path& p, std::string& out) {
  std::ifstream in(p, std::ios::binary);
  if (!in) return false;
  std::ostringstream ss;
  ss << in.rdbuf();
  out = ss.str();
  return true;
}

} // namespace

int main(int argc, char** argv) {
  std::string host = "127.0.0.1";
  int port = 8795;
  const char* home_env = std::getenv("HOME");
  const fs::path home = home_env ? home_env : ".";
  fs::path workspace = home / "Working_Directory";
  fs::path static_dir = home / "src/mycad/web/client/dist";
  std::string mitcad_cli = "/Applications/Mitcad.app/Contents/MacOS/mitcad-cli";
  std::string sw_converter = (home / "src/mycad/web/server/scripts/sw_to_step.py").string();
  double memory_limit_mib = 12288.0;
  bool read_only = false;       // --read-only: view, measure, section and export only
  double idle_exit_min = 0.0;
  fs::path markup_dir = home / "Library/Application Support/mycad/markups"; // --markup-dir: markups live here, never in the workspace   // --idle-exit N: after N idle minutes with designs open, exit so the memory goes back (launchd restarts it)

  for (int i = 1; i < argc; ++i) {
    std::string arg = argv[i];
    auto next = [&](const char* flag) -> std::string {
      if (i + 1 >= argc) {
        std::cerr << "Missing value for " << flag << "\n";
        std::exit(2);
      }
      return argv[++i];
    };
    if (arg == "--host") {
      host = next("--host");
    } else if (arg == "--port") {
      port = std::stoi(next("--port"));
    } else if (arg == "--workspace") {
      workspace = next("--workspace");
    } else if (arg == "--static-dir") {
      static_dir = next("--static-dir");
    } else if (arg == "--mitcad-cli") {
      mitcad_cli = next("--mitcad-cli");
    } else if (arg == "--sw-converter") {
      sw_converter = next("--sw-converter");
    } else if (arg == "--memory-limit") {
      memory_limit_mib = std::stod(next("--memory-limit"));
    } else if (arg == "--read-only") {
      read_only = true;
    } else if (arg == "--markup-dir") {
      markup_dir = next("--markup-dir");
    } else if (arg == "--idle-exit") {
      idle_exit_min = std::stod(next("--idle-exit"));
    } else if (arg == "--smoke") {
      auto doc = mycad::EngineBridge::new_document("mm");
      auto res = mycad::EngineBridge::run_command(*doc, json::parse(R"({"cmd":"add_feature","def":
          {"type":"box","plane":"xy","corner":[0,0],"length":40,"width":30,"height":20,"operation":"new_body"}})"));
      auto pkt = mycad::EngineBridge::build_mesh_packet(*doc, mycad::MeshTier::Final);
      auto props = mycad::EngineBridge::run_query(*doc, json::parse(R"({"query":"bodies","properties":true})"));
      std::cout << "result: " << res.dump() << "\nbodies: " << props.dump() << "\nMCG1 bytes=" << pkt.size() << "\n";
      if (!props.is_array() || props.size() != 1 || std::abs(props[0].value("volume", 0.0) - 24000.0) > 1e-6) {
        std::cerr << "mitcad-webd smoke FAILED\n";
        return 1;
      }
      std::cout << "mitcad-webd smoke OK\n";
      return 0;
    } else if (arg == "--help" || arg == "-h") {
      std::cout << "usage: mitcad-webd [--host 127.0.0.1] [--port 8795] "
                   "[--workspace DIR] [--static-dir DIR] [--mitcad-cli PATH] "
                   "[--memory-limit MiB] [--read-only] [--idle-exit MINUTES] [--smoke]\n";
      return 0;
    }
  }

  mycad::EngineBridge::init_memory_guard(memory_limit_mib);
  mycad::WorkspaceFS wfs(workspace);
  mycad::SessionManager sessions(wfs, mitcad_cli, sw_converter);
  mycad::MarkupStore markups(markup_dir, home / ".config/mycad/people.json");

  httplib::Server svr;
  svr.set_payload_max_length(96ULL * 1024 * 1024); // 96 MiB max single request (chunks are 32 MiB)
  svr.set_read_timeout(300, 0);
  svr.set_write_timeout(300, 0);

  // Activity clock: every request but the health probe counts as use.
  static std::atomic<std::int64_t> last_use{0};
  auto now_s = []() {
    return std::chrono::duration_cast<std::chrono::seconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
  };
  last_use = now_s();
  svr.set_pre_routing_handler([&](const httplib::Request& req, httplib::Response&) {
    if (req.path != "/api/v1/health") last_use = now_s();
    return httplib::Server::HandlerResponse::Unhandled;
  });
  if (idle_exit_min > 0) {
    std::thread([&, idle_exit_min]() {
      for (;;) {
        std::this_thread::sleep_for(std::chrono::seconds(30));
        if (now_s() - last_use.load() < static_cast<std::int64_t>(idle_exit_min * 60)) continue;
        if (sessions.list_sessions().empty()) continue; // nothing held: stay up
        std::cout << "idle for " << idle_exit_min << " min with designs open: exiting to release memory\n" << std::flush;
        std::_Exit(0);
      }
    }).detach();
  }
  auto refuse_edit = [&](httplib::Response& res) {
    if (!read_only) return false;
    send_error(res, 403, "This MyCAD is view only");
    return true;
  };

  // Health & system diagnostics
  svr.Get("/api/v1/health", [&](const httplib::Request&, httplib::Response& res) {
    auto mem = mitcad::geometry::process_memory();
    send_json(res, {
        {"ok", true},
        {"version", MYCAD_VERSION},
        {"mitcadVersion", MITCAD_UPSTREAM_VERSION},
        {"upstreamTag", MITCAD_UPSTREAM_TAG},
        {"gitDescribe", MYCAD_GIT_DESCRIBE},
        {"gitCommit", MYCAD_GIT_COMMIT},
        {"builtAt", MYCAD_BUILD_DATE},
        {"kernelBuildId", mitcad::geometry::kernel_build_id()},
        {"rssMiB", static_cast<double>(mem.resident) / (1024.0 * 1024.0)},
        {"workspace", wfs.root().string()},
        {"sessions", sessions.list_sessions().size()},
        {"readOnly", read_only},
        {"idleExitMin", idle_exit_min},
    });
  });

  // Workspace browsing & CAD file search
  svr.Get("/api/v1/workspace/tree", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      std::string rel = req.has_param("path") ? req.get_param_value("path") : "";
      send_json(res, wfs.list_dir(rel));
    } catch (const std::exception& e) {
      send_error(res, 400, e.what());
    }
  });

  svr.Get("/api/v1/workspace/search", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      std::string q = req.has_param("q") ? req.get_param_value("q") : "";
      send_json(res, wfs.search_cad_files(q, 80));
    } catch (const std::exception& e) {
      send_error(res, 400, e.what());
    }
  });

  // Markups: notes pinned to a design, with replies, status and a PD role. A layer beside the design,
  // so they are allowed in --read-only (the design file is never touched).
  auto who = [&](const httplib::Request& req) { return markups.person(req.get_header_value("X-MyCAD-User")); };
  auto stamp_of = [&](const std::string& rel) {
    fs::path p = wfs.resolve(rel, true);
    std::error_code ec;
    auto size = fs::is_regular_file(p, ec) ? static_cast<std::int64_t>(fs::file_size(p, ec)) : 0;
    return json{{"mtimeMs", mycad::WorkspaceFS::file_mtime_ms(p)}, {"size", size}};
  };
  auto markup_error = [&](httplib::Response& res, const std::exception& e) {
    send_error(res, dynamic_cast<const std::out_of_range*>(&e) ? 404 : 400, e.what());
  };
  svr.Get("/api/v1/markups", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      if (!req.has_param("file")) return send_json(res, {{"me", who(req)}, {"markups", markups.all()}});
      std::string rel = req.get_param_value("file");
      send_json(res, {{"me", who(req)}, {"markups", markups.list(rel, stamp_of(rel))}});
    } catch (const std::exception& e) {
      markup_error(res, e);
    }
  });
  svr.Post("/api/v1/markups", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      json body = parse_body(req);
      std::string rel = body.value("file", "");
      if (rel.empty()) return send_error(res, 400, "file missing");
      send_json(res, markups.create(rel, body, who(req), stamp_of(rel)));
    } catch (const std::exception& e) {
      markup_error(res, e);
    }
  });
  svr.Post(R"(/api/v1/markups/(m[0-9a-f]+)/reply)", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      send_json(res, markups.reply(req.matches[1], parse_body(req).value("text", ""), who(req)));
    } catch (const std::exception& e) {
      markup_error(res, e);
    }
  });
  svr.Post(R"(/api/v1/markups/(m[0-9a-f]+))", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      send_json(res, markups.update(req.matches[1], parse_body(req), who(req)));
    } catch (const std::exception& e) {
      markup_error(res, e);
    }
  });
  svr.Delete(R"(/api/v1/markups/(m[0-9a-f]+))", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      markups.remove(req.matches[1]);
      send_json(res, {{"ok", true}});
    } catch (const std::exception& e) {
      markup_error(res, e);
    }
  });
  svr.Get(R"(/api/v1/markups/(m[0-9a-f]+)/snapshot)", [&](const httplib::Request& req, httplib::Response& res) {
    std::string png;
    if (!markups.snapshot(req.matches[1], png)) return send_error(res, 404, "No picture");
    res.set_header("Cache-Control", "private, max-age=86400");
    res.set_content(png, "image/png");
  });

  // Chunked resumable uploads
  svr.Post("/api/v1/uploads/init", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      auto b = parse_body(req);
      std::string filename = b.at("filename").get<std::string>();
      std::uint64_t total = b.value("totalBytes", static_cast<std::uint64_t>(0));
      std::string target_dir = b.value("targetDir", "");
      send_json(res, wfs.init_upload(filename, total, target_dir));
    } catch (const std::exception& e) {
      send_error(res, 400, e.what());
    }
  });

  svr.Post(R"(/api/v1/uploads/([a-f0-9]+)/chunk)",
           [&](const httplib::Request& req, httplib::Response& res) {
             try {
               std::string uid = req.matches[1];
               std::uint64_t offset = req.has_param("offset")
                                          ? std::stoull(req.get_param_value("offset"))
                                          : 0;
               send_json(res, wfs.append_chunk(uid, offset, req.body.data(), req.body.size()));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  svr.Post(R"(/api/v1/uploads/([a-f0-9]+)/complete)",
           [&](const httplib::Request& req, httplib::Response& res) {
             try {
               std::string uid = req.matches[1];
               send_json(res, wfs.complete_upload(uid));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Async SolidWorks-to-STEP conversion for formats like .x_t, .sldprt, .sldasm, .sat, .catpart, etc.
  svr.Post("/api/v1/convert", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      auto b = parse_body(req);
      std::string rel = b.at("path").get<std::string>();
      send_json(res, sessions.start_convert(rel));
    } catch (const std::exception& e) {
      send_error(res, 400, e.what());
    }
  });

  svr.Get(R"(/api/v1/converts/([a-zA-Z0-9_]+))",
          [&](const httplib::Request& req, httplib::Response& res) {
            try {
              send_json(res, sessions.get_convert_job(req.matches[1]));
            } catch (const std::exception& e) {
              send_error(res, 404, e.what());
            }
          });

  // Sessions CRUD
  svr.Get("/api/v1/sessions", [&](const httplib::Request&, httplib::Response& res) {
    send_json(res, {{"sessions", sessions.list_sessions()}});
  });

  svr.Post("/api/v1/sessions", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      auto b = parse_body(req);
      std::shared_ptr<mycad::CadSession> sess;
      if (b.contains("path") && b["path"].is_string() && !b["path"].get<std::string>().empty()) {
        auto opts = b.value("options", json::object());
        sess = sessions.open_file(b["path"].get<std::string>(), opts);
      } else {
        if (refuse_edit(res)) return;
        std::string name = b.value("name", "Untitled.mitcad");
        std::string unit = b.value("unit", "mm");
        sess = sessions.create_empty(name, unit);
      }

      json state;
      {
        std::lock_guard<std::mutex> lock(sess->doc_mu);
        state = mycad::EngineBridge::full_state(*sess->doc);
      }
      send_json(res, {
          {"sessionId", sess->id},
          {"name", sess->name},
          {"path", sess->source_rel_path},
          {"format", sess->source_format},
          {"importReport", sess->import_report},
          {"state", std::move(state)},
      });
    } catch (const std::exception& e) {
      send_error(res, 400, e.what());
    }
  });

  svr.Delete(R"(/api/v1/sessions/([a-zA-Z0-9_]+))",
             [&](const httplib::Request& req, httplib::Response& res) {
               bool ok = sessions.close_session(req.matches[1]);
               send_json(res, {{"closed", ok}}, ok ? 200 : 404);
             });

  // Document full state
  svr.Get(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/state)",
          [&](const httplib::Request& req, httplib::Response& res) {
            auto sess = sessions.get(req.matches[1]);
            if (!sess) return send_error(res, 404, "Session not found");
            try {
              std::lock_guard<std::mutex> lock(sess->doc_mu);
              send_json(res, mycad::EngineBridge::full_state(*sess->doc));
            } catch (const std::exception& e) {
              send_error(res, 500, e.what());
            }
          });

  // Binary MCG1 face/edge/vertex-indexed mesh
  svr.Get(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/mesh)",
          [&](const httplib::Request& req, httplib::Response& res) {
            auto sess = sessions.get(req.matches[1]);
            if (!sess) return send_error(res, 404, "Session not found");
            try {
              std::string tier_s = req.has_param("tier") ? req.get_param_value("tier") : "final";
              bool preview = req.has_param("preview") && req.get_param_value("preview") == "1";
              auto tier = (tier_s == "preview") ? mycad::MeshTier::Preview : mycad::MeshTier::Final;
              std::string pkt;
              {
                std::lock_guard<std::mutex> lock(sess->doc_mu);
                pkt = mycad::EngineBridge::build_mesh_packet(*sess->doc, tier, preview);
              }
              res.status = 200;
              res.set_content(std::move(pkt), "application/octet-stream");
            } catch (const std::exception& e) {
              send_error(res, 500, e.what());
            }
          });

  // Execute any MitCad core/model-api JSON command (or array of commands)
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/command)",
           [&](const httplib::Request& req, httplib::Response& res) {
             if (refuse_edit(res)) return;
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               auto cmd = parse_body(req);
               bool include_state = !req.has_param("state") || req.get_param_value("state") != "0";
               json result;
               json state;
               {
                 std::lock_guard<std::mutex> lock(sess->doc_mu);
                 result = mycad::EngineBridge::run_command(*sess->doc, cmd);
                 if (include_state) {
                   state = mycad::EngineBridge::full_state(*sess->doc);
                 }
               }
               sess->emit("changed", {{"result", result}});
               json resp = {{"result", std::move(result)}};
               if (include_state) resp["state"] = std::move(state);
               send_json(res, resp);
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Execute any MitCad JSON query
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/query)",
           [&](const httplib::Request& req, httplib::Response& res) {
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               auto q = parse_body(req);
               std::lock_guard<std::mutex> lock(sess->doc_mu);
               send_json(res, mycad::EngineBridge::run_query(*sess->doc, q));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Transient preview (does not touch undo stack)
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/preview)",
           [&](const httplib::Request& req, httplib::Response& res) {
             if (refuse_edit(res)) return;
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               auto cmd = parse_body(req);
               std::lock_guard<std::mutex> lock(sess->doc_mu);
               if (cmd.value("clear", false)) {
                 mycad::EngineBridge::clear_preview(*sess->doc);
                 send_json(res, {{"cleared", true}});
               } else {
                 auto out = mycad::EngineBridge::run_preview(*sess->doc, cmd);
                 send_json(res, {{"preview", std::move(out)}});
               }
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Exact B-Rep measurement & analysis (measure, properties, interference, datums)
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/measure)",
           [&](const httplib::Request& req, httplib::Response& res) {
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               auto q = parse_body(req);
               if (!q.contains("query")) q["query"] = "measure";
               std::lock_guard<std::mutex> lock(sess->doc_mu);
               send_json(res, mycad::EngineBridge::run_analysis(*sess->doc, q));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Exact OCCT B-Rep section cut (area, perimeter, 3D intersection curves)
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/section)",
           [&](const httplib::Request& req, httplib::Response& res) {
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               auto b = parse_body(req);
               auto o = b.at("origin");
               auto n = b.at("normal");
               std::array<double, 3> origin{o[0].get<double>(), o[1].get<double>(), o[2].get<double>()};
               std::array<double, 3> normal{n[0].get<double>(), n[1].get<double>(), n[2].get<double>()};
               std::vector<std::string> bodies;
               if (b.contains("bodies") && b["bodies"].is_array()) {
                 for (const auto& x : b["bodies"]) bodies.push_back(x.get<std::string>());
               }
               std::lock_guard<std::mutex> lock(sess->doc_mu);
               send_json(res, mycad::EngineBridge::exact_section(*sess->doc, origin, normal, bodies));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Sketch query shortcut
  svr.Get(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/sketch/([a-zA-Z0-9_]+))",
          [&](const httplib::Request& req, httplib::Response& res) {
            auto sess = sessions.get(req.matches[1]);
            if (!sess) return send_error(res, 404, "Session not found");
            try {
              std::lock_guard<std::mutex> lock(sess->doc_mu);
              send_json(res, mycad::EngineBridge::run_query(
                                 *sess->doc, {{"query", "sketch"}, {"uid", std::string(req.matches[2])}}));
            } catch (const std::exception& e) {
              send_error(res, 400, e.what());
            }
          });

  // Save .mitcad to workspace (with optimistic mtime conflict check)
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/save)",
           [&](const httplib::Request& req, httplib::Response& res) {
             if (refuse_edit(res)) return;
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               auto b = parse_body(req);
               std::string target = b.value("path", sess->source_rel_path);
               bool force = b.value("force", false);
               if (target.empty()) {
                 return send_error(res, 400, "Specify a target path ending in .mitcad");
               }
               if (fs::path(target).extension() != ".mitcad") {
                 target += ".mitcad";
               }
               fs::path abs = wfs.resolve(target, false);
               fs::create_directories(abs.parent_path());

               if (!force && sess->source_rel_path == wfs.to_relative(abs) &&
                   sess->source_mtime_ms > 0 && fs::exists(abs)) {
                 auto disk_mtime = mycad::WorkspaceFS::file_mtime_ms(abs);
                 if (disk_mtime > sess->source_mtime_ms + 500) {
                   return send_error(
                       res, 409,
                       "File was modified on disk (e.g. by desktop MitCad). Pass force=true to overwrite.");
                 }
               }

               {
                 std::lock_guard<std::mutex> lock(sess->doc_mu);
                 mycad::EngineBridge::save_document(*sess->doc, abs);
                 try {
                   mycad::EngineBridge::run_command(*sess->doc, {{"cmd", "mark_saved"}});
                 } catch (...) {
                 }
               }
               sess->source_rel_path = wfs.to_relative(abs);
               sess->name = abs.filename().string();
               sess->source_format = "mitcad";
               sess->source_mtime_ms = mycad::WorkspaceFS::file_mtime_ms(abs);
               send_json(res, {
                   {"saved", true},
                   {"path", sess->source_rel_path},
                   {"mtimeMs", sess->source_mtime_ms},
               });
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Export CAD/mesh/drawing file and stream back for download
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/export)",
           [&](const httplib::Request& req, httplib::Response& res) {
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               auto b = parse_body(req);
               std::string fmt = b.value("format", "step");
               std::string ext = "." + fmt;
               fs::path tmp_dir = fs::temp_directory_path() / "mycad_exports";
               fs::create_directories(tmp_dir);
               std::string stem = fs::path(sess->name).stem().string();
               if (stem.empty()) stem = "design";
               fs::path out_file = tmp_dir / (stem + "_" + sess->id + ext);

               json cmd;
               if (fmt == "pdf" || fmt == "svg" || fmt == "dwg" ||
                   (fmt == "dxf" && !b.contains("sketch"))) {
                 cmd = {{"cmd", "export_drawing"}, {"path", out_file.string()}};
                 if (b.contains("drawing")) cmd["drawing"] = b["drawing"];
                 if (b.contains("sheet")) cmd["sheet"] = b["sheet"];
                 if (b.contains("views")) cmd["views"] = b["views"];
                 if (b.contains("hidden")) cmd["hidden"] = b["hidden"];
                 if (b.contains("title")) cmd["title"] = b["title"];
               } else if (fmt == "dxf" && b.contains("sketch")) {
                 cmd = {{"cmd", "export_sketch"},
                        {"sketch", b["sketch"]},
                        {"path", out_file.string()}};
               } else {
                 cmd = {{"cmd", "export"}, {"path", out_file.string()}, {"format", fmt}};
                 if (b.contains("bodies")) cmd["bodies"] = b["bodies"];
                 if (b.contains("refinement")) cmd["refinement"] = b["refinement"];
                 if (b.contains("unit")) cmd["unit"] = b["unit"];
                 if (b.contains("visible")) cmd["visible"] = b["visible"];
               }

               {
                 std::lock_guard<std::mutex> lock(sess->doc_mu);
                 mycad::EngineBridge::run_command(*sess->doc, cmd);
               }

               std::string bytes;
               if (!read_file_bytes(out_file, bytes)) {
                 return send_error(res, 500, "Export succeeded but output file could not be read");
               }
               std::error_code ec;
               fs::remove(out_file, ec);

               res.status = 200;
               res.set_header("Content-Disposition",
                              "attachment; filename=\"" + stem + ext + "\"");
               res.set_content(std::move(bytes), mime_for_ext(ext));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Split lines, mould tool lines and tool blocks (analysis jobs, read-only: they never change the design)
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/tooling)",
           [&](const httplib::Request& req, httplib::Response& res) {
             try {
               send_json(res, sessions.start_tooling(req.matches[1], parse_body(req)));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });
  svr.Get(R"(/api/v1/toolings/([a-zA-Z0-9_]+))", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      send_json(res, sessions.get_tooling_job(req.matches[1]));
    } catch (const std::exception& e) {
      send_error(res, 404, e.what());
    }
  });
  svr.Get(R"(/api/v1/toolings/([a-zA-Z0-9_]+)/result)", [&](const httplib::Request& req, httplib::Response& res) {
    try {
      std::string bytes;
      if (!read_file_bytes(sessions.tooling_result_path(req.matches[1]), bytes)) return send_error(res, 500, "Result unreadable");
      res.status = 200;
      res.set_content(std::move(bytes), "application/json");
    } catch (const std::exception& e) {
      send_error(res, 404, e.what());
    }
  });

  // MitCad Git project version history & diff
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/vcs)",
           [&](const httplib::Request& req, httplib::Response& res) {
             if (refuse_edit(res)) return;
             auto sess = sessions.get(req.matches[1]);
             if (!sess) return send_error(res, 404, "Session not found");
             try {
               if (sess->source_rel_path.empty()) {
                 return send_error(res, 400, "Save the design inside a MitCad project first");
               }
               auto cmd = parse_body(req);
               fs::path abs = wfs.resolve(sess->source_rel_path, true);
               send_json(res, mycad::EngineBridge::project_vcs(abs, cmd));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  // Headless Cycles rendering
  svr.Post(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/render)",
           [&](const httplib::Request& req, httplib::Response& res) {
             try {
               auto opts = parse_body(req);
               send_json(res, sessions.start_render(req.matches[1], opts));
             } catch (const std::exception& e) {
               send_error(res, 400, e.what());
             }
           });

  svr.Get(R"(/api/v1/renders/([a-zA-Z0-9_]+))",
          [&](const httplib::Request& req, httplib::Response& res) {
            try {
              send_json(res, sessions.get_render_job(req.matches[1]));
            } catch (const std::exception& e) {
              send_error(res, 404, e.what());
            }
          });

  svr.Get(R"(/api/v1/renders/([a-zA-Z0-9_]+)/image)",
          [&](const httplib::Request& req, httplib::Response& res) {
            try {
              fs::path img = sessions.render_output_path(req.matches[1]);
              std::string bytes;
              if (!read_file_bytes(img, bytes)) return send_error(res, 404, "Image missing");
              res.status = 200;
              res.set_content(std::move(bytes), "image/png");
            } catch (const std::exception& e) {
              send_error(res, 404, e.what());
            }
          });

  // SSE event stream for live notifications (renders, edits, sync)
  svr.Get(R"(/api/v1/sessions/([a-zA-Z0-9_]+)/events)",
          [&](const httplib::Request& req, httplib::Response& res) {
            auto sess = sessions.get(req.matches[1]);
            if (!sess) return send_error(res, 404, "Session not found");
            res.set_header("Cache-Control", "no-cache");
            res.set_header("X-Accel-Buffering", "no");
            res.set_chunked_content_provider(
                "text/event-stream",
                [sess](std::size_t, httplib::DataSink& sink) {
                  std::uint64_t last_seq = 0;
                  std::string hello = "event: connected\ndata: {\"ok\":true}\n\n";
                  if (!sink.write(hello.data(), hello.size())) return false;

                  while (!sess->closed && sink.is_writable()) {
                    std::vector<mycad::SseEvent> batch;
                    {
                      std::unique_lock<std::mutex> lock(sess->ev_mu);
                      sess->ev_cv.wait_for(lock, std::chrono::seconds(15), [&]() {
                        return sess->closed ||
                               (!sess->events.empty() && sess->events.back().seq > last_seq);
                      });
                      for (const auto& ev : sess->events) {
                        if (ev.seq > last_seq) {
                          batch.push_back(ev);
                          last_seq = ev.seq;
                        }
                      }
                    }
                    if (batch.empty()) {
                      std::string ping = ": keepalive\n\n";
                      if (!sink.write(ping.data(), ping.size())) break;
                    } else {
                      for (const auto& ev : batch) {
                        std::string msg = "id: " + std::to_string(ev.seq) + "\nevent: " + ev.type +
                                          "\ndata: " + ev.data + "\n\n";
                        if (!sink.write(msg.data(), msg.size())) return false;
                      }
                    }
                  }
                  sink.done();
                  return true;
                });
          });

  // Static SPA frontend serving (both / and /mycad/... prefixes handled cleanly)
  auto serve_spa = [static_dir](const httplib::Request& req, httplib::Response& res) {
    std::string p = req.path;
    if (p.rfind("/mycad/", 0) == 0) p = p.substr(6);
    else if (p == "/mycad") p = "/";
    if (p.empty() || p == "/") p = "/index.html";

    // Prevent directory traversal in static path
    if (p.find("..") != std::string::npos) {
      return send_error(res, 400, "Invalid path");
    }

    fs::path file = static_dir / p.substr(1);
    if (!fs::exists(file) || fs::is_directory(file)) {
      file = static_dir / "index.html";
    }
    std::string bytes;
    if (!read_file_bytes(file, bytes)) {
      res.status = 503;
      res.set_content("MyCAD frontend bundle not built yet. Run: pnpm --dir web/client build\n",
                      "text/plain");
      return;
    }
    res.status = 200;
    const std::string ext = file.extension().string();
    const std::string fname = file.filename().string();
    if (p.rfind("/assets/", 0) == 0) {
      res.set_header("Cache-Control", "public, max-age=31536000, immutable");
    } else if (fname == "index.html" || fname == "sw.js" || fname == "manifest.webmanifest") {
      res.set_header("Cache-Control", "no-cache");
    } else if (ext == ".png" || ext == ".svg" || ext == ".ico") {
      res.set_header("Cache-Control", "public, max-age=86400");
    }
    res.set_content(std::move(bytes), mime_for_ext(ext));
  };

  svr.Get("/", serve_spa);
  svr.Get(R"(/(?!api/).*)", serve_spa);

  g_server = &svr;
  std::signal(SIGINT, handle_signal);
  std::signal(SIGTERM, handle_signal);

  std::cout << "mitcad-webd " << MYCAD_VERSION << " listening on http://" << host << ":" << port
            << " (workspace=" << wfs.root().string()
            << ", static=" << static_dir.string() << ")\n"
            << std::flush;

  if (!svr.listen(host, port)) {
    std::cerr << "Failed to bind " << host << ":" << port << "\n";
    return 1;
  }
  return 0;
}
