// The globe's light: planet, atmosphere, stars, coastlines and arcs, drawn
// with WebGL 2 and nothing else. What must stay sharp and readable (nodes,
// labels) is drawn over it by globe.js, which also owns the camera.
//
// Space: the planet is the unit sphere. `rot` turns earth coordinates into
// view coordinates (x right, y up, z toward the viewer); the camera sits at
// z = EYE and projects onto the plane z = 0, where one unit is `r` pixels.

export const EYE = 4.2;

const PROJECT = `
uniform mat3 uRot; uniform vec2 uCenter, uSize; uniform float uR;
const float EYE = ${EYE.toFixed(2)};
vec2 px(vec3 v) { return uCenter + v.xy * uR * EYE / (EYE - v.z); }
vec4 clip(vec2 p) { return vec4(p / uSize * 2. - 1., 0., 1.); }
`;

const PLANET_VS = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1.), 0., 1.); }`;

// Per pixel: where the ray meets the sphere, and what is there. The land
// comes from an equirectangular mask; a blurred mip level of the same mask
// is a soft glow along the coasts.
const PLANET_FS = `#version 300 es
precision highp float;
uniform vec2 uCenter; uniform float uR, uTime, uDpr; uniform mat3 uRot; uniform vec3 uSun; uniform sampler2D uLand;
out vec4 color;
const float EYE = ${EYE.toFixed(2)}, PI = 3.14159265;
float hash(vec3 p) { p = fract(p * vec3(.1031, .1030, .0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }
vec2 uv(float lat, float lon) { return vec2(lon / (2. * PI) + .5, .5 - lat / PI); }

// An even grid of dots: rows every degrees apart, each with as many dots as
// fit its circle of latitude.
float dots(vec3 e, float lat, float lon, float pixel, float every) {
  float row = floor(degrees(lat) / every) + .5, y = radians(row * every);
  float n = max(1., floor(360. * cos(y) / every + .5)), x = (floor((lon / (2. * PI) + .5) * n) + .5) / n * 2. * PI - PI;
  vec3 c = vec3(cos(y) * sin(x), sin(y), cos(y) * cos(x));
  float size = radians(every) * .25;
  return (1. - smoothstep(size - pixel, size + pixel, distance(c, e))) * textureLod(uLand, uv(y, x), 0.).r;
}

float grid(float v, float every, float width) {
  float d = abs(fract(v / every + .5) - .5) * every;
  return 1. - smoothstep(0., width, d);
}

void main() {
  vec2 p = (gl_FragCoord.xy - uCenter) / uR;
  vec3 dir = normalize(vec3(p, -EYE));
  mat3 back = transpose(uRot);
  float b = dir.z * EYE, near = sqrt(max(0., EYE * EYE - b * b)), disc = 1. - near * near;
  vec3 sunV = uRot * uSun, col = vec3(.006, .010, .022);

  // Stars turn with the earth, so dragging moves the whole sky.
  vec3 s = back * dir * 70., cell = floor(s);
  float h = hash(cell);
  if (h > .955) {
    vec3 at = vec3(hash(cell + 7.), hash(cell + 13.), hash(cell + 29.)) * .6 + .2;
    float tw = .65 + .35 * sin(uTime * (1. + 2. * fract(h * 991.)) + h * 6e3);
    col += vec3(.65, .8, 1.) * tw * (1. - smoothstep(.02, .15, distance(fract(s), at))) * (.22 + .78 * pow(fract(h * 517.), 3.));
  }

  // The air around the planet, brighter where the sun is.
  vec3 rimN = normalize(vec3(p, .0) + 1e-5);
  float sunny = smoothstep(-.7, .9, dot(rimN, sunV)), out_ = max(0., near - 1.);
  vec3 air = mix(vec3(.05, .26, .62), vec3(.16, .66, 1.), sunny);
  col += air * (exp(-out_ * 16.) * .62 + exp(-out_ * 3.6) * .15) * (.45 + .65 * sunny);

  if (disc > 0.) {
    vec3 n = vec3(0., 0., EYE) + dir * (-b - sqrt(disc)), e = back * n;
    float facing = dot(n, -dir), lat = asin(clamp(e.y, -1., 1.)), lon = atan(e.x, e.z), pixel = 1. / uR;
    float light = dot(e, uSun), day = smoothstep(-.18, .4, light);
    float lod = max(0., log2(2048. / (2. * PI) * pixel / max(facing, .15)));
    float land = textureLod(uLand, uv(lat, lon), lod).r;
    float soft = textureLod(uLand, uv(lat, lon), max(lod, log2(4500. * uDpr / uR))).r, coast = 4. * soft * (1. - soft);

    vec3 c = mix(vec3(.004, .010, .026), vec3(.012, .042, .092), day);
    c += land * mix(vec3(.007, .021, .040), vec3(.014, .070, .110), day);
    // Closer up the grid gets finer: one fades into the next, half as wide.
    float level = max(0., log2(uR / uDpr / 480.)), fine = exp2(-floor(level));
    float dot_ = mix(dots(e, lat, lon, pixel, fine), dots(e, lat, lon, pixel, fine * .5), smoothstep(.0, 1., fract(level)));
    c += dot_ * smoothstep(.08, .45, facing) * mix(vec3(.042, .150, .240), vec3(.085, .36, .50), day);
    c += coast * mix(vec3(.012, .070, .125), vec3(.030, .20, .30), day);
    float lines = max(grid(degrees(lat), 15., degrees(pixel) * 1.1 / max(facing, .2)),
      grid(degrees(lon), 15., degrees(pixel) * 1.1 / max(facing, .2) / max(cos(lat), .05)) * step(abs(lat), 1.31));
    c += lines * vec3(.012, .050, .085) * smoothstep(.1, .5, facing);
    // Dusk: a warm thread along the real day-night line.
    c += exp(-pow(light * 11., 2.)) * vec3(.085, .034, .010) * (.5 + land);
    // The sun on the sea.
    c += pow(max(0., dot(reflect(dir, n), sunV)), 26.) * (1. - land) * vec3(.05, .13, .20);
    float rim = pow(1. - facing, 2.8);
    c += rim * mix(vec3(.05, .24, .55), vec3(.22, .78, 1.05), sunny) * (.42 + .75 * sunny);
    col = mix(col, c, smoothstep(0., 1.6 * uDpr / uR, 1. - near));
  }
  // Fine noise keeps the dark gradients from showing bands.
  col += (hash(vec3(gl_FragCoord.xy, 1.)) - .5) / 255.;
  color = vec4(col, 1.);
}`;

const COAST_VS = `#version 300 es
in vec3 aP; out float vA; uniform vec3 uSun;
${PROJECT}
void main() {
  vec3 v = uRot * aP;
  float facing = dot(v, normalize(vec3(0., 0., EYE) - v));
  vA = smoothstep(.0, .12, facing) * (.48 + .45 * smoothstep(-.2, .4, dot(aP, uSun)) + .5 * pow(1. - max(facing, 0.), 3.));
  gl_Position = clip(px(v));
}`;
const COAST_FS = `#version 300 es
precision mediump float; in float vA; out vec4 color;
void main() { color = vec4(vec3(.30, .80, 1.) * vA, 1.); }`;

// An arc is a ribbon of constant width on the screen: a bright core in a
// soft halo, with light running along it.
const ARC_VS = `#version 300 es
in vec3 aP, aD; in vec2 aS; out vec3 vP; out float vT, vV; uniform float uWidth;
${PROJECT}
void main() {
  vP = uRot * aP;
  vec2 a = px(vP), d = px(uRot * (aP + aD * .01)) - a;
  d = length(d) > 1e-4 ? normalize(d) : vec2(1., 0.);
  vT = aS.x; vV = aS.y;
  gl_Position = clip(a + vec2(-d.y, d.x) * aS.y * uWidth);
}`;
const ARC_FS = `#version 300 es
precision highp float; in vec3 vP; in float vT, vV; out vec4 color;
uniform vec3 uColor; uniform float uLit, uFlow, uGrow, uDash, uShift, uMove;
const float EYE = ${EYE.toFixed(2)};
// A comet's light at distance d behind its head.
float comet(float d) { return d < 0. ? exp(d * 260.) : exp(-d * 15.); }
void main() {
  // Behind the planet: the way from here to the eye goes through it.
  vec3 d = normalize(vec3(0., 0., EYE) - vP); float b = dot(vP, d), q = b * b - dot(vP, vP) + 1.;
  float seen = b < 0. ? smoothstep(.012, -.004, q) : 1.;
  float v = abs(vV), core = 1. - smoothstep(.07, .22, v), halo = pow(1. - v, 3.);
  float ends = smoothstep(0., .015, vT) * smoothstep(1., .985, vT);
  float grown = smoothstep(uGrow, uGrow - .02, vT), tip = uGrow < 1. ? exp(-abs(vT - uGrow) * 60.) : 0.;
  float dash = smoothstep(.30, .42, abs(fract(vT * uDash - uShift) - .5));
  float run = max(comet(fract(uFlow - vT + .5) - .5), comet(fract(uFlow + .37 + vT + .5) - .5)) * uMove;
  float glow = core * (.34 + .30 * dash) + halo * .16;
  vec3 c = uColor * (glow + run * (core * 1.3 + halo * .75)) + vec3(1.) * core * (run * run * .85 + tip);
  color = vec4(c * uLit * seen * grown * (.35 + .65 * ends), 1.);
}`;

function program(gl, vs, fs, attribs = []) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error('globe shader: ' + gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  attribs.forEach((a, i) => gl.bindAttribLocation(p, i, a));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error('globe shader: ' + gl.getProgramInfoLog(p));
  const u = {};
  for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0; i < n; i++) {
    const { name } = gl.getActiveUniform(p, i);
    u[name] = gl.getUniformLocation(p, name);
  }
  return { p, u };
}

// landMask paints the coastlines' inside white on an equirectangular map.
function landMask(coast) {
  const c = document.createElement('canvas'), W = c.width = 2048, H = c.height = 1024, g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#fff';
  g.beginPath();
  for (const l of coast) {
    for (let i = 0; i < l.length; i += 2) g[i ? 'lineTo' : 'moveTo']((l[i + 1] + 180) / 360 * W, (90 - l[i]) / 180 * H);
    g.closePath();
  }
  g.fill('evenodd'); // holes in the land are lines too
  g.fillRect(0, 173.5 / 180 * H, W, H); // the lines leave out the pole itself
  return c;
}

export class GlobeGL {
  // coast: lines of [lat, lon, lat, lon, ...]; vec: (lat, lon) -> unit vector.
  // Throws when the browser has no WebGL 2.
  constructor(canvas, coast, vec) {
    const gl = this.gl = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'high-performance' });
    if (!gl) throw new Error('no WebGL 2');
    this.planet = program(gl, PLANET_VS, PLANET_FS);
    this.coast = program(gl, COAST_VS, COAST_FS, ['aP']);
    this.arc = program(gl, ARC_VS, ARC_FS, ['aP', 'aD', 'aS']);
    this.empty = gl.createVertexArray();

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, landMask(coast));
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const seg = [];
    for (const l of coast) {
      for (let i = 2; i < l.length; i += 2) seg.push(...vec(l[i - 2], l[i - 1]), ...vec(l[i], l[i + 1]));
    }
    this.coastN = seg.length / 3;
    this.coastVAO = this.mesh(new Float32Array(seg), [3]).vao;
    this.arcs = new Map();
  }

  mesh(data, sizes) {
    const gl = this.gl, vao = gl.createVertexArray(), buf = gl.createBuffer(), stride = sizes.reduce((a, b) => a + b) * 4;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    let at = 0;
    sizes.forEach((n, i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride, at); at += n * 4; });
    gl.bindVertexArray(null);
    return { vao, buf };
  }

  // setArcs takes [{ key, pts }]; an arc already there keeps its mesh.
  setArcs(arcs) {
    const gl = this.gl, keep = new Set(arcs.map(a => a.key));
    for (const [k, m] of this.arcs) if (!keep.has(k)) { gl.deleteVertexArray(m.vao); gl.deleteBuffer(m.buf); this.arcs.delete(k); }
    for (const { key, pts } of arcs) {
      if (this.arcs.has(key)) continue;
      const out = [], n = pts.length - 1;
      pts.forEach((p, i) => {
        const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n, i + 1)], d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], len = Math.hypot(...d) || 1;
        for (const side of [-1, 1]) out.push(...p, d[0] / len, d[1] / len, d[2] / len, i / n, side);
      });
      this.arcs.set(key, { ...this.mesh(new Float32Array(out), [3, 3, 2]), n: out.length / 8 });
    }
  }

  // draw: cam { rot (column-major 3x3), x, y, r in device pixels }, arcs
  // [{ key, color [r, g, b], lit (brightness), flow (crossings so far), move
  // (light runs), grow (0..1 drawn), dash (dashes per arc) }].
  draw(cam, sun, time, dpr, arcs) {
    const gl = this.gl, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    gl.viewport(0, 0, w, h);
    const use = ({ p, u }) => {
      gl.useProgram(p);
      gl.uniformMatrix3fv(u.uRot, false, cam.rot);
      gl.uniform2f(u.uCenter, cam.x, h - cam.y);
      gl.uniform1f(u.uR, cam.r);
      if (u.uSize) gl.uniform2f(u.uSize, w, h);
      if (u.uSun) gl.uniform3fv(u.uSun, sun);
      return u;
    };
    gl.disable(gl.BLEND);
    let u = use(this.planet);
    gl.uniform1f(u.uTime, time);
    gl.uniform1f(u.uDpr, dpr);
    gl.bindVertexArray(this.empty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE); // light adds up
    use(this.coast);
    gl.bindVertexArray(this.coastVAO);
    gl.drawArrays(gl.LINES, 0, this.coastN);

    u = use(this.arc);
    gl.uniform1f(u.uWidth, 9 * dpr);
    for (const a of arcs) {
      const m = this.arcs.get(a.key);
      if (!m || a.grow <= 0) continue;
      gl.uniform3fv(u.uColor, a.color);
      gl.uniform1f(u.uLit, a.lit);
      gl.uniform1f(u.uFlow, a.flow % 1);
      gl.uniform1f(u.uShift, a.flow * a.dash * 0.35 % 1);
      gl.uniform1f(u.uMove, a.move ? 1 : 0);
      gl.uniform1f(u.uGrow, a.grow >= 1 ? 1.1 : a.grow);
      gl.uniform1f(u.uDash, a.dash);
      gl.bindVertexArray(m.vao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, m.n);
    }
    gl.bindVertexArray(null);
  }

  destroy() {
    const lose = this.gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext(); // browsers allow only a few live contexts
  }
}
