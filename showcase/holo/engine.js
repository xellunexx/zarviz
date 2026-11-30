// Jarvis HoloStage Sandboxed WebGL2 Engine.
// Executes inside an opaque-origin `<iframe sandbox="allow-scripts">` (ZERO Tauri access, ZERO network access).
// Communicates strictly via typed window.postMessage with showcase/jarvis/holo-stage.js.
(() => {
  const {
    THREE,
    OrbitControls,
    GLTFLoader,
    RoomEnvironment,
  } = window.THREE_KIT;

  const TONE_CSS = {
    accent: '#78ffe2', teal: '#4ae8d4', sky: '#7cc8ff', amber: '#ffcf5c',
    coral: '#ff8a7a', lilac: '#b9a4ff', lime: '#b6f36b', red: '#ff6b6b', white: '#e8fffa',
  };
  const TONE_HEX = {
    accent: 0x78ffe2, teal: 0x38e8d4, sky: 0x60c8ff, amber: 0xffcf5c,
    coral: 0xff7b6b, lilac: 0xb99cff, lime: 0xaef562, red: 0xff5a6e, white: 0xeafffb,
  };

  // ============================================================================
  // Alpha-Preserving Holographic Bloom Post-Processor
  // Renders the 3D scene over a 100% transparent desktop background while letting
  // luminous cores/plasma/Fresnel edges radiate genuine soft HDR bloom into air.
  // ============================================================================
  const FULL_VS = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
  const THRESH_FS = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform float uThreshold;
    void main() {
      vec4 s = texture2D(tDiffuse, vUv);
      float luma = dot(s.rgb, vec3(0.2126, 0.7152, 0.0722));
      float k = smoothstep(uThreshold, uThreshold + 0.45, luma) * s.a;
      gl_FragColor = vec4(s.rgb * k, k);
    }
  `;
  const BLUR_FS = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform vec2 uDir;
    void main() {
      vec4 sum = texture2D(tDiffuse, vUv) * 0.227027;
      sum += texture2D(tDiffuse, vUv + uDir * 1.384615) * 0.316216;
      sum += texture2D(tDiffuse, vUv - uDir * 1.384615) * 0.316216;
      sum += texture2D(tDiffuse, vUv + uDir * 3.230769) * 0.070270;
      sum += texture2D(tDiffuse, vUv - uDir * 3.230769) * 0.070270;
      gl_FragColor = sum;
    }
  `;
  const COMP_FS = `
    precision highp float;
    varying vec2 vUv;
    uniform sampler2D tScene;
    uniform sampler2D tBloom;
    uniform float uBloomStrength;
    void main() {
      vec4 s = texture2D(tScene, vUv);
      vec4 b = texture2D(tBloom, vUv);
      vec3 rgb = s.rgb + b.rgb * uBloomStrength;
      float bAlpha = clamp(max(b.r, max(b.g, b.b)) * 1.15 * uBloomStrength, 0.0, 0.92);
      float a = clamp(s.a + bAlpha * (1.0 - s.a), 0.0, 1.0);
      gl_FragColor = vec4(rgb, a);
    }
  `;

  function createAlphaBloom(renderer) {
    const quadGeo = new THREE.PlaneGeometry(2, 2);
    const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const makePass = (fs, uniforms) => {
      const mat = new THREE.ShaderMaterial({ vertexShader: FULL_VS, fragmentShader: fs, uniforms, depthTest: false, depthWrite: false, transparent: false });
      const sc = new THREE.Scene();
      sc.add(new THREE.Mesh(quadGeo, mat));
      return { sc, mat };
    };
    const mkRT = (w, h) => new THREE.WebGLRenderTarget(Math.max(2, w), Math.max(2, h), {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
    });
    let rtScene = mkRT(2, 2);
    let rtA = mkRT(2, 2);
    let rtB = mkRT(2, 2);

    const pThresh = makePass(THRESH_FS, { tDiffuse: { value: null }, uThreshold: { value: 0.62 } });
    const pBlur = makePass(BLUR_FS, { tDiffuse: { value: null }, uDir: { value: new THREE.Vector2() } });
    const pComp = makePass(COMP_FS, { tScene: { value: null }, tBloom: { value: null }, uBloomStrength: { value: 0.65 } });

    return {
      enabled: true,
      strength: 0.65,
      threshold: 0.62,
      resize(w, h) {
        const pw = Math.max(2, Math.floor(w)), ph = Math.max(2, Math.floor(h));
        const bw = Math.max(2, Math.floor(pw / 2)), bh = Math.max(2, Math.floor(ph / 2));
        rtScene.setSize(pw, ph);
        rtA.setSize(bw, bh);
        rtB.setSize(bw, bh);
      },
      render(scene, camera) {
        if (!this.enabled || this.strength <= 0.01) {
          renderer.setRenderTarget(null);
          renderer.clear();
          renderer.render(scene, camera);
          return;
        }
        renderer.setRenderTarget(rtScene);
        renderer.setClearColor(0x000000, 0);
        renderer.clear();
        renderer.render(scene, camera);

        pThresh.mat.uniforms.tDiffuse.value = rtScene.texture;
        pThresh.mat.uniforms.uThreshold.value = this.threshold;
        renderer.setRenderTarget(rtA);
        renderer.clear();
        renderer.render(pThresh.sc, orthoCam);

        const dx = 1.4 / Math.max(1, rtA.width);
        const dy = 1.4 / Math.max(1, rtA.height);
        for (let iter = 0; iter < 2; iter++) {
          const mul = iter === 0 ? 1.0 : 2.1;
          pBlur.mat.uniforms.tDiffuse.value = rtA.texture;
          pBlur.mat.uniforms.uDir.value.set(dx * mul, 0);
          renderer.setRenderTarget(rtB);
          renderer.render(pBlur.sc, orthoCam);

          pBlur.mat.uniforms.tDiffuse.value = rtB.texture;
          pBlur.mat.uniforms.uDir.value.set(0, dy * mul);
          renderer.setRenderTarget(rtA);
          renderer.render(pBlur.sc, orthoCam);
        }

        pComp.mat.uniforms.tScene.value = rtScene.texture;
        pComp.mat.uniforms.tBloom.value = rtA.texture;
        pComp.mat.uniforms.uBloomStrength.value = this.strength;
        renderer.setRenderTarget(null);
        renderer.setClearColor(0x000000, 0);
        renderer.clear();
        renderer.render(pComp.sc, orthoCam);
      },
      dispose() {
        rtScene.dispose(); rtA.dispose(); rtB.dispose();
        quadGeo.dispose();
        pThresh.mat.dispose(); pBlur.mat.dispose(); pComp.mat.dispose();
      },
    };
  }

  // ============================================================================
  // Holographic Material Library (Fresnel + Scanline + Clipping-Aware)
  // ============================================================================
  const HOLO_VS = `
    #include <clipping_planes_pars_vertex>
    varying vec3 vNormalW;
    varying vec3 vPosW;
    varying vec3 vViewDir;
    void main() {
      vec4 wp = modelMatrix * vec4(position, 1.0);
      vPosW = wp.xyz;
      vNormalW = normalize(mat3(modelMatrix) * normal);
      vViewDir = normalize(cameraPosition - wp.xyz);
      vec4 mvPosition = viewMatrix * wp;
      gl_Position = projectionMatrix * mvPosition;
      #include <clipping_planes_vertex>
    }
  `;
  const HOLO_FS = `
    precision highp float;
    #include <clipping_planes_pars_fragment>
    varying vec3 vNormalW;
    varying vec3 vPosW;
    varying vec3 vViewDir;
    uniform vec3 uColor;
    uniform float uTime;
    uniform float uOpacity;
    uniform float uFresnel;
    uniform float uScanline;
    void main() {
      #include <clipping_planes_fragment>
      vec3 N = normalize(vNormalW);
      if (!gl_FrontFacing) N = -N;
      vec3 V = normalize(vViewDir);
      float ndv = abs(dot(N, V));
      float fres = pow(max(0.0001, 1.0 - clamp(ndv, 0.0, 1.0)), uFresnel);
      float scan = 0.84 + 0.16 * sin(vPosW.y * 42.0 - uTime * 5.2);
      float pulse = 0.92 + 0.08 * sin(uTime * 2.4 + vPosW.y * 2.0);
      vec3 col = uColor * (0.35 + fres * 1.95) * scan * pulse;
      float alpha = clamp(uOpacity * (0.28 + fres * 1.15), 0.06, 0.96);
      gl_FragColor = vec4(col, alpha);
    }
  `;

  const holoShaderUniforms = [];

  function makeHoloMaterial(color = 0x78ffe2, opts = {}) {
    const u = {
      uColor: { value: new THREE.Color(color) },
      uTime: { value: 0 },
      uOpacity: { value: opts.opacity ?? 0.72 },
      uFresnel: { value: opts.fresnel ?? 2.3 },
      uScanline: { value: opts.scanline ?? 1.0 },
    };
    holoShaderUniforms.push(u);
    return new THREE.ShaderMaterial({
      vertexShader: HOLO_VS,
      fragmentShader: HOLO_FS,
      uniforms: u,
      transparent: true,
      depthWrite: opts.depthWrite ?? false,
      side: THREE.DoubleSide,
      clipping: true,
    });
  }

  function makeXrayMaterial(color = 0x60d8ff, opts = {}) {
    return makeHoloMaterial(color, { opacity: opts.opacity ?? 0.42, fresnel: opts.fresnel ?? 3.0, depthWrite: false });
  }

  function makeWireMaterial(color = 0x78ffe2) {
    return new THREE.MeshBasicMaterial({ color, wireframe: true, transparent: true, opacity: 0.72 });
  }

  // ============================================================================
  // Procedural Mechanical Geometry Helpers (Spur Gears, Holographic Grids)
  // ============================================================================
  function createGearGeometry(teeth = 16, radius = 0.7, thickness = 0.16, holeRadius = 0.2) {
    const shape = new THREE.Shape();
    const innerR = radius * 0.84;
    const outerR = radius;
    const step = (Math.PI * 2) / teeth;
    for (let i = 0; i < teeth; i++) {
      const a0 = i * step;
      const a1 = a0 + step * 0.18;
      const a2 = a0 + step * 0.34;
      const a3 = a0 + step * 0.66;
      const a4 = a0 + step * 0.82;
      const pts = [
        [Math.cos(a0) * innerR, Math.sin(a0) * innerR],
        [Math.cos(a1) * innerR, Math.sin(a1) * innerR],
        [Math.cos(a2) * outerR, Math.sin(a2) * outerR],
        [Math.cos(a3) * outerR, Math.sin(a3) * outerR],
        [Math.cos(a4) * innerR, Math.sin(a4) * innerR],
      ];
      pts.forEach(([x, y], k) => (i === 0 && k === 0 ? shape.moveTo(x, y) : shape.lineTo(x, y)));
    }
    shape.closePath();
    if (holeRadius > 0.02 && holeRadius < innerR * 0.85) {
      const hole = new THREE.Path();
      hole.absarc(0, 0, holeRadius, 0, Math.PI * 2, true);
      shape.holes.push(hole);
    }
    const geo = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: true, bevelThickness: thickness * 0.12, bevelSize: radius * 0.025, bevelSegments: 2 });
    geo.translate(0, 0, -thickness / 2);
    geo.computeVertexNormals();
    return geo;
  }

  function makeHoloGrid(size = 8, color = 0x28c4b8, opacity = 0.2) {
    const g = new THREE.Group();
    const rings = [size * 0.25, size * 0.5, size * 0.75, size];
    for (const r of rings) {
      const pts = [];
      for (let i = 0; i <= 72; i++) {
        const a = (i / 72) * Math.PI * 2;
        pts.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r));
      }
      g.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, transparent: true, opacity })));
    }
    const spokes = [];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      spokes.push(new THREE.Vector3(Math.cos(a) * (size * 0.25), 0, Math.sin(a) * (size * 0.25)));
      spokes.push(new THREE.Vector3(Math.cos(a) * size, 0, Math.sin(a) * size));
    }
    g.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(spokes), new THREE.LineBasicMaterial({ color, transparent: true, opacity: opacity * 0.65 })));
    return g;
  }

  // ============================================================================
  // Lightweight Real-Time 3D Physics & Orbital Engine (Holo.physics)
  // ============================================================================
  function createPhysicsWorld(opts = {}) {
    const gravity = new THREE.Vector3(...(opts.gravity ?? [0, -9.81, 0]));
    const drag = opts.drag ?? 0.04;
    const bodies = [];
    const springs = [];
    const attractors = [];
    const floorY = opts.floorY ?? null;
    const restitution = opts.restitution ?? 0.72;
    const tmp = new THREE.Vector3();

    return {
      gravity,
      bodies,
      springs,
      attractors,
      addBody({ mesh = null, pos = [0, 0, 0], vel = [0, 0, 0], mass = 1, radius = 0.25, fixed = false } = {}) {
        const b = {
          mesh,
          pos: new THREE.Vector3(...pos),
          vel: new THREE.Vector3(...vel),
          force: new THREE.Vector3(),
          mass: Math.max(0.001, mass),
          invMass: fixed ? 0 : 1 / Math.max(0.001, mass),
          radius,
          fixed,
        };
        if (mesh) mesh.position.copy(b.pos);
        bodies.push(b);
        return b;
      },
      addSpring(a, b, { restLen = null, k = 18, damping = 1.6 } = {}) {
        const len = restLen ?? a.pos.distanceTo(b.pos);
        const s = { a, b, restLen: len, k, damping };
        springs.push(s);
        return s;
      },
      addAttractor({ pos = [0, 0, 0], strength = 6.0, softening = 0.35 } = {}) {
        const at = { pos: new THREE.Vector3(...pos), strength, softening };
        attractors.push(at);
        return at;
      },
      step(dt) {
        const sub = 3;
        const h = Math.min(dt, 0.033) / sub;
        for (let step = 0; step < sub; step++) {
          for (const b of bodies) {
            if (b.fixed) continue;
            b.force.copy(gravity).multiplyScalar(b.mass);
            for (const at of attractors) {
              tmp.subVectors(at.pos, b.pos);
              const d2 = tmp.lengthSq() + at.softening * at.softening;
              tmp.normalize().multiplyScalar((at.strength * b.mass) / d2);
              b.force.add(tmp);
            }
          }
          for (const s of springs) {
            tmp.subVectors(s.b.pos, s.a.pos);
            const dist = Math.max(1e-4, tmp.length());
            const dir = tmp.divideScalar(dist);
            const relV = dir.dot(s.b.vel) - dir.dot(s.a.vel);
            const mag = (dist - s.restLen) * s.k + relV * s.damping;
            const f = dir.multiplyScalar(mag);
            if (!s.a.fixed) s.a.force.add(f);
            if (!s.b.fixed) s.b.force.sub(f);
          }
          for (const b of bodies) {
            if (b.fixed) continue;
            b.vel.addScaledVector(b.force, b.invMass * h);
            b.vel.multiplyScalar(Math.max(0, 1 - drag * h));
            b.pos.addScaledVector(b.vel, h);
            if (floorY != null && b.pos.y - b.radius < floorY) {
              b.pos.y = floorY + b.radius;
              if (b.vel.y < 0) b.vel.y = -b.vel.y * restitution;
            }
          }
          // Pairwise elastic sphere collisions
          for (let i = 0; i < bodies.length; i++) {
            for (let j = i + 1; j < bodies.length; j++) {
              const a = bodies[i], b = bodies[j];
              if (a.fixed && b.fixed) continue;
              tmp.subVectors(b.pos, a.pos);
              const minD = a.radius + b.radius;
              const d2 = tmp.lengthSq();
              if (d2 >= minD * minD || d2 < 1e-8) continue;
              const d = Math.sqrt(d2);
              const n = tmp.divideScalar(d);
              const pen = minD - d;
              const tot = a.invMass + b.invMass;
              if (!a.fixed) a.pos.addScaledVector(n, -pen * (a.invMass / tot));
              if (!b.fixed) b.pos.addScaledVector(n, pen * (b.invMass / tot));
              const vn = (b.vel.x - a.vel.x) * n.x + (b.vel.y - a.vel.y) * n.y + (b.vel.z - a.vel.z) * n.z;
              if (vn < 0) {
                const jImp = (-(1 + restitution) * vn) / tot;
                if (!a.fixed) a.vel.addScaledVector(n, -jImp * a.invMass);
                if (!b.fixed) b.vel.addScaledVector(n, jImp * b.invMass);
              }
            }
          }
        }
        for (const b of bodies) if (b.mesh) b.mesh.position.copy(b.pos);
      },
    };
  }

  // ============================================================================
  // 2.5D Depth-Parallax Holographic Media Renderer (Images + Video -> 3D Relief)
  // ============================================================================
  const MEDIA_VS = `
    uniform sampler2D uMap;
    uniform sampler2D uDepthMap;
    uniform float uHasDepth;
    uniform float uDepthScale;
    uniform float uTime;
    varying vec2 vUv;
    varying float vDepth;
    varying vec3 vNormalW;
    varying vec3 vViewDir;

    float sampleDepth(vec2 uv) {
      if (uHasDepth > 0.5) return texture2D(uDepthMap, uv).r;
      vec4 c = texture2D(uMap, uv);
      // Estimate foreground relief: combine luminance, color saturation & smooth center focus
      float lum = dot(c.rgb, vec3(0.299, 0.587, 0.114));
      float mx = max(c.r, max(c.g, c.b));
      float mn = min(c.r, min(c.g, c.b));
      float sat = mx > 0.01 ? (mx - mn) / mx : 0.0;
      float radial = 1.0 - smoothstep(0.22, 0.72, length(uv - 0.5));
      return clamp(lum * 0.52 + sat * 0.30 + radial * 0.28, 0.0, 1.0) * c.a;
    }

    void main() {
      vUv = uv;
      float d = sampleDepth(uv);
      vDepth = d;

      // Finite-difference surface normal from depth relief for genuine 3D specular & Fresnel rim!
      float e = 0.008;
      float dx = (sampleDepth(uv + vec2(e, 0.0)) - sampleDepth(uv - vec2(e, 0.0))) * uDepthScale;
      float dy = (sampleDepth(uv + vec2(0.0, e)) - sampleDepth(uv - vec2(0.0, e))) * uDepthScale;
      vec3 localN = normalize(vec3(-dx * 3.5, -dy * 3.5, 1.0));

      vec3 displaced = position + vec3(0.0, 0.0, (d - 0.35) * uDepthScale);
      vec4 wp = modelMatrix * vec4(displaced, 1.0);
      vNormalW = normalize(mat3(modelMatrix) * localN);
      vViewDir = normalize(cameraPosition - wp.xyz);
      gl_Position = projectionMatrix * viewMatrix * wp;
    }
  `;

  const MEDIA_FS = `
    precision highp float;
    uniform sampler2D uMap;
    uniform float uTime;
    uniform float uHoloMix;
    uniform float uKeyBg;
    uniform vec3 uKeyColor;
    uniform float uKeyTol;
    varying vec2 vUv;
    varying float vDepth;
    varying vec3 vNormalW;
    varying vec3 vViewDir;

    void main() {
      vec4 tex = texture2D(uMap, vUv);
      float a = tex.a;

      // Optional smart background cutout (melts flat dark/uniform studio backdrops transparently into desktop)
      if (uKeyBg > 0.5) {
        float dist = length(tex.rgb - uKeyColor);
        float lum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
        float keyMask = smoothstep(uKeyTol * 0.6, uKeyTol * 1.35, dist);
        // Also softly feather very dark corners when dark backdrop detected
        float darkBg = step(length(uKeyColor), 0.18);
        keyMask = mix(keyMask, smoothstep(0.04, 0.16, lum), darkBg * 0.5);
        a *= keyMask;
      }

      // Soft feathered edge vignette so floating holograms never show harsh rectangle borders
      vec2 edge = abs(vUv - 0.5) * 2.0;
      float frame = 1.0 - smoothstep(0.90, 1.0, max(edge.x, edge.y));
      a *= frame;
      if (a < 0.02) discard;

      vec3 N = normalize(vNormalW);
      vec3 V = normalize(vViewDir);
      float fres = pow(max(0.0001, 1.0 - clamp(abs(dot(N, V)), 0.0, 1.0)), 2.2);
      float scan = 0.92 + 0.08 * sin(vUv.y * 220.0 - uTime * 6.0);

      vec3 holoCyan = vec3(0.47, 1.0, 0.89);
      vec3 rim = holoCyan * fres * (0.45 + uHoloMix * 0.9);
      float lum = dot(tex.rgb, vec3(0.299, 0.587, 0.114));
      vec3 holoCol = mix(vec3(0.06, 0.42, 0.48), holoCyan * 1.25, lum);

      vec3 col = mix(tex.rgb, holoCol, uHoloMix * 0.72) * mix(1.0, scan, 0.3 + uHoloMix * 0.7) + rim;
      // Subtle top-down holographic sweep highlight
      float sw = fract(vUv.y - uTime * 0.22) - 0.5;
      float sweep = exp(-(sw * sw) * 80.0) * 0.14;
      col += holoCyan * sweep * (0.35 + uHoloMix * 0.8);

      gl_FragColor = vec4(col, clamp(a * (0.94 - uHoloMix * 0.12 + fres * 0.2), 0.0, 1.0));
    }
  `;

  function buildMediaScene(H, opts = {}) {
    const group = new THREE.Group();
    H.root.add(group);

    // Floating holographic projection pedestal + rising energy particles
    const pedestal = H.makeHoloGrid(2.6, 0x78ffe2, 0.26);
    pedestal.position.y = -2.05;
    group.add(pedestal);

    const auraCount = 120;
    const auraPos = new Float32Array(auraCount * 3);
    const auraSeed = [];
    for (let i = 0; i < auraCount; i++) {
      const a = Math.random() * Math.PI * 2, r = 0.6 + Math.random() * 1.9, y = -2.0 + Math.random() * 4.0;
      auraSeed.push({ a, r, y, sp: 0.25 + Math.random() * 0.45 });
      auraPos[i * 3] = Math.cos(a) * r; auraPos[i * 3 + 1] = y; auraPos[i * 3 + 2] = Math.sin(a) * r;
    }
    const auraGeo = new THREE.BufferGeometry();
    auraGeo.setAttribute('position', new THREE.BufferAttribute(auraPos, 3));
    const auraPts = new THREE.Points(auraGeo, new THREE.PointsMaterial({
      color: 0x78ffe2, size: 0.045, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    group.add(auraPts);

    const uniforms = {
      uMap: { value: null },
      uDepthMap: { value: null },
      uHasDepth: { value: 0 },
      uDepthScale: { value: opts.depth ?? 0.62 },
      uTime: { value: 0 },
      uHoloMix: { value: opts.style === 'hologram' ? 0.55 : opts.style === 'xray' ? 0.88 : 0.16 },
      uKeyBg: { value: opts.keyBg !== false ? 1 : 0 },
      uKeyColor: { value: new THREE.Color(0, 0, 0) },
      uKeyTol: { value: opts.keyTolerance ?? 0.16 },
    };

    const mat = new THREE.ShaderMaterial({
      vertexShader: MEDIA_VS,
      fragmentShader: MEDIA_FS,
      uniforms,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: true,
    });

    let mesh = null;
    let videoEl = null;
    let ownedBlobUrl = null;

    if (opts.buffer instanceof ArrayBuffer) {
      const mime = opts.mime || 'image/png';
      ownedBlobUrl = URL.createObjectURL(new Blob([opts.buffer], { type: mime }));
      if (mime.startsWith('video/')) opts = { ...opts, videoSrc: ownedBlobUrl };
      else opts = { ...opts, src: ownedBlobUrl };
    }

    function mountTexture(tex, aspect) {
      const h = 3.55;
      const w = Math.max(1.8, Math.min(5.8, h * aspect));
      if (mesh) { group.remove(mesh); mesh.geometry.dispose(); }
      const geo = new THREE.PlaneGeometry(w, h, 144, 144);
      mesh = new THREE.Mesh(geo, mat);
      mesh.position.y = 0.05;
      group.add(mesh);
      uniforms.uMap.value = tex;
    }

    function detectCornerKey(img) {
      try {
        const cv = document.createElement('canvas');
        cv.width = 16; cv.height = 16;
        const c = cv.getContext('2d');
        c.drawImage(img, 0, 0, 16, 16);
        const d = c.getImageData(0, 0, 16, 16).data;
        const corners = [0, 15, 15 * 16, 15 * 16 + 15];
        let r = 0, g = 0, b = 0, a = 0;
        for (const idx of corners) { r += d[idx * 4]; g += d[idx * 4 + 1]; b += d[idx * 4 + 2]; a += d[idx * 4 + 3]; }
        // If image already has alpha transparency in corners, disable chroma-keying
        if (a / 4 < 220) { uniforms.uKeyBg.value = 0; return; }
        uniforms.uKeyColor.value.setRGB(r / (4 * 255), g / (4 * 255), b / (4 * 255));
      } catch { /* ignore */ }
    }

    if (opts.videoSrc) {
      videoEl = document.createElement('video');
      videoEl.src = opts.videoSrc;
      videoEl.loop = true;
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.addEventListener('loadedmetadata', () => {
        const tex = new THREE.VideoTexture(videoEl);
        tex.colorSpace = THREE.SRGBColorSpace;
        mountTexture(tex, (videoEl.videoWidth || 16) / (videoEl.videoHeight || 9));
        videoEl.play().catch(() => {});
      });
    } else if (opts.src) {
      const img = new Image();
      img.onload = () => {
        detectCornerKey(img);
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.needsUpdate = true;
        mountTexture(tex, (img.naturalWidth || 1) / (img.naturalHeight || 1));
        H.emit('media_loaded', { width: img.naturalWidth, height: img.naturalHeight });
      };
      img.onerror = () => H.emit('error', { message: 'Could not decode media texture in HoloStage.' });
      img.src = opts.src;
    }

    if (opts.depthSrc) {
      const dImg = new Image();
      dImg.onload = () => {
        const dTex = new THREE.Texture(dImg);
        dTex.needsUpdate = true;
        uniforms.uDepthMap.value = dTex;
        uniforms.uHasDepth.value = 1;
      };
      dImg.src = opts.depthSrc;
    }

    H.setCamera([0, 0.25, 5.2], [0, 0, 0], { autoRotate: false, minDistance: 2.2, maxDistance: 12 });
    H.addParam('depth', { label: '3D Depth Relief', min: 0, max: 1.6, step: 0.05, value: uniforms.uDepthScale.value, onChange: (v) => { uniforms.uDepthScale.value = v; } });
    H.addParam('holoMix', { label: 'Hologram Tint', min: 0, max: 1.0, step: 0.05, value: uniforms.uHoloMix.value, onChange: (v) => { uniforms.uHoloMix.value = v; } });
    H.addParam('keyBg', { label: 'Cutout Backdrop', type: 'bool', value: uniforms.uKeyBg.value > 0.5, onChange: (v) => { uniforms.uKeyBg.value = v ? 1 : 0; } });

    H.onStyle((st) => {
      uniforms.uHoloMix.value = st === 'hologram' ? 0.62 : st === 'xray' ? 0.92 : st === 'pbr' || st === 'cinematic' ? 0.12 : 0.45;
      mat.wireframe = st === 'wireframe';
    });

    H.onUpdate((dt, t) => {
      uniforms.uTime.value = t;
      if (mesh) {
        // Gentle floating holographic levitation + subtle 3D breathing sway
        mesh.position.y = 0.05 + Math.sin(t * 1.4) * 0.08;
        mesh.rotation.y = Math.sin(t * 0.55) * 0.14;
      }
      pedestal.rotation.y = t * 0.18;
      const arr = auraGeo.attributes.position.array;
      for (let i = 0; i < auraCount; i++) {
        const s = auraSeed[i];
        s.y += dt * s.sp;
        if (s.y > 2.2) s.y = -2.0;
        s.a += dt * 0.25;
        arr[i * 3] = Math.cos(s.a) * s.r;
        arr[i * 3 + 1] = s.y;
        arr[i * 3 + 2] = Math.sin(s.a) * s.r;
      }
      auraGeo.attributes.position.needsUpdate = true;
    });

    H.onDispose(() => {
      if (videoEl) { videoEl.pause(); videoEl.src = ''; }
      if (ownedBlobUrl) { URL.revokeObjectURL(ownedBlobUrl); ownedBlobUrl = null; }
    });
  }

  // ============================================================================
  // True 3D Mesh / .GLB Loader (Zero Network inside Sandbox — parses ArrayBuffer)
  // ============================================================================
  function buildGlbScene(H, opts = {}) {
    const holder = new THREE.Group();
    H.root.add(holder);

    const grid = H.makeHoloGrid(3.4, 0x78ffe2, 0.22);
    grid.position.y = -1.75;
    H.root.add(grid);

    let mixer = null;
    const loader = new GLTFLoader();
    const buf = opts.buffer;
    if (!(buf instanceof ArrayBuffer)) {
      H.emit('error', { message: 'No binary .glb buffer provided to HoloStage.' });
      return;
    }

    loader.parse(buf, '', (gltf) => {
      const model = gltf.scene || gltf.scenes?.[0];
      if (!model) { H.emit('error', { message: 'GLB contained no scene.' }); return; }

      // Normalize bounding box to ~3.2 units centered at origin
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxDim = Math.max(0.001, size.x, size.y, size.z);
      const scale = 3.2 / maxDim;
      model.scale.setScalar(scale);
      model.position.sub(center.multiplyScalar(scale));

      holder.add(model);

      // Collect part names for exploded view + voice manipulation
      const parts = [];
      model.traverse((o) => {
        if (o.isMesh && o.name) parts.push(o.name);
      });
      H.registerExplodable(model);
      H.applyCurrentStyle(model);

      if (gltf.animations?.length) {
        mixer = new THREE.AnimationMixer(model);
        const action = mixer.clipAction(gltf.animations[0]);
        action.play();
      }
      H.setCamera([0, 0.8, 5.2], [0, 0, 0], { autoRotate: true, autoRotateSpeed: 0.65 });
      H.emit('glb_loaded', { parts: parts.slice(0, 60), animations: gltf.animations?.map((a) => a.name) ?? [] });
    }, (err) => {
      H.emit('error', { message: `GLB parse failed: ${err?.message ?? err}` });
    });

    H.onUpdate((dt, t) => {
      if (mixer) mixer.update(dt);
      grid.rotation.y = t * 0.15;
    });
  }

  // ============================================================================
  // Structured Hierarchical Mechanical & Anatomical Assembly Builder
  // ============================================================================
  function buildMechanicsScene(H, assembly = {}) {
    const root = new THREE.Group();
    H.root.add(root);

    const grid = H.makeHoloGrid(3.6, 0x28c4b8, 0.18);
    grid.position.y = -2.1;
    H.root.add(grid);

    const anims = [];
    const layers = new Map();

    function makeGeo(p) {
      const s = p.size ?? [0.6, 0.6, 0.6];
      const [sx, sy, sz] = Array.isArray(s) ? s : [s, s, s];
      switch (p.shape) {
        case 'sphere': return new THREE.SphereGeometry(0.5, 28, 20).scale(sx, sy, sz);
        case 'cylinder': return new THREE.CylinderGeometry(p.topRadius ?? 0.5, p.bottomRadius ?? 0.5, 1, 28).scale(sx, sy, sz);
        case 'cone': return new THREE.ConeGeometry(0.5, 1, 28).scale(sx, sy, sz);
        case 'torus': return new THREE.TorusGeometry(0.38, p.tube ?? 0.13, 18, 42).scale(sx, sy, sz);
        case 'capsule': return new THREE.CapsuleGeometry(0.32, 0.5, 12, 24).scale(sx, sy, sz);
        case 'ring': return new THREE.RingGeometry(0.28, 0.5, 42).scale(sx, sy, sz);
        case 'icosahedron': return new THREE.IcosahedronGeometry(0.5, p.detail ?? 1).scale(sx, sy, sz);
        case 'gear': return createGearGeometry(p.teeth ?? 16, sx * 0.5, sy || 0.16, (p.hole ?? 0.25) * sx * 0.5);
        case 'tube': {
          const pts = (p.points ?? [[0, 0, 0], [0, 1, 0]]).map((q) => new THREE.Vector3(...q));
          const curve = new THREE.CatmullRomCurve3(pts);
          return new THREE.TubeGeometry(curve, Math.max(16, pts.length * 10), p.radius ?? 0.08, 14, !!p.closed);
        }
        case 'lathe': {
          const pts = (p.profile ?? [[0.2, -0.5], [0.5, 0], [0.3, 0.5]]).map(([r, y]) => new THREE.Vector2(r, y));
          return new THREE.LatheGeometry(pts, 36);
        }
        case 'box':
        default: return new THREE.BoxGeometry(sx, sy, sz);
      }
    }

    function buildNode(p, parent) {
      const node = new THREE.Group();
      node.name = p.name || p.label || p.shape || 'part';
      const at = p.at ?? [0, 0, 0];
      node.position.set(at[0], at[1], at[2]);
      const rot = (p.rot ?? [0, 0, 0]).map((d) => (d * Math.PI) / 180);
      node.rotation.set(rot[0], rot[1], rot[2]);

      if (p.shape && p.shape !== 'group') {
        const col = TONE_HEX[p.tone] ?? (typeof p.color === 'string' ? new THREE.Color(p.color).getHex() : 0x78ffe2);
        let mat;
        if (p.glass || p.holo) {
          mat = makeHoloMaterial(col, { opacity: p.opacity ?? 0.32, fresnel: 2.4 });
        } else {
          mat = new THREE.MeshStandardMaterial({
            color: col,
            emissive: col,
            emissiveIntensity: p.emissive ?? 0.24,
            metalness: p.metalness ?? 0.55,
            roughness: p.roughness ?? 0.28,
            transparent: (p.opacity ?? 1) < 0.99,
            opacity: p.opacity ?? 1,
            side: THREE.DoubleSide,
          });
        }
        const mesh = new THREE.Mesh(makeGeo(p), mat);
        mesh.name = node.name;
        node.add(mesh);
      }

      if (p.layer) {
        const key = String(p.layer);
        if (!layers.has(key)) layers.set(key, []);
        layers.get(key).push(node);
      }

      if (p.label) {
        H.addLabel(p.label, new THREE.Vector3(), { tone: p.tone || 'accent', trackObject: node });
      }

      if (p.motion) {
        anims.push({
          node,
          basePos: node.position.clone(),
          baseRot: node.rotation.clone(),
          baseScale: node.scale.clone(),
          motion: p.motion,
        });
      }

      parent.add(node);
      for (const child of p.children ?? []) buildNode(child, node);
    }

    for (const part of assembly.parts ?? []) buildNode(part, root);

    // Optional animated fluid/energy particle flows along 3D curves
    for (const fl of assembly.flows ?? []) {
      const pts = (fl.points ?? []).map((q) => new THREE.Vector3(...q));
      if (pts.length >= 2) {
        const curve = new THREE.CatmullRomCurve3(pts, !!fl.closed);
        H.addFlow(curve, { count: fl.count ?? 70, color: TONE_HEX[fl.tone] ?? 0x78ffe2, size: fl.size ?? 0.065, speed: fl.speed ?? 0.45 });
      }
    }

    // Auto-normalize assembly scale to fit nicely in viewport
    const box = new THREE.Box3().setFromObject(root);
    if (!box.isEmpty()) {
      const sz = box.getSize(new THREE.Vector3());
      const c = box.getCenter(new THREE.Vector3());
      const maxD = Math.max(0.1, sz.x, sz.y, sz.z);
      const sc = 3.2 / maxD;
      root.scale.setScalar(sc);
      root.position.sub(c.multiplyScalar(sc));
    }

    // Expose layer toggles as live parameters (e.g. skin / casing / muscle / core)
    for (const [layerName, nodes] of layers) {
      H.addParam(`layer_${layerName}`, {
        label: `Layer: ${layerName}`,
        type: 'bool',
        value: true,
        onChange: (on) => nodes.forEach((n) => { n.visible = !!on; }),
      });
    }

    H.registerExplodable(root);
    H.setCamera([1.8, 1.5, 5.2], [0, 0, 0], { autoRotate: true, autoRotateSpeed: 0.55 });

    H.onUpdate((dt, t) => {
      grid.rotation.y = t * 0.14;
      for (const a of anims) {
        const m = a.motion;
        const secs = Math.max(0.25, Math.min(60, Number(m.secs) || 4));
        const ph = (t / secs) * Math.PI * 2 + (Number(m.phase) || 0);
        const ax = m.axis || 'y';
        if (m.do === 'spin') {
          a.node.rotation[ax] = a.baseRot[ax] + ph * (m.dir ?? 1);
        } else if (m.do === 'oscillate') {
          const amp = ((Number(m.deg) || 35) * Math.PI) / 180;
          a.node.rotation[ax] = a.baseRot[ax] + Math.sin(ph) * amp;
        } else if (m.do === 'slide' || m.do === 'piston') {
          const to = m.to ?? [a.basePos.x, a.basePos.y + 0.5, a.basePos.z];
          const k = (1 - Math.cos(ph)) * 0.5;
          a.node.position.set(
            a.basePos.x + (to[0] - a.basePos.x) * k,
            a.basePos.y + (to[1] - a.basePos.y) * k,
            a.basePos.z + (to[2] - a.basePos.z) * k,
          );
        } else if (m.do === 'orbit') {
          const c = m.around ?? [0, 0, 0];
          const rel = new THREE.Vector3(a.basePos.x - c[0], a.basePos.y - c[1], a.basePos.z - c[2]);
          const axisV = ax === 'x' ? new THREE.Vector3(1, 0, 0) : ax === 'z' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
          rel.applyAxisAngle(axisV, ph);
          a.node.position.set(c[0] + rel.x, c[1] + rel.y, c[2] + rel.z);
        } else if (m.do === 'pulse') {
          const k = 1 + (Number(m.amp) || 0.14) * Math.sin(ph);
          a.node.scale.copy(a.baseScale).multiplyScalar(k);
        }
      }
    });
  }

  // ============================================================================
  // Main HoloStage Engine Runtime
  // ============================================================================
  const canvas = document.getElementById('gl');
  const labelLayer = document.getElementById('labels');
  const statusEl = document.getElementById('status');

  const renderer = new THREE.WebGLRenderer({
    canvas,
    alpha: true,
    antialias: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.localClippingEnabled = true;

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

  const camera = new THREE.PerspectiveCamera(42, 1, 0.05, 250);
  camera.position.set(0, 1.5, 6);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.065;
  controls.rotateSpeed = 0.78;
  controls.zoomSpeed = 0.92;
  controls.panSpeed = 0.75;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 0.5;

  // Cinematic 3-point + holographic cyan rim lighting
  const amb = new THREE.HemisphereLight(0xc2fff5, 0x0b1f26, 0.9);
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.set(5, 8, 6);
  const rim = new THREE.DirectionalLight(0x78ffe2, 1.4);
  rim.position.set(-6, 3, -5);
  const fill = new THREE.PointLight(0xffb478, 0.9, 24);
  fill.position.set(4, -3, -4);
  scene.add(amb, key, rim, fill);

  const bloom = createAlphaBloom(renderer);

  // Cross-section clipping plane + luminous glowing holographic slice ring
  const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 99);
  const sliceRing = new THREE.Mesh(
    new THREE.RingGeometry(0.01, 2.4, 64),
    new THREE.MeshBasicMaterial({ color: 0x78ffe2, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending })
  );
  const sliceBorder = new THREE.LineLoop(
    new THREE.BufferGeometry().setFromPoints(Array.from({ length: 65 }, (_, i) => {
      const a = (i / 64) * Math.PI * 2; return new THREE.Vector3(Math.cos(a) * 2.4, Math.sin(a) * 2.4, 0);
    })),
    new THREE.LineBasicMaterial({ color: 0x78ffe2, transparent: true, opacity: 0.75 })
  );
  sliceRing.add(sliceBorder);
  sliceRing.visible = false;
  scene.add(sliceRing);

  // Mutable per-scene session state
  let active = null;
  let paused = false;
  let simTime = 0;
  let currentStyle = 'cinematic';
  let explodeAmount = 0;
  let sliceState = { axis: 'y', level: 1.0, active: false };
  let parallax = { tx: 0, ty: 0, x: 0, y: 0, enabled: true };
  let flyAnim = null;
  const origMaterials = new WeakMap();
  const raycaster = new THREE.Raycaster();
  const ndcPtr = new THREE.Vector2();

  const post = (type, payload = {}) => {
    try { window.parent.postMessage({ holo: true, type, ...payload }, '*'); } catch { /* sandbox */ }
  };

  function resize() {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    bloom.resize(w * dpr, h * dpr);
    if (active) { active.width = w; active.height = h; active.dpr = dpr; }
  }
  window.addEventListener('resize', resize);

  // Pointer raycast click detection (distinguishes clicks from orbit drags)
  let ptrDown = null;
  canvas.addEventListener('pointerdown', (e) => { ptrDown = { x: e.clientX, y: e.clientY, t: performance.now() }; });
  canvas.addEventListener('pointerup', (e) => {
    if (!ptrDown || !active) return;
    const dist = Math.hypot(e.clientX - ptrDown.x, e.clientY - ptrDown.y);
    const quick = performance.now() - ptrDown.t < 350;
    ptrDown = null;
    if (dist > 6 || !quick) return;
    const r = canvas.getBoundingClientRect();
    ndcPtr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndcPtr, camera);
    const hits = raycaster.intersectObjects(active.root.children, true);
    if (hits.length) {
      const m = hits[0].object;
      for (const fn of active.clickHandlers) { try { fn(m, hits[0]); } catch (err) { reportError(err); } }
      if (m.name) post('part_click', { name: m.name, point: [hits[0].point.x, hits[0].point.y, hits[0].point.z] });
    }
  });
  canvas.addEventListener('dblclick', () => {
    if (active?.defaultCam) flyTo(active.defaultCam.target, active.defaultCam.pos, 0.65);
  });

  function reportError(err) {
    const message = err?.stack ? String(err.stack).slice(0, 600) : String(err?.message ?? err);
    if (statusEl) { statusEl.textContent = `Render error: ${err?.message ?? err}`; statusEl.style.display = 'block'; }
    post('error', { message });
  }

  function applyStyleToTree(root, style) {
    root.traverse((obj) => {
      if (!obj.isMesh || obj.userData?.keepMaterial || obj.material?.isShaderMaterial && !origMaterials.has(obj)) return;
      if (!origMaterials.has(obj)) origMaterials.set(obj, obj.material);
      const orig = origMaterials.get(obj);
      const baseColor = orig?.color ? orig.color.getHex() : 0x78ffe2;
      if (style === 'pbr' || style === 'cinematic') {
        obj.material = orig;
      } else if (style === 'hologram') {
        obj.material = makeHoloMaterial(baseColor === 0xffffff ? 0x78ffe2 : baseColor, { opacity: 0.72, fresnel: 2.3 });
      } else if (style === 'xray') {
        obj.material = makeXrayMaterial(0x60dcff, { opacity: 0.36, fresnel: 3.1 });
      } else if (style === 'wireframe') {
        obj.material = makeWireMaterial(0x78ffe2);
      }
      updateMeshClipping(obj);
    });
  }

  function updateMeshClipping(obj) {
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (!m) continue;
      m.clippingPlanes = sliceState.active ? [clipPlane] : [];
      m.needsUpdate = true;
    }
  }

  function setSlice(axis = 'y', level = 1.0) {
    const activeSlice = level < 0.985;
    sliceState = { axis: ['x', 'y', 'z'].includes(axis) ? axis : 'y', level: Math.max(-1, Math.min(1, Number(level))), active: activeSlice };
    const coord = sliceState.level * 2.35;
    if (sliceState.axis === 'x') {
      clipPlane.set(new THREE.Vector3(-1, 0, 0), coord);
      sliceRing.rotation.set(0, Math.PI / 2, 0);
      sliceRing.position.set(coord, 0, 0);
    } else if (sliceState.axis === 'z') {
      clipPlane.set(new THREE.Vector3(0, 0, -1), coord);
      sliceRing.rotation.set(0, 0, 0);
      sliceRing.position.set(0, 0, coord);
    } else {
      clipPlane.set(new THREE.Vector3(0, -1, 0), coord);
      sliceRing.rotation.set(Math.PI / 2, 0, 0);
      sliceRing.position.set(0, coord, 0);
    }
    sliceRing.visible = activeSlice;
    if (active) active.root.traverse((o) => { if (o.isMesh) updateMeshClipping(o); });
  }

  function setExplode(amount) {
    explodeAmount = Math.max(0, Math.min(1, Number(amount) || 0));
    if (!active) return;
    active.explodeAmount = explodeAmount;
    for (const entry of active.explodables) {
      entry.obj.position.copy(entry.origin).addScaledVector(entry.dir, explodeAmount * entry.dist);
    }
    if (active.explodeLines) {
      active.explodeLines.visible = explodeAmount > 0.02;
      const arr = active.explodeLines.geometry.attributes.position.array;
      active.explodables.forEach((e, i) => {
        const p0 = e.worldOrigin;
        const p1 = e.obj.getWorldPosition(new THREE.Vector3());
        arr[i * 6] = p0.x; arr[i * 6 + 1] = p0.y; arr[i * 6 + 2] = p0.z;
        arr[i * 6 + 3] = p1.x; arr[i * 6 + 4] = p1.y; arr[i * 6 + 5] = p1.z;
      });
      active.explodeLines.geometry.attributes.position.needsUpdate = true;
    }
  }

  function flyTo(target, pos, duration = 0.7) {
    const tEnd = target instanceof THREE.Vector3 ? target.clone() : new THREE.Vector3(...target);
    const pEnd = pos instanceof THREE.Vector3 ? pos.clone() : new THREE.Vector3(...pos);
    flyAnim = {
      t0: performance.now() / 1000,
      dur: Math.max(0.1, duration),
      p0: camera.position.clone(),
      p1: pEnd,
      c0: controls.target.clone(),
      c1: tEnd,
    };
  }

  function disposeActive() {
    if (!active) return;
    for (const fn of active.disposeHandlers) { try { fn(); } catch { /* ignore */ } }
    scene.remove(active.root);
    active.root.traverse((o) => {
      o.geometry?.dispose?.();
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach((m) => m?.dispose?.());
    });
    holoShaderUniforms.length = 0;
    labelLayer.innerHTML = '';
    sliceRing.visible = false;
    sliceState.active = false;
    explodeAmount = 0;
    flyAnim = null;
    if (statusEl) statusEl.style.display = 'none';
    active = null;
  }

  function createSession() {
    disposeActive();
    const root = new THREE.Group();
    scene.add(root);

    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    const labels = [];
    const params = new Map();
    const flows = [];
    const explodables = [];
    const updateHandlers = [];
    const styleHandlers = [];
    const actionHandlers = [];
    const clickHandlers = [];
    const disposeHandlers = [];

    const H = {
      THREE,
      scene,
      camera,
      controls,
      renderer,
      root,
      bloom,
      width: w,
      height: h,
      dpr,
      explodeAmount: 0,
      defaultCam: null,
      materials: {
        holo: makeHoloMaterial,
        xray: makeXrayMaterial,
        wire: makeWireMaterial,
      },
      geometries: {
        gear: createGearGeometry,
      },
      physics: {
        createWorld: createPhysicsWorld,
      },
      makeHoloGrid,
      setCamera(pos, target = [0, 0, 0], opts = {}) {
        camera.position.set(pos[0], pos[1], pos[2]);
        controls.target.set(target[0], target[1], target[2]);
        controls.autoRotate = opts.autoRotate ?? true;
        controls.autoRotateSpeed = opts.autoRotateSpeed ?? 0.55;
        controls.minDistance = opts.minDistance ?? 1.2;
        controls.maxDistance = opts.maxDistance ?? 40;
        controls.update();
        H.defaultCam = { pos: new THREE.Vector3(...pos), target: new THREE.Vector3(...target) };
      },
      flyTo,
      addLabel(text, pos = [0, 0, 0], opts = {}) {
        const el = document.createElement('div');
        el.className = 'hlab' + (opts.clickable ? ' click' : '');
        const col = TONE_CSS[opts.tone] ?? TONE_CSS.accent;
        el.style.setProperty('--c', col);
        const dot = document.createElement('span');
        dot.className = 'hdot';
        const txt = document.createElement('span');
        txt.className = 'htxt';
        txt.textContent = String(text);
        el.append(dot, txt);
        if (opts.sub) {
          const sub = document.createElement('span');
          sub.className = 'hsub';
          sub.textContent = String(opts.sub);
          el.append(sub);
        }
        if (opts.onClick) el.addEventListener('click', (e) => { e.stopPropagation(); opts.onClick(); });
        labelLayer.appendChild(el);
        const worldPos = pos instanceof THREE.Vector3 ? pos.clone() : new THREE.Vector3(...pos);
        const entry = {
          text: String(text),
          el,
          worldPos,
          trackObject: opts.trackObject ?? null,
          offset: opts.offset ?? [0, 0],
        };
        labels.push(entry);
        return entry;
      },
      addParam(name, spec) {
        params.set(name, { name, ...spec });
      },
      addFlow(curve, opts = {}) {
        const count = Math.max(8, Math.min(400, opts.count ?? 80));
        const pos = new Float32Array(count * 3);
        const us = Array.from({ length: count }, (_, i) => i / count);
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        const mat = new THREE.PointsMaterial({
          color: opts.color ?? 0x78ffe2,
          size: opts.size ?? 0.07,
          transparent: true,
          opacity: opts.opacity ?? 0.9,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        });
        const points = new THREE.Points(geo, mat);
        root.add(points);
        const fl = { curve, count, us, geo, points, speed: opts.speed ?? 0.45 };
        flows.push(fl);
        return fl;
      },
      registerExplodable(targetRoot, opts = {}) {
        targetRoot.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(targetRoot);
        const center = box.getCenter(new THREE.Vector3());
        const axisScale = opts.axisScale ?? [1.35, 1.35, 1.35];
        // Pick direct children (or meshes if flat) so logical sub-assemblies move together
        const candidates = targetRoot.children.length > 1 ? targetRoot.children : [];
        const objs = candidates.length ? candidates : (() => { const m = []; targetRoot.traverse((o) => { if (o.isMesh) m.push(o); }); return m; })();
        for (const obj of objs) {
          const ob = new THREE.Box3().setFromObject(obj);
          if (ob.isEmpty()) continue;
          const oc = ob.getCenter(new THREE.Vector3());
          const dir = oc.clone().sub(center);
          if (dir.lengthSq() < 0.002) dir.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5);
          dir.normalize();
          dir.set(dir.x * axisScale[0], dir.y * axisScale[1], dir.z * axisScale[2]);
          const worldOrigin = obj.getWorldPosition(new THREE.Vector3());
          explodables.push({ obj, origin: obj.position.clone(), worldOrigin, dir, dist: 1.55 });
        }
        if (explodables.length) {
          const linePos = new Float32Array(explodables.length * 6);
          const lg = new THREE.BufferGeometry();
          lg.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
          const lines = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x78ffe2, transparent: true, opacity: 0.45 }));
          lines.visible = false;
          root.add(lines);
          H.explodeLines = lines;
        }
      },
      applyCurrentStyle: (t) => applyStyleToTree(t || root, currentStyle),
      onUpdate: (fn) => updateHandlers.push(fn),
      onStyle: (fn) => styleHandlers.push(fn),
      onAction: (fn) => actionHandlers.push(fn),
      onClickMesh: (fn) => clickHandlers.push(fn),
      onDispose: (fn) => disposeHandlers.push(fn),
      emit: (type, data) => post(type, data),
      // internal lists
      labels, params, flows, explodables, updateHandlers, styleHandlers, actionHandlers, clickHandlers, disposeHandlers,
      explodeLines: null,
    };

    active = H;
    return H;
  }

  function spawnScene(msg) {
    const H = createSession();
    currentStyle = msg.style || 'cinematic';
    bloom.enabled = msg.bloom !== false;
    bloom.strength = typeof msg.bloomStrength === 'number' ? msg.bloomStrength : 0.62;
    simTime = 0;
    paused = false;

    try {
      const preset = msg.preset && window.HOLO_PRESETS?.[msg.preset];
      if (preset) {
        // Gargantua already does internal filmic HDR glow + transparency, so skip double-pass bloom unless desired
        if (msg.preset === 'gargantua') bloom.enabled = false;
        preset(H, { ...(msg.options || {}), ...(msg.graph || {}), title: msg.title, style: currentStyle });
      } else if (msg.mode === 'neuromap') {
        window.HOLO_PRESETS.neuromap(H, { ...(msg.graph || {}), title: msg.title, style: currentStyle });
      } else if (msg.mode === 'media') {
        bloom.strength = 0.42;
        buildMediaScene(H, { ...(msg.media || {}), buffer: msg.buffer, mime: msg.assetMime, style: currentStyle });
      } else if (msg.mode === 'glb') {
        buildGlbScene(H, { buffer: msg.buffer, style: currentStyle });
      } else if (msg.mode === 'mechanics') {
        buildMechanicsScene(H, msg.assembly || {});
      } else if (msg.mode === 'custom' && typeof msg.code === 'string') {
        // Run LLM-authored creative Three.js / GLSL / Physics scene inside opaque-origin sandbox
        const fn = new Function('Holo', 'THREE', `'use strict';\n${msg.code}`);
        fn(H, THREE);
        // Auto-register explodable parts if scene didn't explicitly register them
        if (!H.explodables.length && H.root.children.length > 1) H.registerExplodable(H.root);
      } else {
        throw new Error(`Unknown HoloStage mode/preset: ${msg.preset || msg.mode}`);
      }

      if (currentStyle && currentStyle !== 'cinematic') {
        applyStyleToTree(H.root, currentStyle);
        for (const fn of H.styleHandlers) fn(currentStyle);
      }
      if (typeof msg.explode === 'number' && msg.explode > 0) setExplode(msg.explode);
      if (msg.slice) setSlice(msg.slice.axis, msg.slice.level);

      // Report registered live parameters back to HUD & sidecar
      const paramDefs = [...H.params.values()].map(({ onChange, ...rest }) => rest);
      const partNames = [];
      H.root.traverse((o) => { if (o.isMesh && o.name) partNames.push(o.name); });
      post('ready', {
        id: msg.id,
        params: paramDefs,
        parts: [...new Set(partNames)].slice(0, 60),
        style: currentStyle,
        canExplode: H.explodables.length > 0,
      });
    } catch (err) {
      reportError(err);
    }
  }

  function updateScene(msg) {
    if (!active) return;
    try {
      if (msg.style) {
        currentStyle = msg.style;
        applyStyleToTree(active.root, currentStyle);
        for (const fn of active.styleHandlers) fn(currentStyle);
      }
      if (typeof msg.explode === 'number') setExplode(msg.explode);
      if (msg.slice) setSlice(msg.slice.axis ?? sliceState.axis, msg.slice.level ?? 1.0);
      if (typeof msg.paused === 'boolean') paused = msg.paused;
      if (typeof msg.autoRotate === 'boolean') controls.autoRotate = msg.autoRotate;
      if (typeof msg.bloomStrength === 'number') bloom.strength = Math.max(0, Math.min(2, msg.bloomStrength));
      if (msg.params && typeof msg.params === 'object') {
        for (const [k, v] of Object.entries(msg.params)) {
          const p = active.params.get(k);
          if (p) { p.value = v; p.onChange?.(v); }
        }
      }
      if (msg.camera) {
        const c = msg.camera;
        if (typeof c.autoRotate === 'boolean') controls.autoRotate = c.autoRotate;
        if (Array.isArray(c.pos) && c.pos.length === 3) {
          flyTo(Array.isArray(c.target) ? c.target : controls.target, c.pos, c.duration ?? 0.65);
        } else if (c.yaw != null || c.pitch != null || c.distance != null) {
          const off = camera.position.clone().sub(controls.target);
          const sph = new THREE.Spherical().setFromVector3(off);
          if (c.distance != null) sph.radius = Math.max(controls.minDistance, Math.min(controls.maxDistance, Number(c.distance)));
          if (c.yaw != null) sph.theta = (Number(c.yaw) * Math.PI) / 180;
          if (c.pitch != null) sph.phi = Math.max(0.12, Math.min(Math.PI - 0.12, ((90 - Number(c.pitch)) * Math.PI) / 180));
          const target = Array.isArray(c.target) ? new THREE.Vector3(...c.target) : controls.target.clone();
          const newPos = target.clone().add(new THREE.Vector3().setFromSpherical(sph));
          flyTo(target, newPos, c.duration ?? 0.65);
        }
      }
      if (Array.isArray(msg.callouts)) {
        for (const c of msg.callouts) {
          if (c?.text && Array.isArray(c.at) && c.at.length === 3) active.addLabel(c.text, c.at, { tone: c.tone || 'accent' });
        }
      }
      for (const fn of active.actionHandlers) fn(msg);
      post('updated', { id: msg.id });
    } catch (err) {
      reportError(err);
    }
  }

  function updateLabels() {
    if (!active || !active.labels.length) return;
    const w = active.width, h = active.height;
    const v = new THREE.Vector3();
    for (const lab of active.labels) {
      if (lab.trackObject) lab.trackObject.getWorldPosition(v);
      else v.copy(lab.worldPos);
      v.project(camera);
      const visible = v.z > -1 && v.z < 1;
      if (!visible) { lab.el.style.opacity = '0'; continue; }
      const x = (v.x * 0.5 + 0.5) * w + lab.offset[0];
      const y = (-v.y * 0.5 + 0.5) * h + lab.offset[1];
      lab.el.style.opacity = '1';
      lab.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    }
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || !m.holo) return;
    if (m.type === 'spawn') spawnScene(m);
    else if (m.type === 'update') updateScene(m);
    else if (m.type === 'dispose') disposeActive();
    else if (m.type === 'parallax') {
      parallax.tx = Math.max(-1, Math.min(1, Number(m.x) || 0));
      parallax.ty = Math.max(-1, Math.min(1, Number(m.y) || 0));
      if (typeof m.enabled === 'boolean') parallax.enabled = m.enabled;
    } else if (m.type === 'snapshot') {
      try {
        if (active) bloom.render(scene, camera);
        const dataUrl = canvas.toDataURL('image/png');
        post('snapshot', {
          reqId: m.reqId,
          dataUrl,
          style: currentStyle,
          explode: explodeAmount,
          slice: sliceState,
          paused,
          params: active ? Object.fromEntries([...active.params.entries()].map(([k, p]) => [k, p.value])) : {},
        });
      } catch (err) {
        post('snapshot', { reqId: m.reqId, error: String(err?.message ?? err) });
      }
    }
  });

  // Main render loop (60–120fps)
  let lastT = performance.now() / 1000;
  function tick() {
    requestAnimationFrame(tick);
    const now = performance.now() / 1000;
    const dt = Math.min(0.05, Math.max(0.001, now - lastT));
    lastT = now;

    if (!active) return;

    if (!paused) simTime += dt;
    for (const u of holoShaderUniforms) u.uTime.value = simTime;

    if (flyAnim) {
      const k = Math.min(1, (now - flyAnim.t0) / flyAnim.dur);
      const ease = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      camera.position.lerpVectors(flyAnim.p0, flyAnim.p1, ease);
      controls.target.lerpVectors(flyAnim.c0, flyAnim.c1, ease);
      if (k >= 1) flyAnim = null;
    }

    // Subtle off-axis depth parallax (shifts camera view offset smoothly without fighting OrbitControls)
    const pRate = 1 - Math.exp(-8 * dt);
    parallax.x += ((parallax.enabled ? parallax.tx : 0) - parallax.x) * pRate;
    parallax.y += ((parallax.enabled ? parallax.ty : 0) - parallax.y) * pRate;
    if (Math.abs(parallax.x) > 0.002 || Math.abs(parallax.y) > 0.002) {
      const vw = active.width, vh = active.height;
      camera.setViewOffset(vw, vh, -parallax.x * vw * 0.045, parallax.y * vh * 0.045, vw, vh);
    } else if (camera.view?.enabled) {
      camera.clearViewOffset();
    }

    controls.update();

    if (!paused) {
      for (const fl of active.flows) {
        const arr = fl.geo.attributes.position.array;
        for (let i = 0; i < fl.count; i++) {
          fl.us[i] = (fl.us[i] + dt * fl.speed) % 1;
          const pt = fl.curve.getPoint(fl.us[i]);
          arr[i * 3] = pt.x; arr[i * 3 + 1] = pt.y; arr[i * 3 + 2] = pt.z;
        }
        fl.geo.attributes.position.needsUpdate = true;
      }
      for (const fn of active.updateHandlers) {
        try { fn(dt, simTime); } catch (err) { reportError(err); paused = true; break; }
      }
    }

    bloom.render(scene, camera);
    updateLabels();
  }

  resize();
  tick();
  post('booted');
})();
