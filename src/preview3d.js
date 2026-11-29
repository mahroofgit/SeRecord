// Sol3D 3D preview: STL viewer + per-colour renders.
// Source for vendor/preview3d.js (built with esbuild, see README).
import {
  WebGLRenderer,
  Scene,
  PerspectiveCamera,
  HemisphereLight,
  DirectionalLight,
  AmbientLight,
  Mesh,
  MeshStandardMaterial,
  Color,
  DoubleSide,
  Box3,
  Vector3,
  SRGBColorSpace,
  ACESFilmicToneMapping,
  BufferGeometry,
  BufferAttribute,
} from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

// Look of each filament finish
const FINISH = {
  matte: { roughness: 0.92, metalness: 0.0 },
  basic: { roughness: 0.55, metalness: 0.05 },
  silk: { roughness: 0.28, metalness: 0.45 },
};
export function finishFor(type) {
  const t = String(type || "").toLowerCase();
  if (t.includes("silk")) return "silk";
  if (t.includes("matte")) return "matte";
  return "basic";
}

/* ---------- STL reading with built-in simplification ----------
   Binary STL: 84-byte header + 50 bytes per triangle. Big files are reduced by
   vertex clustering while reading, so the full-size mesh is never built in memory. */
const tick = () => new Promise((r) => setTimeout(r, 0));

function isBinarySTL(buf) {
  if (buf.byteLength < 84) return false;
  const n = new DataView(buf).getUint32(80, true);
  const expected = 84 + n * 50;
  if (n > 0 && expected === buf.byteLength) return true;
  // some exporters add trailing bytes; ASCII files start with "solid" and contain "facet"
  const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(1024, buf.byteLength)));
  const looksAscii = /^\s*solid/i.test(head) && /facet/i.test(head);
  return !looksAscii && n > 0 && expected <= buf.byteLength;
}

function flatGeometry(pos) {
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(pos, 3));
  g.computeVertexNormals(); // non-indexed → flat face normals
  return g;
}

export async function parseSTL(buf, { maxTris = 400000, onProgress = () => {} } = {}) {
  if (!isBinarySTL(buf)) {
    onProgress("Reading text STL…");
    await tick();
    const geo = new STLLoader().parse(buf);
    const n = geo.attributes.position.count / 3;
    if (n <= maxTris) return { geo, triangles: n, original: n };
    return simplifyPositions(geo.attributes.position.array, n, maxTris, onProgress);
  }
  const dv = new DataView(buf);
  const n = dv.getUint32(80, true);
  if (n <= maxTris) {
    const pos = new Float32Array(n * 9);
    for (let i = 0, o = 84; i < n; i++, o += 50) {
      for (let k = 0; k < 9; k++) pos[i * 9 + k] = dv.getFloat32(o + 12 + k * 4, true);
      if ((i & 0x3ffff) === 0) {
        onProgress(`Reading ${Math.round((i / n) * 100)}%`);
        await tick();
      }
    }
    return { geo: flatGeometry(pos), triangles: n, original: n };
  }
  return simplifyBinary(dv, n, maxTris, onProgress);
}

// vertex clustering on a binary STL straight from the file bytes
async function simplifyBinary(dv, n, maxTris, onProgress) {
  const get = (i, v, k) => dv.getFloat32(84 + i * 50 + 12 + v * 12 + k * 4, true);
  return cluster(n, get, maxTris, onProgress);
}
async function simplifyPositions(arr, n, maxTris, onProgress) {
  const get = (i, v, k) => arr[i * 9 + v * 3 + k];
  return cluster(n, get, maxTris, onProgress);
}

async function cluster(n, get, maxTris, onProgress) {
  // bounding box
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    for (let v = 0; v < 3; v++)
      for (let k = 0; k < 3; k++) {
        const x = get(i, v, k);
        if (x < min[k]) min[k] = x;
        if (x > max[k]) max[k] = x;
      }
    if ((i & 0x3ffff) === 0) {
      onProgress(`Measuring model ${Math.round((i / n) * 100)}%`);
      await tick();
    }
  }
  const ext = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  // grid size: surface triangles grow ~ g², so aim g from the target and refine once
  let g = Math.round(Math.sqrt(maxTris / 2.2));
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await clusterAt(n, get, min, ext, g, onProgress, attempt);
    if (res.tris <= maxTris * 1.25 || attempt === 2) {
      onProgress("Building model…");
      await tick();
      const geo = new BufferGeometry();
      geo.setAttribute("position", new BufferAttribute(res.pos, 3));
      geo.setIndex(new BufferAttribute(res.idx, 1));
      geo.computeVertexNormals();
      return { geo, triangles: res.tris, original: n };
    }
    g = Math.max(40, Math.floor(g * Math.sqrt(maxTris / res.tris) * 0.95));
  }
}

async function clusterAt(n, get, min, ext, g, onProgress, attempt) {
  const s = (g - 1) / ext;
  const cells = new Map();
  let sums = new Float64Array(3 * 65536), counts = new Uint32Array(65536), nv = 0;
  let idx = new Uint32Array(Math.min(n, 1 << 20) * 3), nt = 0;
  const id = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    for (let v = 0; v < 3; v++) {
      const x = get(i, v, 0), y = get(i, v, 1), z = get(i, v, 2);
      const key = ((x - min[0]) * s | 0) + g * (((y - min[1]) * s | 0) + g * ((z - min[2]) * s | 0));
      let c = cells.get(key);
      if (c === undefined) {
        c = nv++;
        cells.set(key, c);
        if (nv > counts.length) {
          const s2 = new Float64Array(sums.length * 2); s2.set(sums); sums = s2;
          const c2 = new Uint32Array(counts.length * 2); c2.set(counts); counts = c2;
        }
      }
      sums[c * 3] += x; sums[c * 3 + 1] += y; sums[c * 3 + 2] += z; counts[c]++;
      id[v] = c;
    }
    if (id[0] !== id[1] && id[1] !== id[2] && id[0] !== id[2]) {
      if (nt * 3 + 3 > idx.length) { const i2 = new Uint32Array(idx.length * 2); i2.set(idx); idx = i2; }
      idx[nt * 3] = id[0]; idx[nt * 3 + 1] = id[1]; idx[nt * 3 + 2] = id[2]; nt++;
    }
    if ((i & 0x3ffff) === 0) {
      onProgress(`Simplifying${attempt ? " (pass " + (attempt + 1) + ")" : ""} ${Math.round((i / n) * 100)}%`);
      await tick();
    }
  }
  const pos = new Float32Array(nv * 3);
  for (let c = 0; c < nv; c++) {
    pos[c * 3] = sums[c * 3] / counts[c];
    pos[c * 3 + 1] = sums[c * 3 + 1] / counts[c];
    pos[c * 3 + 2] = sums[c * 3 + 2] / counts[c];
  }
  return { pos, idx: idx.slice(0, nt * 3), tris: nt };
}

export function createViewer(canvas) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.25;
  renderer.setClearColor(0x000000, 0);

  const scene = new Scene();
  scene.add(new HemisphereLight(0xffffff, 0x475569, 1.6));
  scene.add(new AmbientLight(0xffffff, 0.25));
  const key = new DirectionalLight(0xffffff, 2.2);
  key.position.set(3, 5, 4);
  scene.add(key);
  const fill = new DirectionalLight(0xbfd7ff, 0.9);
  fill.position.set(-4, 2, -3);
  scene.add(fill);
  const rim = new DirectionalLight(0xffffff, 0.7);
  rim.position.set(0, -3, -5);
  scene.add(rim);

  const camera = new PerspectiveCamera(35, 1, 0.01, 100);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.enablePan = false;
  controls.minDistance = 1.2;
  controls.addEventListener("change", () => (dirty = true));
  controls.maxDistance = 12;

  // DoubleSide: many STLs have open or flipped faces
  const material = new MeshStandardMaterial({ color: 0x9ca3af, side: DoubleSide, ...FINISH.basic });
  let mesh = null;
  let running = true;
  let dirty = true; // redraw only when something changed (saves battery)
  let size = { w: 1, h: 1 };

  function resize() {
    const r = canvas.getBoundingClientRect();
    size = { w: Math.max(1, r.width), h: Math.max(1, r.height) };
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(size.w, size.h, false);
    camera.aspect = size.w / size.h;
    camera.updateProjectionMatrix();
    dirty = true;
  }

  function loop() {
    if (!running) return;
    if (controls.update() || dirty) {
      renderer.render(scene, camera);
      dirty = false;
    }
    requestAnimationFrame(loop);
  }

  function resetView() {
    // 3/4 view from the front, slightly above
    camera.position.set(2.2, 1.6, 3.2);
    controls.target.set(0, 0, 0);
    controls.update();
    dirty = true;
  }

  function loadSTL(buffer) {
    return setGeometry(new STLLoader().parse(buffer));
  }

  function setGeometry(geo) {
    if (!geo.attributes.position || geo.attributes.position.count < 3) throw new Error("No triangles found in this file.");
    geo.rotateX(-Math.PI / 2); // STL is Z-up, three.js is Y-up
    geo.computeBoundingBox();
    const box = geo.boundingBox;
    const c = new Vector3();
    box.getCenter(c);
    geo.translate(-c.x, -c.y, -c.z);
    const s = new Vector3();
    box.getSize(s);
    const scale = 2 / Math.max(s.x, s.y, s.z || 1);
    geo.scale(scale, scale, scale);
    if (!geo.attributes.normal) geo.computeVertexNormals();
    if (mesh) {
      scene.remove(mesh);
      mesh.geometry.dispose();
    }
    mesh = new Mesh(geo, material);
    scene.add(mesh);
    dirty = true;
    resetView();
    return { size: s.toArray() };
  }

  function setColor(hex, finish = "basic") {
    material.color = new Color(hex);
    Object.assign(material, FINISH[finish] || FINISH.basic);
    material.needsUpdate = true;
    dirty = true;
  }

  // Render the current view in a given colour to a square canvas (transparent background)
  function snapshot(hex, finish, px = 360) {
    const prev = { color: material.color.clone(), roughness: material.roughness, metalness: material.metalness };
    const prevRatio = renderer.getPixelRatio();
    setColor(hex, finish);
    renderer.setPixelRatio(1);
    renderer.setSize(px, px, false);
    // keep the same framing as the viewer, fitted into a square
    const aspect = size.w / size.h;
    const fovBefore = camera.fov;
    camera.aspect = 1;
    if (aspect < 1) camera.fov = (2 * Math.atan(Math.tan((fovBefore * Math.PI) / 360) / aspect) * 180) / Math.PI;
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
    const out = document.createElement("canvas");
    out.width = out.height = px;
    out.getContext("2d").drawImage(canvas, 0, 0, px, px);
    // restore
    camera.fov = fovBefore;
    material.color.copy(prev.color);
    material.roughness = prev.roughness;
    material.metalness = prev.metalness;
    renderer.setPixelRatio(prevRatio);
    resize();
    dirty = true;
    return out;
  }

  function dispose() {
    running = false;
    controls.dispose();
    if (mesh) mesh.geometry.dispose();
    material.dispose();
    renderer.dispose();
  }

  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();
  resetView();
  loop();

  return {
    loadSTL,
    setGeometry,
    setColor,
    snapshot,
    resetView,
    hasModel: () => !!mesh,
    dispose: () => {
      ro.disconnect();
      dispose();
    },
  };
}
