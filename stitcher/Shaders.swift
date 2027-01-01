/// The picture work that runs on the graphics processor. The structs match those in SphereRenderer.swift.
let shaderSource = """
  #include <metal_stdlib>
  using namespace metal;

  struct Lens {
    float4 xiFocalCenterX;  // xi, focal x, focal y, center x
    float4 centerYTangential;  // center y, tangential 1, tangential 2
    float4 radial;
    float3x3 fromBody;
  };
  struct Frame {
    Lens lenses[2];
    float3x3 levelToBody[33];  // for 33 rows from the top of the sensor to the bottom
    float3x3 headingToLevel;
    float4 sizes;  // width and height of the sphere picture, size of a lens picture
  };
  constexpr sampler linearPixels(coord::pixel, filter::linear, address::clamp_to_edge);
  constant float degree = M_PI_F / 180;

  static float2 project(constant Lens& lens, float3 v) {
    v = normalize(v);
    float2 m = v.xy / (v.z + lens.xiFocalCenterX.x);
    float r = dot(m, m);
    float g = 1 + r * (lens.radial.x + r * (lens.radial.y + r * lens.radial.z));
    float p1 = lens.centerYTangential.y, p2 = lens.centerYTangential.z;
    return float2(
      lens.xiFocalCenterX.y * (m.x * g + 2 * p1 * m.x * m.y + p2 * (r + 2 * m.x * m.x)) + lens.xiFocalCenterX.w,
      lens.xiFocalCenterX.z * (m.y * g + 2 * p2 * m.x * m.y + p1 * (r + 2 * m.y * m.y)) + lens.centerYTangential.x);
  }
  static float3 colour(texture2d<float> luma, texture2d<float> chroma, float2 p) {
    float y = luma.sample(linearPixels, p + 0.5).r;
    float2 c = chroma.sample(linearPixels, p * 0.5 + 0.5).rg - 0.5;
    return float3(y + 1.5748 * c.y, y - 0.1873 * c.x - 0.4681 * c.y, y + 1.8556 * c.x);
  }
  static float3 direction(float fromAxis, float around) {
    return float3(sin(fromAxis) * cos(around), sin(fromAxis) * sin(around), cos(fromAxis));
  }

  // Both lenses' views of the ring where they meet: 1440 steps around by 97 from 84 to 96 degrees.
  kernel void sampleRing(
    texture2d<float> luma0 [[texture(0)]], texture2d<float> chroma0 [[texture(1)]],
    texture2d<float> luma1 [[texture(2)]], texture2d<float> chroma1 [[texture(3)]],
    constant Frame& frame [[buffer(0)]], device float4* out [[buffer(1)]],
    uint2 at [[thread_position_in_grid]]) {
    float fromAxis = (84 + 0.125 * at.y) * degree, around = at.x * 0.25 * degree;
    float edge = frame.sizes.z - 4;
    for (int k = 0; k < 2; k++) {
      float3 sum = 0;
      float inside = 1;
      for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) {
        float3 v = frame.lenses[k].fromBody * direction(fromAxis + (i - 0.5) * 0.0011, around + (j - 0.5) * 0.0022);
        float2 p = project(frame.lenses[k], v);
        if (p.x < 3 || p.y < 3 || p.x > edge || p.y > edge || v.z < -0.19) inside = 0;
        sum += k == 0 ? colour(luma0, chroma0, p) : colour(luma1, chroma1, p);
      }
      out[k * 1440 * 97 + at.y * 1440 + at.x] = float4(sum / 4, inside);
    }
  }

  // How alike the two views are at each degree around the ring, for 56 shifts from -1 degree in steps of 1/8.
  kernel void compareRing(
    device const float4* ring [[buffer(0)]], device float* out [[buffer(1)]], uint2 at [[thread_position_in_grid]]) {
    int shift = int(at.y) - 8;
    float n = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0;
    float3 brightness = float3(0.2126, 0.7152, 0.0722);
    for (int j = -12; j <= 12; j++) {
      int row0 = 48 + j + shift / 2, row1 = 48 + j - (shift - shift / 2);
      if (row0 < 0 || row1 < 0 || row0 > 96 || row1 > 96) continue;
      for (int i = -10; i <= 10; i++) {
        int column = (int(at.x) * 4 + i + 1440) % 1440;
        float4 p = ring[row0 * 1440 + column], q = ring[1440 * 97 + row1 * 1440 + column];
        if (p.w * q.w < 0.5) continue;
        float a = log(dot(p.rgb, brightness) + 0.05), b = log(dot(q.rgb, brightness) + 0.05);
        n += 1; x += a; y += b; xx += a * a; yy += b * b; xy += a * b;
      }
    }
    float likeness = 0;
    if (n > 200) {
      float va = xx / n - x * x / n / n, vb = yy / n - y * y / n / n;
      likeness = (xy / n - x * y / n / n) / sqrt((va + 0.0015) * (vb + 0.0015));
    }
    out[at.y * 360 + at.x] = likeness;
  }

  // The whole sphere as one picture: heading in the middle, level horizon halfway down.
  kernel void drawSphere(
    texture2d<float> luma0 [[texture(0)]], texture2d<float> chroma0 [[texture(1)]],
    texture2d<float> luma1 [[texture(2)]], texture2d<float> chroma1 [[texture(3)]],
    texture2d<float, access::write> out [[texture(4)]],
    constant Frame& frame [[buffer(0)]],
    device const float4* match [[buffer(1)]],  // colour difference and shift for each degree of the ring
    device const float* blend [[buffer(2)]],  // blend width for each degree of the ring
    uint2 at [[thread_position_in_grid]]) {
    float2 p = (float2(at) + 0.5) / frame.sizes.xy * 2 - 1;
    float across = p.x * M_PI_F, below = p.y * M_PI_F / 2;
    float3 level = frame.headingToLevel * float3(sin(across) * cos(below), sin(below), cos(across) * cos(below));
    float3 middleRow = frame.levelToBody[16] * level;
    float3 sum = 0;
    float weights = 0;
    for (int k = 0; k < 2; k++) {
      float3 body = middleRow;
      if (k == 0 ? body.z < -0.18 : body.z > 0.18) continue;
      float2 pixel;
      float weight = 0, colourPart = 0;
      float4 here = 0;
      // The sensor reads row by row, so the row decides the camera's orientation, and the other way round.
      for (int pass = 0; pass < 3; pass++) {
        float fromAxis = acos(clamp(body.z, -1.0f, 1.0f)), around = atan2(body.y, body.x);
        float pastSeam = (fromAxis - M_PI_F / 2) / degree;
        float position = fract(around / (2 * M_PI_F) + 1) * 360;
        int i0 = int(position) % 360, i1 = (i0 + 1) % 360;
        here = mix(match[i0], match[i1], fract(position));
        float fade = 1 - smoothstep(0.0f, 14.0f, abs(pastSeam));
        float bent = fromAxis + (k == 0 ? 1 : -1) * here.w * 0.5 * fade * degree;
        pixel = project(frame.lenses[k], frame.lenses[k].fromBody * direction(bent, around));
        float width = mix(blend[i0], blend[i1], fract(position));
        weight = smoothstep(-width, width, k == 0 ? -pastSeam : pastSeam);
        colourPart = 1 - smoothstep(5.0f, 40.0f, abs(pastSeam));
        if (pass < 2) {
          float row = clamp(pixel.y / frame.sizes.z, 0.0f, 1.0f) * 32;
          int r = min(int(row), 31);
          body = mix(frame.levelToBody[r] * level, frame.levelToBody[r + 1] * level, row - r);
        }
      }
      if (weight <= 0) continue;
      float3 c = k == 0 ? colour(luma0, chroma0, pixel) : colour(luma1, chroma1, pixel);
      sum += weight * c * exp((k == 0 ? 0.5 : -0.5) * here.rgb * colourPart);
      weights += weight;
    }
    out.write(float4(weights > 0 ? saturate(sum / weights) : float3(0), 1), at);
  }
  """
