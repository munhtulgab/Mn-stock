import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  Group,
  MathUtils,
  Mesh,
  MeshStandardMaterial,
  NeutralToneMapping,
  type Object3D,
  PCFShadowMap,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  PMREMGenerator,
  Points,
  Raycaster,
  Scene,
  ShaderMaterial,
  ShadowMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { gainChart, STAGE_HEIGHT } from "@/lib/gainBars";

/**
 * The 3D stage of the portfolio card: a charging bull and a clawing bear,
 * with the reader's own daily gains standing behind them.
 *
 * Where the two meet, and whose blows land harder, comes from `share`: how
 * much of today's movement was up. The rest is staging.
 *
 * Loaded on its own, after the page: three.js is most of what this weighs,
 * and the figures above it must never wait for it.
 */

const { lerp, clamp, smoothstep } = MathUtils;
const inOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);

/** The value at `x` along [[time, value], …], eased from point to point. */
function key(x: number, points: readonly (readonly [number, number])[]): number {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [t, v] = points[i];
    const [t0, v0] = points[i - 1];
    if (x <= t) return lerp(v0, v, smoothstep(x, t0, t));
  }
  return points[points.length - 1][1];
}

/**
 * CSS pixels to one unit of the scene, where the card is wide enough; and on
 * a stage too short for that, the share of its height a unit takes instead.
 */
const SCALE = 54;
const SCALE_OF_HEIGHT = 0.21;
/** The two of them, horn to rear, in units: 3.57 of bull and 2.57 of bear. */
const BULL = 3.57;
const BEAR = 2.57;
/** Pixels of ground in front of their feet, on a full-height stage. */
const APRON = 34;
/** As far from the middle as the fight may drift on a wide card. */
const ROAM = 2.4;

const DISTANCE = 15;
const TILT = 0.1;
/** How far behind them the chart stands. */
const WALL = -2.4;

/** Milliseconds: walking to the meeting point, and one exchange of blows. */
const PUSH = 1300;
const CLASH = 2300;
/**
 * It fights for a few seconds when it comes into view, then stands still with
 * nothing being drawn, and trades one more exchange now and then. A loop left
 * running would warm the phone for as long as the page was open.
 */
const LIVELY = 7400;
const REST = 9000;

const UP = new Color("#0b6b3f");
const DOWN = new Color("#8c1f28");
const UP_TODAY = new Color("#19b56b");
const DOWN_TODAY = new Color("#d8343f");

export interface ArenaOptions {
  share: number;
  gains: number[];
  /** One still pose and no movement, for a reader who has asked for none. */
  still: boolean;
  /** The browser took the drawing context back; it has to be built again. */
  onLost: () => void;
}

export interface Arena {
  /** New figures: the two walk to where they now meet. */
  update(share: number, gains: number[]): void;
  /** The opening: from the middle to where today stands, with a first blow. */
  enter(): void;
  dispose(): void;
}

/**
 * Short hair, drawn into the light rather than the shape: it breaks up the
 * reflections, so the bodies read as hide and not as plastic.
 */
function hide(material: MeshStandardMaterial, fineness: number, depth: number) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vRest;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvRest = position;");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vRest;
float hash3(vec3 p) { p = fract(p * .3183099 + .1); p *= 17.; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float noise3(vec3 x) {
  vec3 i = floor(x), f = fract(x); f = f * f * (3. - 2. * f);
  return mix(
    mix(mix(hash3(i), hash3(i + vec3(1, 0, 0)), f.x), mix(hash3(i + vec3(0, 1, 0)), hash3(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash3(i + vec3(0, 0, 1)), hash3(i + vec3(1, 0, 1)), f.x), mix(hash3(i + vec3(0, 1, 1)), hash3(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}
float fur(vec3 p) {
  vec3 q = vec3(p.x * .86 + p.y * .5, (p.y * .86 - p.x * .5) * .34, p.z) * ${fineness.toFixed(1)};
  return noise3(q) * .65 + noise3(q * 2.1 + 7.) * .35;
}`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        `#include <normal_fragment_maps>
{
  float f = fur(vRest);
  vec2 slope = vec2(dFdx(f), dFdy(f)) * ${depth.toFixed(3)};
  vec3 sx = dFdx(-vViewPosition), sy = dFdy(-vViewPosition);
  vec3 a = cross(sy, normal), b = cross(normal, sx);
  float d = dot(sx, a) * faceDirection;
  normal = normalize(abs(d) * normal - sign(d) * (slope.x * a + slope.y * b));
  diffuseColor.rgb *= .8 + .4 * f;
}`,
      );
  };
}

/** Dust, breath and sparks, out of one small pool of points. */
function makeDust() {
  const COUNT = 72;
  const from = new Float32Array(COUNT * 3);
  const speed = new Float32Array(COUNT * 3);
  const born = new Float64Array(COUNT).fill(-1e9);
  const life = new Float32Array(COUNT).fill(1);
  const size = new Float32Array(COUNT);
  const spark = new Uint8Array(COUNT);
  let next = 0;

  const geometry = new BufferGeometry();
  const place = new BufferAttribute(new Float32Array(COUNT * 3), 3);
  const look = new BufferAttribute(new Float32Array(COUNT * 3), 3);
  geometry.setAttribute("position", place);
  geometry.setAttribute("look", look);
  const material = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { ratio: { value: 1 } },
    vertexShader: `attribute vec3 look; varying vec2 o; uniform float ratio;
void main() { o = look.yz; gl_PointSize = look.x * ratio; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
    fragmentShader: `varying vec2 o;
void main() {
  float r = length(gl_PointCoord - .5) * 2.;
  float a = o.y > .5 ? pow(max(0., 1. - r), 2.2) * 1.6 : smoothstep(1., .0, r) * .24;
  gl_FragColor = vec4(o.y > .5 ? vec3(1., .82, .45) : vec3(.86, .93, .88), a * o.x);
}`,
  });
  const points = new Points(geometry, material);
  points.frustumCulled = false;

  return {
    points,
    ratio: material.uniforms.ratio as { value: number },
    emit(
      now: number,
      at: [number, number, number],
      velocity: [number, number, number],
      px: number,
      ms: number,
      isSpark: boolean,
    ) {
      from.set(at, next * 3);
      speed.set(velocity, next * 3);
      born[next] = now;
      life[next] = ms;
      size[next] = px;
      spark[next] = isSpark ? 1 : 0;
      next = (next + 1) % COUNT;
    },
    /** Moves everything to `now`; whether any of it is still in the air. */
    blow(now: number): boolean {
      let any = false;
      for (let i = 0; i < COUNT; i++) {
        const t = (now - born[i]) / life[i];
        const on = t >= 0 && t < 1;
        any ||= on;
        const s = (t * life[i]) / 1000;
        const isSpark = spark[i] === 1;
        const run = isSpark ? s : (1 - Math.exp(-3 * s)) / 3;
        const j = i * 3;
        place.array[j] = from[j] + speed[j] * run;
        place.array[j + 1] = Math.max(0.02, from[j + 1] + speed[j + 1] * run - (isSpark ? 2.6 * s * s : 0));
        place.array[j + 2] = from[j + 2] + speed[j + 2] * run;
        look.array[j] = on ? size[i] * (isSpark ? 1 - t * 0.6 : 0.5 + t * 1.3) : 0;
        look.array[j + 1] = on ? (isSpark ? 1 - t : Math.sin(Math.PI * Math.sqrt(t)) * 0.8) : 0;
        look.array[j + 2] = spark[i];
      }
      place.needsUpdate = true;
      look.needsUpdate = true;
      return any;
    },
  };
}

type Bones = Record<string, Object3D>;

async function loadAnimal(url: string, fineness: number, depth: number) {
  const { scene } = await new GLTFLoader().loadAsync(url);
  const bones: Bones = {};
  scene.traverse((part) => {
    bones[part.name] ??= part;
    if (!(part instanceof Mesh)) return;
    part.castShadow = true;
    part.frustumCulled = false;
    const material = part.material as MeshStandardMaterial;
    if (material.name === "body") hide(material, fineness, depth);
    if (material.name === "eye") material.emissiveIntensity = 2.4;
  });
  const holder = new Group();
  holder.add(scene);
  return { holder, bones };
}

const turn = (bone: Object3D, z: number, x = 0, y = 0) => bone.rotation.set(x, y, z);

export async function createArena(
  canvas: HTMLCanvasElement,
  { share, gains, still, onLost }: ArenaOptions,
): Promise<Arena> {
  // Both models first: a canvas is not worth a drawing context until there is
  // something to draw, and a phone hands out only a few of them.
  const [bull, bear] = await Promise.all([
    loadAnimal("/3d/bull.glb", 34, 0.02),
    loadAnimal("/3d/bear.glb", 26, 0.045),
  ]);

  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "low-power" });
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;

  const scene = new Scene();
  const camera = new PerspectiveCamera(17, 1.3, 1, 80);
  const pmrem = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  scene.environment = pmrem.fromScene(room, 0.04).texture;
  scene.environmentIntensity = 0.34;
  pmrem.dispose();
  room.dispose();

  const sun = new DirectionalLight(0xfff6e8, 3.1);
  sun.position.set(-3, 7.5, 6);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.radius = 4;
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.03;
  Object.assign(sun.shadow.camera, { left: -7.5, right: 7.5, top: 5, bottom: -3.5, near: 1, far: 22 });
  const rim = new DirectionalLight(0xe6fff4, 3.4);
  rim.position.set(0.5, 5, -6);
  scene.add(sun, rim, bull.holder, bear.holder);

  // The ground is the day's own split: green as far as the bull has come.
  const ground = new Mesh(
    new PlaneGeometry(60, 9),
    new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      uniforms: {
        edge: { value: 0 },
        up: { value: new Color("#0f7a4b") },
        down: { value: new Color("#8a2730") },
      },
      vertexShader: `varying vec2 p;
void main() { vec4 w = modelMatrix * vec4(position, 1.); p = w.xz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `uniform float edge; uniform vec3 up, down; varying vec2 p;
void main() {
  gl_FragColor = vec4(mix(up, down, smoothstep(-.02, .02, p.x - edge)), .66 * smoothstep(-2.3, -.2, p.y));
  #include <colorspace_fragment>
}`,
    }),
  );
  const shade = new Mesh(new PlaneGeometry(60, 9), new ShadowMaterial({ opacity: 0.5 }));
  ground.rotation.x = shade.rotation.x = -Math.PI / 2;
  shade.position.y = 0.002;
  shade.receiveShadow = true;
  scene.add(ground, shade);

  const dust = makeDust();
  scene.add(dust.points);
  let seed = 7;
  const chance = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

  // ---- the chart behind them -------------------------------------------
  const box = new BoxGeometry(1, 1, 1);
  const line = new Mesh(
    box,
    new MeshStandardMaterial({ color: "#6fa68c", emissive: "#6fa68c", emissiveIntensity: 0.35, roughness: 1 }),
  );
  scene.add(line);
  interface Post {
    mesh: Mesh<BoxGeometry, MeshStandardMaterial>;
    x: number;
    width: number;
    bottom: number;
    top: number;
  }
  let posts: Post[] = [];
  let rise = { from: 1, at: 0 };
  let lineY = 0;

  /** Height of the camera, set so the ground stays `APRON` from the bottom. */
  let lift = 1.9;
  const wall = new Plane(new Vector3(0, 0, 1), -WALL);
  const front = new PerspectiveCamera();
  const ray = new Raycaster();
  const pointer = new Vector2();

  /** The spot on the wall that is drawn at this pixel of the stage. */
  function onWall(x: number, y: number): Vector3 {
    pointer.set((x / canvas.clientWidth) * 2 - 1, 1 - (y / canvas.clientHeight) * 2);
    ray.setFromCamera(pointer, front);
    return ray.ray.intersectPlane(wall, new Vector3()) ?? new Vector3();
  }

  function plan() {
    front.copy(camera);
    front.position.set(0, lift + Math.sin(TILT) * DISTANCE, Math.cos(TILT) * DISTANCE);
    front.lookAt(0, lift, 0);
    front.updateMatrixWorld();

    const chart = gainChart(gains, canvas.clientWidth, canvas.clientHeight);
    for (const { mesh } of posts.splice(chart.bars.length)) {
      scene.remove(mesh);
      mesh.material.dispose();
    }
    posts = chart.bars.map((bar, i) => {
      const mesh = posts[i]?.mesh ?? new Mesh(box, new MeshStandardMaterial({ roughness: 0.62, metalness: 0.1 }));
      if (!mesh.parent) scene.add(mesh);
      const today = i === chart.bars.length - 1;
      const colour = bar.rose ? (today ? UP_TODAY : UP) : today ? DOWN_TODAY : DOWN;
      mesh.material.color.copy(colour);
      mesh.material.emissive.copy(colour);
      mesh.material.emissiveIntensity = today ? 0.5 : 0.2;
      const low = onWall(bar.x, bar.y + bar.height);
      const high = onWall(bar.x + bar.width, bar.y);
      return { mesh, x: (low.x + high.x) / 2, width: high.x - low.x, bottom: low.y, top: high.y };
    });
    const a = onWall(chart.left, chart.zero);
    const b = onWall(chart.right, chart.zero);
    lineY = a.y;
    line.position.set((a.x + b.x) / 2, a.y, WALL);
    line.scale.set(b.x - a.x, 0.018, 0.02);
  }

  /** The bars out of the line, once; whether they are still growing. */
  function grow(now: number): boolean {
    const t = still ? 1 : clamp((now - rise.at) / 520, 0, 1);
    const part = lerp(rise.from, 1, inOut(t));
    for (const post of posts) {
      const bottom = lerp(lineY, post.bottom, part);
      const top = lerp(lineY, post.top, part);
      post.mesh.position.set(post.x, (bottom + top) / 2, WALL - 0.13);
      post.mesh.scale.set(post.width, Math.max(0.001, top - bottom), 0.26);
    }
    return t < 1;
  }

  // ---- the fight -------------------------------------------------------
  /** Leftmost and rightmost places the two can meet on a card this wide. */
  let low = 0;
  let high = 0;
  const spot = (s: number) => lerp(low, high, clamp(s, 0, 1));
  let edge = 0;
  let from = 0;
  let to = 0;
  let pushedAt = -1e9;
  let clashedAt = -1e9;
  let struck = 0;
  let livelyUntil = 0;
  let life = still ? 0 : 1;
  let steps = 0;
  let shake = 0;
  let view = 0;
  let viewTo = 0;
  let dragging = false;
  const at = new Vector3();

  function clash(now: number) {
    clashedAt = now;
    struck = 0;
  }

  /** Everything in its place for `now`; whether anything is still moving. */
  function pose(now: number): boolean {
    const push = clamp((now - pushedAt) / PUSH, 0, 1);
    const was = edge;
    edge = lerp(from, to, inOut(push));
    steps += Math.abs(edge - was) * 4.2;
    const walking = push > 0 && push < 1 ? Math.sin(Math.PI * push) : 0;
    const c = clamp((now - clashedAt) / CLASH, 0, 1);
    const fighting = c > 0 && c < 1;
    const t = now / 1000;
    const breath = Math.sin(t * 2.6) * life;
    const sway = Math.sin(t * 1.5) * life;
    // Whose blows land harder.
    const winning = clamp(share, 0, 1);
    const bullForce = 0.55 + 0.45 * winning;
    const bearForce = 1 - 0.45 * winning;

    // One exchange. The bull backs off, rams and hooks upward; the bear is
    // thrown back, rears, and brings both paws down on it.
    const ram = key(c, [[0, 0], [0.17, -0.38], [0.265, 0.44], [0.36, 0.34], [0.6, 0], [0.74, 0], [0.8, -0.14 * bearForce], [1, 0]]);
    const toss = key(c, [[0, 0], [0.17, -0.13], [0.25, -0.1], [0.35, 0.3], [0.55, 0.02], [0.74, 0.04], [0.8, -0.16 * bearForce], [1, 0]]);
    const flung = key(c, [[0, 0], [0.252, 0], [0.35, 0.3 * bullForce], [0.6, 0.1], [0.72, 0.07], [0.8, -0.15], [1, 0]]);
    const lean = key(c, [[0, 0], [0.25, 0.04], [0.35, -0.17 * bullForce], [0.56, -0.13], [0.69, -0.14], [0.79, 0.17], [1, 0]]);
    const nearPaw = key(c, [[0, 0], [0.24, -0.22], [0.36, -0.62], [0.54, -0.72], [0.69, -1], [0.79, 0.3], [0.88, 0.2], [1, 0]]);
    const farPaw = key(c, [[0, 0], [0.24, -0.1], [0.36, -0.7], [0.54, -0.62], [0.69, -0.95], [0.8, 0.3], [1, 0]]);
    const roar = key(c, [[0, 0], [0.3, 0.05], [0.42, 0.16], [0.66, 0.2], [0.8, 0.1], [1, 0]]);

    const gallop = Math.sin(steps * 2) * walking;
    const reach = Math.max(0, ram);
    const b = bull.bones;
    bull.holder.position.set(edge - 0.06 + ram + Math.sin(t * 3.1) * 0.008 * life, Math.abs(Math.sin(steps * 2)) * walking * 0.1, 0.1);
    bull.holder.rotation.y = -0.13;
    turn(b.root, ram * (ram < 0 ? 0.1 : -0.06) + gallop * 0.05);
    turn(b.hips, -gallop * 0.04);
    turn(b.chest, breath * 0.008 + gallop * 0.05 - toss * 0.1);
    b.chest.scale.set(1, 1 + breath * 0.01, 1 + breath * 0.018);
    turn(b.neck, breath * 0.022 + toss * 0.42 + gallop * 0.06, 0, sway * 0.02);
    turn(b.head, breath * 0.02 + toss * 0.66, sway * 0.04 + toss * 0.25, sway * 0.04);
    turn(b.farmN, 0.05 * breath + reach * 0.5 + gallop * 0.45 - Math.max(0, -ram) * 0.3);
    turn(b.fshinN, reach * 0.18 + Math.max(0, gallop) * 0.8);
    turn(b.fhoofN, reach * 0.5);
    turn(b.farmF, -0.05 * breath + reach * 0.35 - gallop * 0.45);
    turn(b.fshinF, reach * 0.12 + Math.max(0, -gallop) * 0.8);
    turn(b.fhoofF, reach * 0.4);
    for (const [side, stride] of [["N", gallop], ["F", -gallop]] as const) {
      turn(b[`thigh${side}`], -ram * 0.62 - stride * 0.3);
      turn(b[`hshin${side}`], ram * 0.3 + stride * 0.2);
      turn(b[`hcan${side}`], ram * 0.28);
      turn(b[`hhoof${side}`], ram * 0.1 + stride * 0.1);
    }
    turn(b.tail1, Math.sin(t * 3.4) * 0.09 * life + ram * 0.5, sway * 0.25);
    turn(b.tail2, Math.sin(t * 3.4 - 0.8) * 0.15 * life + ram * 0.4, sway * 0.3);
    turn(b.tail3, Math.sin(t * 3.4 - 1.6) * 0.22 * life + ram * 0.4, sway * 0.3);

    const r = bear.bones;
    const stride = Math.sin(steps * 2.3) * walking;
    bear.holder.position.set(edge + 0.06 + flung - Math.sin(t * 2.2) * 0.008 * life, -Math.max(0, lean) * 0.12, 0.05);
    bear.holder.rotation.y = 0.13;
    turn(r.root, lean * 0.25);
    turn(r.hips, lean * 0.25);
    turn(r.belly, lean * 0.35 + breath * 0.006);
    turn(r.chest, lean * 0.5 + breath * 0.01, 0, sway * 0.03);
    r.chest.scale.set(1 + breath * 0.01, 1 + breath * 0.008, 1 + breath * 0.016);
    turn(r.neck, lean * 0.2 - breath * 0.012, 0, sway * 0.04);
    turn(r.head, -roar * 0.7 + lean * 0.3 + breath * 0.012, sway * 0.03, sway * 0.06);
    turn(r.jaw, roar * 1.1 + 0.03 * (1 + breath) * life);
    turn(r.armN, nearPaw + Math.sin(t * 2.3) * 0.05 * life);
    turn(r.foreN, nearPaw * 0.42 + Math.sin(t * 2.3 + 0.6) * 0.05 * life);
    turn(r.pawN, -nearPaw * 0.55 + Math.sin(t * 2.3 + 1) * 0.07 * life);
    turn(r.armF, farPaw + Math.sin(t * 2.3 + 2) * 0.06 * life);
    turn(r.foreF, farPaw * 0.35 + Math.sin(t * 2.3 + 2.6) * 0.05 * life);
    turn(r.pawF, -farPaw * 0.45);
    for (const [side, leg] of [["N", stride], ["F", -stride]] as const) {
      turn(r[`leg${side}`], -lean * 0.7 + leg * 0.26);
      turn(r[`shin${side}`], -lean * 0.25 + Math.max(0, leg) * 0.22);
      turn(r[`foot${side}`], -lean * 0.2 - leg * 0.16);
    }

    // Breath before the charge, dust from the hooves in it, and sparks where
    // horn and claw meet. Each once in an exchange.
    const once = (bit: number, when: number, act: () => void) => {
      if (!fighting || c < when || struck & bit) return;
      struck |= bit;
      act();
    };
    once(1, 0.04, () => {
      b.head.getWorldPosition(at);
      for (let i = 0; i < 5; i++) {
        dust.emit(now, [at.x + 0.24, at.y - 0.42, at.z + 0.18], [0.5 + chance() * 0.5, -0.25 - chance() * 0.25, 0.3], 20 + chance() * 14, 700 + chance() * 300, false);
      }
    });
    once(2, 0.185, () => {
      for (const hoof of [b.hhoofN, b.hhoofF]) {
        hoof.getWorldPosition(at);
        for (let i = 0; i < 8; i++) {
          dust.emit(now, [at.x - 0.05 + chance() * 0.2, 0.06, at.z + chance() * 0.2], [-0.9 * chance() - 0.3, 0.35 + chance() * 0.7, (chance() - 0.4) * 0.7], 24 + chance() * 22, 650 + chance() * 450, false);
        }
      }
    });
    const sparks = (x: number, y: number, count: number, force: number) => {
      shake = force;
      for (let i = 0; i < count; i++) {
        const angle = chance() * Math.PI * 2;
        const fast = 0.6 + chance() * 1.5;
        dust.emit(now, [x, y, 0.55], [Math.cos(angle) * fast, Math.sin(angle) * fast + 0.45, 0.3], 6 + chance() * 7, 300 + chance() * 260, true);
      }
    };
    once(4, 0.265, () => sparks(edge + 0.42, 1.3, 16, 1));
    once(8, 0.785, () => sparks(edge - 0.12, 1.42, 12, 0.7));
    const drifting = dust.blow(now);

    ground.material.uniforms.edge.value = edge;
    if (!dragging) viewTo *= 0.94;
    view += (viewTo - view) * 0.16;
    shake *= 0.86;
    const turned = view + Math.sin(now * 0.09) * shake * 0.004;
    const height = lift + Math.cos(now * 0.11) * shake * 0.022;
    camera.position.set(
      Math.sin(turned) * Math.cos(TILT) * DISTANCE,
      height + Math.sin(TILT) * DISTANCE,
      Math.cos(turned) * Math.cos(TILT) * DISTANCE,
    );
    camera.lookAt(0, height, 0);

    const growing = grow(now);
    return push < 1 || fighting || drifting || growing || shake > 0.02;
  }

  // ---- when it is drawn ------------------------------------------------
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = 0;
  let visible = true;
  let gone = false;

  function draw(now: number) {
    pose(now);
    renderer.render(scene, camera);
  }

  function loop(now: number) {
    frame = 0;
    if (gone) return;
    const dt = Math.min(50, now - last);
    last = now;
    const lively = now < livelyUntil;
    life = clamp(life + (lively ? dt / 500 : -dt / 900), 0, 1);
    if (lively && now > clashedAt + CLASH + 500 && now > pushedAt + PUSH && livelyUntil - now > CLASH * 0.9) {
      clash(now);
    }
    const busy = pose(now);
    renderer.render(scene, camera);
    if (lively || busy || life > 0 || dragging || Math.abs(view) > 0.002) {
      frame = requestAnimationFrame(loop);
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!visible || document.hidden) return;
      clash(performance.now());
      wake(CLASH + 300);
    }, REST);
  }

  function wake(ms: number) {
    if (gone || !visible) return;
    if (still) {
      draw(performance.now());
      return;
    }
    livelyUntil = Math.max(livelyUntil, performance.now() + ms);
    clearTimeout(timer);
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(loop);
  }

  function size() {
    const width = canvas.clientWidth;
    const tall = canvas.clientHeight;
    if (!width || !tall) return;
    const ratio = Math.min(3, window.devicePixelRatio || 1);
    renderer.setPixelRatio(ratio);
    renderer.setSize(width, tall, false);
    dust.ratio.value = ratio;
    // The pair and a little air beside them, however narrow the phone.
    const scale = Math.min(SCALE, tall * SCALE_OF_HEIGHT, width / 6.62);
    const units = tall / scale;
    lift = units / 2 - (APRON * tall) / STAGE_HEIGHT / scale;
    camera.aspect = width / tall;
    camera.fov = MathUtils.radToDeg(2 * Math.atan(units / 2 / DISTANCE));
    camera.updateProjectionMatrix();
    const half = width / scale / 2;
    low = Math.max(-ROAM, -half + BULL - 0.24);
    high = Math.min(ROAM, half - BEAR + 0.1);
    if (low > high) low = high = (low + high) / 2;
    to = spot(share);
    if (performance.now() - pushedAt > PUSH) from = edge = to;
    plan();
    if (!frame) draw(performance.now());
  }

  size();
  const sizes = new ResizeObserver(size);
  sizes.observe(canvas);
  const sight = new IntersectionObserver(([entry]) => {
    const was = visible;
    visible = entry.isIntersecting;
    if (visible && !was) wake(LIVELY);
    if (!visible) {
      cancelAnimationFrame(frame);
      frame = 0;
      clearTimeout(timer);
    }
  });
  sight.observe(canvas);

  // A sideways drag looks round them and a tap sets off a blow; up and down
  // is left to the page, which is what `touch-action: pan-y` says.
  let startX = 0;
  let startView = 0;
  let moved = false;
  const down = (e: PointerEvent) => {
    if (still) return;
    dragging = true;
    moved = false;
    startX = e.clientX;
    startView = viewTo;
    canvas.setPointerCapture(e.pointerId);
    wake(2500);
  };
  const move = (e: PointerEvent) => {
    if (!dragging) return;
    moved ||= Math.abs(e.clientX - startX) > 6;
    viewTo = clamp(startView - ((e.clientX - startX) / canvas.clientWidth) * 2, -0.8, 0.8);
    wake(2500);
  };
  const release = (e: PointerEvent) => {
    const tapped = dragging && !moved && e.type === "pointerup";
    dragging = false;
    const now = performance.now();
    if (!tapped || now < clashedAt + CLASH) return;
    clash(now);
    wake(CLASH + 600);
  };
  const lost = (e: Event) => {
    e.preventDefault();
    if (!gone) onLost();
  };
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("webglcontextlost", lost);

  return {
    update(nextShare, nextGains) {
      share = nextShare;
      gains = nextGains;
      plan();
      const next = spot(share);
      if (still) {
        from = to = edge = next;
        draw(performance.now());
        return;
      }
      if (next !== to) {
        from = edge;
        to = next;
        pushedAt = performance.now();
      }
      wake(600);
    },
    enter() {
      if (still) {
        draw(performance.now());
        return;
      }
      const now = performance.now();
      from = edge = spot(0.5);
      to = spot(share);
      clash(now + 250);
      pushedAt = now + 250 + CLASH * 0.24;
      viewTo = view = -0.34;
      rise = { from: 0, at: now };
      wake(LIVELY);
    },
    dispose() {
      gone = true;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      sizes.disconnect();
      sight.disconnect();
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", release);
      canvas.removeEventListener("pointercancel", release);
      canvas.removeEventListener("webglcontextlost", lost);
      renderer.dispose();
      // Given back now rather than whenever the canvas is collected: Safari
      // keeps a small number of these, and every visit to the page takes one.
      renderer.forceContextLoss();
    },
  };
}
