// SPDX-License-Identifier: MIT
#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "mitcad/geometry/shape.hpp"

namespace mycad {

enum class MeshTier { Preview, Final };

struct BodyRenderInput {
  std::string uid;
  std::string name;
  std::string component;
  bool visible = true;
  bool is_mesh = false;
  std::array<float, 4> color{0.68f, 0.72f, 0.78f, 1.0f};
  std::shared_ptr<const mitcad::geometry::Shape> shape;
};

struct OccurrenceRenderInput {
  std::string body_uid;
  std::string occurrence_path;
  std::string occurrence_name;
  std::string component;
  bool visible = true;
  std::array<double, 16> matrix_col_major{
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1};
};

// Serializes all unique bodies + occurrence instances into the MCG1 binary packet:
//   [4B magic "MCG1"][4B uint32 manifestLen][manifest JSON padded to 4B]
//   [Float32 positions][Float32 normals][Uint32 indices][Float32 edgePositions]
std::string build_mcg1_packet(
    const std::vector<BodyRenderInput>& bodies,
    const std::vector<OccurrenceRenderInput>& instances,
    MeshTier tier,
    std::uint64_t revision);

} // namespace mycad
