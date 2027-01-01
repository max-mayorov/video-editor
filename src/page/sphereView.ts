/** Where the view points, in degrees. Both are 0 when it looks along the camera's heading at the horizon. */
export interface Direction {
  /** To the right. */
  yaw: number;
  /** Upwards. */
  pitch: number;
}

/** How much the flat view shows from left to right, in degrees. */
export const VIEW_WIDTH = 90;

const VERTEX_SHADER = `#version 300 es
  out vec2 at;
  void main() {
    at = vec2(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1);
    gl_Position = vec4(at, 0, 1);
  }`;

const FRAGMENT_SHADER = `#version 300 es
  precision highp float;
  uniform sampler2D sphere;
  uniform vec2 direction;  // yaw and pitch, in radians
  uniform vec2 extent;  // tangent of half the view's width and height
  in vec2 at;
  out vec4 colour;
  const float PI = 3.14159265359;
  void main() {
    vec3 ray = normalize(vec3(at * extent, 1));
    float c = cos(direction.y), s = sin(direction.y);
    ray.yz = vec2(c * ray.y + s * ray.z, c * ray.z - s * ray.y);
    float yaw = atan(ray.x, ray.z) + direction.x;
    // Not mipmapped, so the jump from one edge of the picture to the other doesn't show.
    colour = vec4(texture(sphere, vec2(fract(yaw / (2.0 * PI) + 0.5), 0.5 - asin(ray.y) / PI)).rgb, 1);
  }`;

/** Draws a flat view into a picture of the whole sphere. */
export class SphereView {
  readonly #canvas: HTMLCanvasElement;
  readonly #gl: WebGL2RenderingContext;
  readonly #directionAt: WebGLUniformLocation | null;
  readonly #extentAt: WebGLUniformLocation | null;
  #hasPicture = false;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2");
    if (!gl) throw new Error("This browser can't show 360° video, because WebGL is off");
    this.#canvas = canvas;
    this.#gl = gl;

    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX_SHADER],
      [gl.FRAGMENT_SHADER, FRAGMENT_SHADER],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("The browser's graphics stopped working. Reload the page.");
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) ?? "The view can't be drawn");
    }
    gl.useProgram(program);
    this.#directionAt = gl.getUniformLocation(program, "direction");
    this.#extentAt = gl.getUniformLocation(program, "extent");

    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** Takes the video's current picture. */
  setPicture(video: HTMLVideoElement) {
    const gl = this.#gl;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    this.#hasPicture = true;
  }

  draw({ yaw, pitch }: Direction) {
    if (!this.#hasPicture) return;
    const gl = this.#gl;
    const { width, height } = this.#canvas;
    const halfWidth = Math.tan(radians(VIEW_WIDTH / 2));
    gl.viewport(0, 0, width, height);
    gl.uniform2f(this.#directionAt, radians(yaw), radians(pitch));
    gl.uniform2f(this.#extentAt, halfWidth, (halfWidth * height) / width);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** Turns a Direction, without tipping over at the top or bottom. */
export function turn({ yaw, pitch }: Direction, right: number, up: number): Direction {
  return { yaw: (yaw + right) % 360, pitch: Math.max(-90, Math.min(90, pitch + up)) };
}
