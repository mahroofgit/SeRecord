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

export function createViewer(canvas) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setClearColor(0x000000, 0);

  const scene = new Scene();
  scene.add(new HemisphereLight(0xffffff, 0x334155, 1.4));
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
  controls.maxDistance = 12;

  // DoubleSide: many STLs have open or flipped faces
  const material = new MeshStandardMaterial({ color: 0x9ca3af, side: DoubleSide, ...FINISH.basic });
  let mesh = null;
  let running = true;
  let size = { w: 1, h: 1 };

  function resize() {
    const r = canvas.getBoundingClientRect();
    size = { w: Math.max(1, r.width), h: Math.max(1, r.height) };
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(size.w, size.h, false);
    camera.aspect = size.w / size.h;
    camera.updateProjectionMatrix();
  }

  function loop() {
    if (!running) return;
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(loop);
  }

  function resetView() {
    // 3/4 view from the front, slightly above
    camera.position.set(2.2, 1.6, 3.2);
    controls.target.set(0, 0, 0);
    controls.update();
  }

  function loadSTL(buffer) {
    const geo = new STLLoader().parse(buffer);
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
    resetView();
    return { triangles: geo.attributes.position.count / 3, size: s.toArray() };
  }

  function setColor(hex, finish = "basic") {
    material.color = new Color(hex);
    Object.assign(material, FINISH[finish] || FINISH.basic);
    material.needsUpdate = true;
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
