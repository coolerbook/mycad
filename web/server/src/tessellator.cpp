// SPDX-License-Identifier: MIT
#include "tessellator.hpp"

#include <cmath>
#include <cstring>
#include <limits>
#include <unordered_map>

#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRep_Tool.hxx>
#include <GCPnts_QuasiUniformDeflection.hxx>
#include <GeomAbs_CurveType.hxx>
#include <GeomAbs_SurfaceType.hxx>
#include <TopAbs_Orientation.hxx>
#include <TopoDS_Edge.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Vertex.hxx>
#include <gp_Circ.hxx>
#include <gp_Cone.hxx>
#include <gp_Cylinder.hxx>
#include <gp_Pln.hxx>
#include <gp_Pnt.hxx>
#include <gp_Sphere.hxx>
#include <gp_Torus.hxx>

#include "mitcad/geometry/query.hpp"
#include "mitcad/io/face_mesh.hpp"
#include "mitcad/io/mesh.hpp"

namespace mycad {
namespace {

constexpr double kPi = 3.14159265358979323846;

mitcad::io::MeshOptions tier_options(MeshTier tier) {
  mitcad::io::MeshOptions opts;
  if (tier == MeshTier::Preview) {
    opts.linear_deflection = 0.08;
    opts.angular_deflection = 22.0 * kPi / 180.0;
    opts.face_triangles = 6000;
    opts.fast_planes = true;
    opts.check_planes = false;
    opts.size_deviation = 2.5e-3;
    opts.size_deviation_max = 1.5;
    opts.interior_angle = 25.0 * kPi / 180.0;
    opts.hold_face_triangles = true;
    opts.small_circle_segments = 10;
  } else {
    opts.linear_deflection = 0.015;
    opts.angular_deflection = 12.0 * kPi / 180.0;
    opts.face_triangles = 20000;
    opts.fast_planes = true;
    opts.check_planes = true;
    opts.size_deviation = 1.0e-3;
    opts.size_deviation_max = 0.5;
    opts.interior_angle = 15.0 * kPi / 180.0;
    opts.hold_face_triangles = true;
    opts.small_circle_segments = 12;
  }
  return opts;
}

nlohmann::json describe_face_surface(const TopoDS_Face& face) {
  nlohmann::json info = nlohmann::json::object();
  try {
    BRepAdaptor_Surface surf(face, true);
    const bool reversed = (face.Orientation() == TopAbs_REVERSED);
    const double sgn = reversed ? -1.0 : 1.0;

    switch (surf.GetType()) {
    case GeomAbs_Plane: {
      gp_Pln pln = surf.Plane();
      gp_Pnt o = pln.Location();
      gp_Dir n = pln.Axis().Direction();
      info["type"] = "plane";
      info["origin"] = {o.X(), o.Y(), o.Z()};
      info["normal"] = {n.X() * sgn, n.Y() * sgn, n.Z() * sgn};
      break;
    }
    case GeomAbs_Cylinder: {
      gp_Cylinder cyl = surf.Cylinder();
      gp_Pnt o = cyl.Location();
      gp_Dir a = cyl.Axis().Direction();
      info["type"] = "cylinder";
      info["origin"] = {o.X(), o.Y(), o.Z()};
      info["axis"] = {a.X(), a.Y(), a.Z()};
      info["radius"] = cyl.Radius();
      info["diameter"] = cyl.Radius() * 2.0;
      break;
    }
    case GeomAbs_Cone: {
      gp_Cone cone = surf.Cone();
      gp_Pnt o = cone.Location();
      gp_Dir a = cone.Axis().Direction();
      info["type"] = "cone";
      info["origin"] = {o.X(), o.Y(), o.Z()};
      info["axis"] = {a.X(), a.Y(), a.Z()};
      info["radius"] = cone.RefRadius();
      info["halfAngle"] = cone.SemiAngle();
      break;
    }
    case GeomAbs_Sphere: {
      gp_Sphere sph = surf.Sphere();
      gp_Pnt c = sph.Location();
      info["type"] = "sphere";
      info["center"] = {c.X(), c.Y(), c.Z()};
      info["radius"] = sph.Radius();
      info["diameter"] = sph.Radius() * 2.0;
      break;
    }
    case GeomAbs_Torus: {
      gp_Torus tor = surf.Torus();
      gp_Pnt c = tor.Location();
      gp_Dir a = tor.Axis().Direction();
      info["type"] = "torus";
      info["center"] = {c.X(), c.Y(), c.Z()};
      info["axis"] = {a.X(), a.Y(), a.Z()};
      info["majorRadius"] = tor.MajorRadius();
      info["minorRadius"] = tor.MinorRadius();
      break;
    }
    case GeomAbs_BSplineSurface:
      info["type"] = "bspline";
      break;
    case GeomAbs_BezierSurface:
      info["type"] = "bezier";
      break;
    default:
      info["type"] = "other";
      break;
    }
  } catch (...) {
    info["type"] = "mesh";
  }
  return info;
}

nlohmann::json sample_edge(const TopoDS_Edge& edge, double deflection,
                           std::vector<float>& out_edge_positions,
                           std::uint32_t& out_vert_start, std::uint32_t& out_vert_count) {
  out_vert_start = static_cast<std::uint32_t>(out_edge_positions.size() / 3);
  out_vert_count = 0;
  nlohmann::json info = nlohmann::json::object();

  if (BRep_Tool::Degenerated(edge)) {
    info["type"] = "degenerate";
    return info;
  }

  try {
    BRepAdaptor_Curve curve(edge);
    const double u0 = curve.FirstParameter();
    const double u1 = curve.LastParameter();
    if (!std::isfinite(u0) || !std::isfinite(u1) || std::abs(u1 - u0) < 1e-12) {
      info["type"] = "degenerate";
      return info;
    }

    switch (curve.GetType()) {
    case GeomAbs_Line: {
      info["type"] = "line";
      gp_Pnt p0 = curve.Value(u0);
      gp_Pnt p1 = curve.Value(u1);
      info["length"] = p0.Distance(p1);
      out_edge_positions.push_back(static_cast<float>(p0.X()));
      out_edge_positions.push_back(static_cast<float>(p0.Y()));
      out_edge_positions.push_back(static_cast<float>(p0.Z()));
      out_edge_positions.push_back(static_cast<float>(p1.X()));
      out_edge_positions.push_back(static_cast<float>(p1.Y()));
      out_edge_positions.push_back(static_cast<float>(p1.Z()));
      out_vert_count = 2;
      return info;
    }
    case GeomAbs_Circle: {
      gp_Circ c = curve.Circle();
      gp_Pnt ctr = c.Location();
      gp_Dir ax = c.Axis().Direction();
      info["type"] = "circle";
      info["center"] = {ctr.X(), ctr.Y(), ctr.Z()};
      info["axis"] = {ax.X(), ax.Y(), ax.Z()};
      info["radius"] = c.Radius();
      info["diameter"] = c.Radius() * 2.0;
      info["length"] = std::abs(u1 - u0) * c.Radius();
      break;
    }
    case GeomAbs_Ellipse:
      info["type"] = "ellipse";
      break;
    case GeomAbs_BSplineCurve:
      info["type"] = "bspline";
      break;
    case GeomAbs_BezierCurve:
      info["type"] = "bezier";
      break;
    default:
      info["type"] = "curve";
      break;
    }

    // Discretize curved edges into line segments (pairs of vertices for LineSegments in Three.js)
    GCPnts_QuasiUniformDeflection disc(curve, std::max(deflection, 0.02));
    if (disc.IsDone() && disc.NbPoints() >= 2) {
      const int n = disc.NbPoints();
      for (int i = 1; i < n; ++i) {
        gp_Pnt a = disc.Value(i);
        gp_Pnt b = disc.Value(i + 1);
        out_edge_positions.push_back(static_cast<float>(a.X()));
        out_edge_positions.push_back(static_cast<float>(a.Y()));
        out_edge_positions.push_back(static_cast<float>(a.Z()));
        out_edge_positions.push_back(static_cast<float>(b.X()));
        out_edge_positions.push_back(static_cast<float>(b.Y()));
        out_edge_positions.push_back(static_cast<float>(b.Z()));
        out_vert_count += 2;
      }
    } else {
      constexpr int kFallback = 16;
      for (int i = 0; i < kFallback; ++i) {
        double t0 = u0 + (u1 - u0) * (static_cast<double>(i) / kFallback);
        double t1 = u0 + (u1 - u0) * (static_cast<double>(i + 1) / kFallback);
        gp_Pnt a = curve.Value(t0);
        gp_Pnt b = curve.Value(t1);
        out_edge_positions.push_back(static_cast<float>(a.X()));
        out_edge_positions.push_back(static_cast<float>(a.Y()));
        out_edge_positions.push_back(static_cast<float>(a.Z()));
        out_edge_positions.push_back(static_cast<float>(b.X()));
        out_edge_positions.push_back(static_cast<float>(b.Y()));
        out_edge_positions.push_back(static_cast<float>(b.Z()));
        out_vert_count += 2;
      }
    }
  } catch (...) {
    info["type"] = "unknown";
  }
  return info;
}

} // namespace

std::string build_mcg1_packet(
    const std::vector<BodyRenderInput>& bodies,
    const std::vector<OccurrenceRenderInput>& instances,
    MeshTier tier,
    std::uint64_t revision) {
  const mitcad::io::MeshOptions opts = tier_options(tier);

  std::vector<float> all_positions;
  std::vector<float> all_normals;
  std::vector<std::uint32_t> all_indices;
  std::vector<float> all_edge_positions;

  nlohmann::json j_bodies = nlohmann::json::array();

  double global_min[3] = {std::numeric_limits<double>::infinity(),
                          std::numeric_limits<double>::infinity(),
                          std::numeric_limits<double>::infinity()};
  double global_max[3] = {-std::numeric_limits<double>::infinity(),
                          -std::numeric_limits<double>::infinity(),
                          -std::numeric_limits<double>::infinity()};

  for (const auto& b : bodies) {
    nlohmann::json jb = {
        {"uid", b.uid},
        {"name", b.name},
        {"component", b.component},
        {"visible", b.visible},
        {"isMesh", b.is_mesh},
        {"color", {b.color[0], b.color[1], b.color[2], b.color[3]}},
    };

    if (!b.shape || b.shape->occt().IsNull()) {
      jb["empty"] = true;
      j_bodies.push_back(std::move(jb));
      continue;
    }

    const std::uint32_t vert_offset = static_cast<std::uint32_t>(all_positions.size() / 3);
    const std::uint32_t idx_offset = static_cast<std::uint32_t>(all_indices.size());
    const std::uint32_t edge_offset = static_cast<std::uint32_t>(all_edge_positions.size() / 3);

    nlohmann::json j_faces = nlohmann::json::array();
    nlohmann::json j_edges = nlohmann::json::array();
    nlohmann::json j_vertices = nlohmann::json::array();

    try {
      mitcad::io::FaceMeshes fm = mitcad::io::face_meshes(b.shape->occt(), opts);
      all_positions.reserve(all_positions.size() + fm.vertices.size() * 3);
      all_normals.reserve(all_normals.size() + fm.normals.size() * 3);
      all_indices.reserve(all_indices.size() + fm.triangles.size() * 3);

      for (const auto& v : fm.vertices) {
        all_positions.push_back(static_cast<float>(v[0]));
        all_positions.push_back(static_cast<float>(v[1]));
        all_positions.push_back(static_cast<float>(v[2]));
        for (int k = 0; k < 3; ++k) {
          global_min[k] = std::min(global_min[k], v[k]);
          global_max[k] = std::max(global_max[k], v[k]);
        }
      }
      for (const auto& n : fm.normals) {
        all_normals.push_back(static_cast<float>(n[0]));
        all_normals.push_back(static_cast<float>(n[1]));
        all_normals.push_back(static_cast<float>(n[2]));
      }
      for (const auto& tri : fm.triangles) {
        // Indices are local to this body's vertex buffer slice (0-based per body)
        all_indices.push_back(tri[0]);
        all_indices.push_back(tri[1]);
        all_indices.push_back(tri[2]);
      }

      std::uint32_t tri_cursor = 0;
      const int fcount = b.shape->face_count();
      for (int fi = 0; fi < fcount; ++fi) {
        std::uint32_t tc = (static_cast<std::size_t>(fi) < fm.face_triangles.size())
                               ? fm.face_triangles[static_cast<std::size_t>(fi)]
                               : 0;
        const auto& names = b.shape->face_names(fi);
        std::string topo = names.empty() ? ("face#" + std::to_string(fi)) : names.front();

        nlohmann::json jf = {
            {"index", fi},
            {"topoName", topo},
            {"triStart", tri_cursor},
            {"triCount", tc},
        };
        if (!b.is_mesh && tc > 0) {
          jf["surface"] = describe_face_surface(b.shape->face(fi));
        }
        j_faces.push_back(std::move(jf));
        tri_cursor += tc;
      }
    } catch (const std::exception& e) {
      jb["meshError"] = e.what();
    }

    // B-Rep edges & vertices (skip for massive raw STL mesh bodies with no B-Rep curves)
    if (!b.is_mesh) {
      auto bbox = mitcad::geometry::enclosing_box(*b.shape);
      double diag = bbox.empty ? 100.0 : bbox.min.Distance(bbox.max);
      double edge_defl = std::max(0.02, std::min(0.5, diag * 0.0015));

      const int ecount = b.shape->edge_count();
      for (int ei = 0; ei < ecount; ++ei) {
        std::uint32_t vs = 0, vc = 0;
        nlohmann::json einfo = sample_edge(b.shape->edge(ei), edge_defl, all_edge_positions, vs, vc);
        if (vc == 0) continue;
        std::string ename = b.shape->edge_name(ei);
        if (ename.empty()) ename = "edge#" + std::to_string(ei);
        j_edges.push_back({
            {"index", ei},
            {"topoName", ename},
            {"vertStart", vs - edge_offset},
            {"vertCount", vc},
            {"curve", std::move(einfo)},
        });
      }

      const int vcount = b.shape->vertex_count();
      for (int vi = 0; vi < vcount; ++vi) {
        gp_Pnt p = BRep_Tool::Pnt(b.shape->vertex(vi));
        std::string vname = b.shape->vertex_name(vi);
        if (vname.empty()) vname = "vertex#" + std::to_string(vi);
        j_vertices.push_back({
            {"index", vi},
            {"topoName", vname},
            {"xyz", {p.X(), p.Y(), p.Z()}},
        });
      }
    }

    const std::uint32_t vert_count = static_cast<std::uint32_t>(all_positions.size() / 3) - vert_offset;
    const std::uint32_t idx_count = static_cast<std::uint32_t>(all_indices.size()) - idx_offset;
    const std::uint32_t edge_vert_count = static_cast<std::uint32_t>(all_edge_positions.size() / 3) - edge_offset;

    jb["vertOffset"] = vert_offset;
    jb["vertCount"] = vert_count;
    jb["indexOffset"] = idx_offset;
    jb["indexCount"] = idx_count;
    jb["edgeVertOffset"] = edge_offset;
    jb["edgeVertCount"] = edge_vert_count;
    jb["faces"] = std::move(j_faces);
    jb["edges"] = std::move(j_edges);
    jb["vertices"] = std::move(j_vertices);

    j_bodies.push_back(std::move(jb));
  }

  nlohmann::json j_instances = nlohmann::json::array();
  for (const auto& inst : instances) {
    nlohmann::json m = nlohmann::json::array();
    for (double v : inst.matrix_col_major) m.push_back(v);
    j_instances.push_back({
        {"bodyUid", inst.body_uid},
        {"occurrence", inst.occurrence_path},
        {"occurrenceName", inst.occurrence_name},
        {"component", inst.component},
        {"visible", inst.visible},
        {"matrix", std::move(m)},
    });
  }

  nlohmann::json bounds = nullptr;
  if (std::isfinite(global_min[0])) {
    bounds = {
        {"min", {global_min[0], global_min[1], global_min[2]}},
        {"max", {global_max[0], global_max[1], global_max[2]}},
    };
  }

  const std::size_t pos_bytes = all_positions.size() * sizeof(float);
  const std::size_t norm_bytes = all_normals.size() * sizeof(float);
  const std::size_t idx_bytes = all_indices.size() * sizeof(std::uint32_t);
  const std::size_t edge_bytes = all_edge_positions.size() * sizeof(float);

  nlohmann::json manifest = {
      {"format", "MCG1"},
      {"revision", revision},
      {"tier", tier == MeshTier::Preview ? "preview" : "final"},
      {"bounds", bounds},
      {"buffers", {
          {"positionsBytes", pos_bytes},
          {"normalsBytes", norm_bytes},
          {"indicesBytes", idx_bytes},
          {"edgePositionsBytes", edge_bytes},
      }},
      {"bodies", std::move(j_bodies)},
      {"instances", std::move(j_instances)},
  };

  std::string mstr = manifest.dump();
  while (mstr.size() % 4 != 0) mstr.push_back(' ');

  const std::uint32_t mlen = static_cast<std::uint32_t>(mstr.size());
  const std::size_t total_size = 8 + mstr.size() + pos_bytes + norm_bytes + idx_bytes + edge_bytes;

  std::string packet;
  packet.resize(total_size);
  char* dst = packet.data();
  std::memcpy(dst, "MCG1", 4);
  dst += 4;
  std::memcpy(dst, &mlen, 4);
  dst += 4;
  std::memcpy(dst, mstr.data(), mstr.size());
  dst += mstr.size();
  if (pos_bytes) {
    std::memcpy(dst, all_positions.data(), pos_bytes);
    dst += pos_bytes;
  }
  if (norm_bytes) {
    std::memcpy(dst, all_normals.data(), norm_bytes);
    dst += norm_bytes;
  }
  if (idx_bytes) {
    std::memcpy(dst, all_indices.data(), idx_bytes);
    dst += idx_bytes;
  }
  if (edge_bytes) {
    std::memcpy(dst, all_edge_positions.data(), edge_bytes);
  }
  return packet;
}

} // namespace mycad
