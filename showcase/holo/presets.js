// Built-in cinema-grade holographic presets for Jarvis HoloStage.
// Runs inside the sandboxed runtime iframe alongside three-kit.js and engine.js.
// Presets: gargantua (relativistic raymarched black hole), neuromap (3D fluid force-directed neural graph),
//          turbofan (articulated jet engine with bypass/core airflow), heart (beating anatomical heart with dual circulation).
(() => {
  const { THREE } = window.THREE_KIT;

  // ============================================================================
  // 1. GARGANTUA — Interstellar Relativistic Raymarched Black Hole (WebGL2 GLSL)
  // ============================================================================
  const GARGANTUA_VS = `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = vec4(position.xy, 0.0, 1.0);
    }
  `;

  const GARGANTUA_FS = `
    precision highp float;
    varying vec2 vUv;

    uniform float uTime;
    uniform vec2 uResolution;
    uniform vec3 uCamPos;
    uniform vec3 uCamTarget;
    uniform float uFov;
    uniform float uSpin;
    uniform float uLensing;
    uniform float uDoppler;
    uniform float uDiskSpeed;
    uniform float uDiskTemp;
    uniform float uExposure;
    uniform float uStarfield;
    uniform float uHoloTint;

    #define PI 3.14159265359

    // Hash + 3D value noise + FBM for volumetric relativistic plasma filaments
    float hash31(vec3 p) {
      p = fract(p * 0.1031);
      p += dot(p, p.yzx + vec3(33.33));
      return fract((p.x + p.y) * p.z);
    }

    float noise3(vec3 p) {
      vec3 i = floor(p);
      vec3 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(mix(hash31(i + vec3(0.0, 0.0, 0.0)), hash31(i + vec3(1.0, 0.0, 0.0)), f.x),
            mix(hash31(i + vec3(0.0, 1.0, 0.0)), hash31(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
        mix(mix(hash31(i + vec3(0.0, 0.0, 1.0)), hash31(i + vec3(1.0, 0.0, 1.0)), f.x),
            mix(hash31(i + vec3(0.0, 1.0, 1.0)), hash31(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
        f.z
      );
    }

    float fbm(vec3 p) {
      float v = 0.0;
      float a = 0.52;
      mat3 rot = mat3(0.80, 0.60, 0.00, -0.60, 0.80, 0.00, 0.00, 0.00, 1.00);
      for (int i = 0; i < 5; i++) {
        v += a * noise3(p);
        p = rot * p * 2.07 + vec3(1.7, 9.2, 4.3);
        a *= 0.49;
      }
      return v;
    }

    // Blackbody-inspired Interstellar palette (cooler amber outer -> blazing white-blue inner / Doppler-boosted)
    vec3 blackbody(float temp) {
      vec3 cool = vec3(0.88, 0.24, 0.04);
      vec3 warm = vec3(1.00, 0.62, 0.22);
      vec3 hot  = vec3(1.00, 0.93, 0.78);
      vec3 blue = vec3(0.76, 0.92, 1.00);
      vec3 c = mix(cool, warm, smoothstep(0.0, 0.42, temp));
      c = mix(c, hot, smoothstep(0.35, 0.78, temp));
      c = mix(c, blue, smoothstep(0.72, 1.15, temp));
      // Optional Stark holographic cyan tint blend
      vec3 holo = mix(vec3(0.06, 0.48, 0.58), vec3(0.58, 1.00, 0.92), clamp(temp, 0.0, 1.0));
      return mix(c, holo, uHoloTint);
    }

    // Gravitationally lensed deep-space starfield
    vec3 sampleStars(vec3 dir) {
      vec3 d = normalize(dir);
      vec3 cell = floor(d * 145.0);
      float h = hash31(cell);
      float star = 0.0;
      if (h > 0.986) {
        vec3 center = (cell + vec3(0.5)) / 145.0;
        float dist = length(d - normalize(center)) * 145.0;
        float b = (1.0 - smoothstep(0.02, 0.36, dist)) * pow(max(0.0001, (h - 0.986) / 0.014), 1.8);
        star = b * 2.2;
      }
      // Subtle galactic dust band
      float bandT = d.y * 2.8 + sin(d.x * 2.1) * 0.25;
      float band = exp(-(bandT * bandT));
      float neb = fbm(d * 4.5 + vec3(0.0, 1.3, 0.0));
      vec3 starCol = mix(vec3(1.0, 0.88, 0.74), vec3(0.68, 0.86, 1.0), hash31(cell + vec3(7.1)));
      return starCol * star + vec3(0.08, 0.14, 0.22) * band * neb * 0.35;
    }

    void main() {
      vec2 ndc = vUv * 2.0 - 1.0;
      float aspect = uResolution.x / max(1.0, uResolution.y);

      vec3 forward = normalize(uCamTarget - uCamPos);
      vec3 worldUp = abs(forward.y) > 0.98 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
      vec3 right = normalize(cross(forward, worldUp));
      vec3 up = cross(right, forward);

      float tanHalf = tan(uFov * 0.5);
      vec3 rd = normalize(forward + right * ndc.x * aspect * tanHalf + up * ndc.y * tanHalf);
      vec3 ro = uCamPos;

      // Schwarzschild / Kerr effective parameters
      float rs = 1.0;                 // Event horizon radius
      float rInner = 1.55;            // ISCO inner edge of luminous accretion disk
      float rOuter = 6.2;             // Outer edge of accretion disk
      float diskThick = 0.22;         // Vertical scale height

      vec3 p = ro;
      vec3 v = rd;
      vec3 accum = vec3(0.0);
      float transmittance = 1.0;
      float hitHorizon = 0.0;
      float photonGlow = 0.0;
      float minR = 999.0;

      // Geodesic ray integration with adaptive step size
      for (int i = 0; i < 140; i++) {
        float r2 = dot(p, p);
        float r = sqrt(r2);
        minR = min(minR, r);

        // Captured by event horizon
        if (r < rs * 1.01) {
          hitHorizon = 1.0;
          break;
        }
        // Escaped to infinity
        if (r > 26.0 && dot(p, v) > 0.0) break;

        // Photon sphere glow accumulation (r ~ 1.5 * rs)
        float psDist = abs(r - 1.52 * rs);
        photonGlow += exp(-psDist * 9.5) * 0.018 * uLensing;

        // Relativistic gravitational acceleration: -1.5 * h^2 * r_hat / r^5 (exact Schwarzschild null geodesic!)
        vec3 L = cross(p, v);
        float h2 = dot(L, L);
        vec3 acc = -1.5 * uLensing * h2 * p / max(0.08, r2 * r2 * r);

        // Frame-dragging swirl term (Kerr spin)
        vec3 spinAxis = vec3(0.0, 1.0, 0.0);
        acc += cross(spinAxis, p) * (0.12 * uSpin / max(0.35, r2 * r));

        // Adaptive step: finer near event horizon & equatorial disk plane
        float planeNear = (1.0 - smoothstep(0.0, 1.2, abs(p.y))) * (1.0 - smoothstep(rInner - 0.3, rOuter + 1.5, r));
        float dt = mix(clamp(r * 0.095, 0.032, 0.55), clamp(r * 0.036, 0.022, 0.14), planeNear);

        // Velocity Verlet / midpoint geodesic step
        vec3 prevP = p;
        v = normalize(v + acc * dt);
        p += v * dt;

        // Sample volumetric accretion disk near equatorial plane y = 0
        float yAbs = abs(p.y);
        float radial = length(p.xz);
        float localH = diskThick * (0.35 + 0.65 * smoothstep(rInner, rOuter, radial));

        // Catch thin plane crossings cleanly even at steeper grazing angles
        bool crossed = (prevP.y * p.y <= 0.0) && (radial > rInner * 0.92 && radial < rOuter);
        if ((yAbs < localH * 2.6 || crossed) && radial > rInner * 0.9 && radial < rOuter) {
          float ySample = crossed ? 0.0 : yAbs;
          float vertProfile = exp(-(ySample * ySample) / max(0.001, localH * localH * 0.42));
          float innerFade = smoothstep(rInner * 0.92, rInner * 1.24, radial);
          float outerFade = 1.0 - smoothstep(rOuter * 0.52, rOuter, radial);
          float ringMask = innerFade * outerFade;

          // Keplerian orbital angular velocity: omega ~ r^(-1.5)
          float angle = atan(p.z, p.x);
          float omega = 1.85 * uDiskSpeed / pow(max(1.0, radial), 1.15);
          float swirl = angle + uTime * omega + 3.4 / pow(max(0.9, radial), 0.75);

          // Multi-layered spiral filament plasma turbulence
          vec3 sampleCoord = vec3(
            cos(swirl) * radial * 0.65,
            p.y * 4.5,
            sin(swirl) * radial * 0.65
          );
          float f1 = fbm(sampleCoord * 1.15 + vec3(uTime * 0.18 * uDiskSpeed, 0.0, -uTime * 0.12 * uDiskSpeed));
          float f2 = fbm(vec3(radial * 2.6 - uTime * 0.4 * uDiskSpeed, swirl * 2.0, p.y * 6.0));
          float streaks = smoothstep(0.22, 0.88, f1 * 0.68 + f2 * 0.46);
          float ringBands = 0.68 + 0.32 * sin(radial * 7.5 - f1 * 4.2 + uTime * 0.7 * uDiskSpeed);

          // Relativistic Doppler beaming: tangential velocity projected onto ray direction
          vec3 tangent = normalize(vec3(-p.z, 0.0, p.x));
          float beta = clamp(0.46 / sqrt(max(0.8, radial * 0.45)), 0.08, 0.56);
          float dopplerCos = dot(tangent, -v);
          float dopplerFactor = pow(clamp(1.0 + beta * dopplerCos * uDoppler, 0.38, 1.95), 2.35);

          // Temperature gradient: hottest at ISCO + Doppler blueshift on approaching limb
          float radialFrac = max(0.0001, 1.0 - clamp((radial - rInner) / (rOuter - rInner), 0.0, 1.0));
          float radialTemp = pow(radialFrac, 1.35);
          float temp = clamp((radialTemp * 0.82 + streaks * 0.25) * uDiskTemp + dopplerCos * 0.22 * uDoppler, 0.02, 1.25);

          // Bright narrow ISCO flare right outside photon sphere
          float iscoT = (radial - rInner * 1.14) * 3.2;
          float iscoFlare = exp(-(iscoT * iscoT)) * 0.65;

          float density = (streaks * ringBands * 1.15 + iscoFlare) * ringMask * vertProfile;
          float stepWeight = crossed ? max(dt, 0.09) : dt;
          vec3 emission = blackbody(temp) * density * dopplerFactor * (2.65 + iscoFlare * 2.2) * stepWeight;

          accum += emission * transmittance;
          transmittance *= exp(-density * 1.35 * stepWeight);
          if (transmittance < 0.015) break;
        }
      }

      // Razor-sharp gravitationally lensed Einstein photon ring halo
      float einT = (minR - 1.48 * rs) * 6.5;
      float einsteinRing = exp(-(einT * einT)) * 0.95;
      vec3 ringCol = blackbody(0.88 * uDiskTemp) * (photonGlow * 0.55 + einsteinRing * (1.0 - hitHorizon * 0.35));
      accum += ringCol * (0.45 + 0.55 * transmittance);

      // Optional deep-space starfield behind the bent rays
      vec3 bg = vec3(0.0);
      if (uStarfield > 0.01 && hitHorizon < 0.5) {
        bg = sampleStars(v) * uStarfield * transmittance;
      }

      vec3 finalCol = (accum + bg) * uExposure;

      // Alpha-preserving mask so Gargantua floats cleanly over transparent desktop!
      // Event horizon shadow is solid dark black (alpha 1), luminous plasma/photon ring smoothly fades to transparent air.
      float glowLuma = max(finalCol.r, max(finalCol.g, finalCol.b));
      float plasmaAlpha = clamp(1.0 - transmittance + smoothstep(0.015, 0.42, glowLuma), 0.0, 1.0);
      float bgAlpha = uStarfield > 0.5 ? 0.96 : uStarfield * 0.65;
      float alpha = max(max(hitHorizon, plasmaAlpha), bgAlpha);

      // Soft radial vignette when floating transparent so there are never hard rectangular box edges
      if (uStarfield < 0.4) {
        float edgeDist = length(ndc);
        float edgeMask = 1.0 - smoothstep(0.78, 1.02, edgeDist);
        alpha *= mix(edgeMask, 1.0, hitHorizon);
        finalCol *= mix(edgeMask, 1.0, hitHorizon);
      }

      // Filmic tone-mapping (strictly non-negative inputs to pow)
      vec3 x = max(vec3(0.0), finalCol);
      vec3 mapped = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
      mapped = clamp(mapped, 0.0, 1.0);
      mapped = step(vec3(0.0001), mapped) * pow(max(mapped, vec3(0.0001)), vec3(1.0 / 2.2));

      gl_FragColor = vec4(mapped, clamp(alpha, 0.0, 1.0));
    }
  `;

  function buildGargantua(H, opts = {}) {
    const uniforms = {
      uTime: { value: 0 },
      uResolution: { value: new THREE.Vector2(H.width * H.dpr, H.height * H.dpr) },
      uCamPos: { value: new THREE.Vector3() },
      uCamTarget: { value: new THREE.Vector3() },
      uFov: { value: (H.camera.fov * Math.PI) / 180 },
      uSpin: { value: opts.spin ?? 0.92 },
      uLensing: { value: opts.lensing ?? 1.0 },
      uDoppler: { value: opts.doppler ?? 1.0 },
      uDiskSpeed: { value: opts.diskSpeed ?? 1.0 },
      uDiskTemp: { value: opts.diskTemp ?? 1.0 },
      uExposure: { value: opts.exposure ?? 1.25 },
      uStarfield: { value: opts.starfield ?? 0.25 },
      uHoloTint: { value: opts.style === 'hologram' ? 0.85 : 0.0 },
    };

    const mat = new THREE.ShaderMaterial({
      vertexShader: GARGANTUA_VS,
      fragmentShader: GARGANTUA_FS,
      uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    quad.frustumCulled = false;
    quad.renderOrder = -10;
    H.root.add(quad);

    // Subtle 3D orbital HUD telemetry rings in real 3D space (adds crisp depth perspective & holographic scale!)
    const hudGroup = new THREE.Group();
    const ringGeo = new THREE.RingGeometry(6.35, 6.41, 128);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x78ffe2,
      transparent: true,
      opacity: 0.22,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const eqRing = new THREE.Mesh(ringGeo, ringMat);
    eqRing.rotation.x = Math.PI / 2;
    hudGroup.add(eqRing);

    // Subtle gravimetric grid ticks around outer ring
    const tickPts = [];
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      const r0 = 6.45, r1 = i % 4 === 0 ? 6.9 : 6.65;
      tickPts.push(new THREE.Vector3(Math.cos(a) * r0, 0, Math.sin(a) * r0));
      tickPts.push(new THREE.Vector3(Math.cos(a) * r1, 0, Math.sin(a) * r1));
    }
    const tickGeo = new THREE.BufferGeometry().setFromPoints(tickPts);
    const ticks = new THREE.LineSegments(tickGeo, new THREE.LineBasicMaterial({ color: 0x78ffe2, transparent: true, opacity: 0.26 }));
    hudGroup.add(ticks);
    hudGroup.visible = opts.hud !== false;
    H.root.add(hudGroup);

    // Subtle orbiting relativistic stardust motes in real 3D space
    const dustCount = 260;
    const dustPos = new Float32Array(dustCount * 3);
    const dustData = [];
    for (let i = 0; i < dustCount; i++) {
      const r = 2.4 + Math.random() * 6.5;
      const a = Math.random() * Math.PI * 2;
      const y = (Math.random() - 0.5) * 1.4;
      dustData.push({ r, a, y, w: (0.7 + Math.random() * 0.5) / Math.pow(r, 1.2) });
      dustPos[i * 3] = Math.cos(a) * r;
      dustPos[i * 3 + 1] = y;
      dustPos[i * 3 + 2] = Math.sin(a) * r;
    }
    const dustGeo = new THREE.BufferGeometry();
    dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
    const dustMat = new THREE.PointsMaterial({
      color: 0xffe4b8,
      size: 0.06,
      transparent: true,
      opacity: 0.55,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const dust = new THREE.Points(dustGeo, dustMat);
    H.root.add(dust);

    // Camera positioned at classic Interstellar low-inclination panoramic angle
    H.setCamera([0.2, 1.35, 11.4], [0, 0, 0], { autoRotate: true, autoRotateSpeed: 0.45, minDistance: 3.6, maxDistance: 22 });
    uniforms.uCamPos.value.copy(H.camera.position);
    uniforms.uCamTarget.value.copy(H.controls.target);
    uniforms.uFov.value = (H.camera.fov * Math.PI) / 180;

    // Tracked 3D scientific callout labels
    if (opts.labels !== false) {
      H.addLabel('Event Horizon (r_s)', [0, 0, 0], { tone: 'white', offset: [0, -10] });
      H.addLabel('Photon Ring (1.5 r_s)', [0, 1.65, 0], { tone: 'amber' });
      H.addLabel('Relativistic Doppler Beaming', [3.6, 0.15, 0.4], { tone: 'sky' });
      H.addLabel('Gravitational Lensing Arch', [0, 2.95, 0], { tone: 'accent' });
      H.addLabel('Accretion Disk Plasma', [-4.3, -0.1, 0.8], { tone: 'coral' });
    }

    // Live voice + HUD parameters
    H.addParam('spin', { label: 'Kerr Spin', min: 0, max: 1.5, step: 0.05, value: uniforms.uSpin.value, onChange: (v) => { uniforms.uSpin.value = v; } });
    H.addParam('lensing', { label: 'Lensing', min: 0.2, max: 2.0, step: 0.05, value: uniforms.uLensing.value, onChange: (v) => { uniforms.uLensing.value = v; } });
    H.addParam('doppler', { label: 'Doppler Shift', min: 0, max: 1.6, step: 0.05, value: uniforms.uDoppler.value, onChange: (v) => { uniforms.uDoppler.value = v; } });
    H.addParam('diskSpeed', { label: 'Orbit Speed', min: 0, max: 3.0, step: 0.05, value: uniforms.uDiskSpeed.value, onChange: (v) => { uniforms.uDiskSpeed.value = v; } });
    H.addParam('starfield', { label: 'Deep Space', min: 0, max: 1.0, step: 0.05, value: uniforms.uStarfield.value, onChange: (v) => { uniforms.uStarfield.value = v; } });
    H.addParam('hud', { label: 'HUD Rings', type: 'bool', value: hudGroup.visible, onChange: (v) => { hudGroup.visible = !!v; } });

    H.onStyle((st) => {
      uniforms.uHoloTint.value = st === 'hologram' || st === 'xray' ? 0.88 : st === 'wireframe' ? 1.0 : 0.0;
      dustMat.color.setHex(st === 'hologram' || st === 'xray' ? 0x78ffe2 : 0xffe4b8);
    });

    H.onUpdate((dt, t) => {
      uniforms.uTime.value = t;
      uniforms.uResolution.value.set(H.width * H.dpr, H.height * H.dpr);
      uniforms.uCamPos.value.copy(H.camera.position);
      uniforms.uCamTarget.value.copy(H.controls.target);
      uniforms.uFov.value = (H.camera.fov * Math.PI) / 180;
      hudGroup.rotation.y = t * 0.08;

      const arr = dustGeo.attributes.position.array;
      const sp = uniforms.uDiskSpeed.value;
      for (let i = 0; i < dustCount; i++) {
        const d = dustData[i];
        d.a += dt * d.w * sp * 1.4;
        arr[i * 3] = Math.cos(d.a) * d.r;
        arr[i * 3 + 1] = d.y + Math.sin(t * 0.9 + i) * 0.06;
        arr[i * 3 + 2] = Math.sin(d.a) * d.r;
      }
      dustGeo.attributes.position.needsUpdate = true;
    });
  }

  // ============================================================================
  // 2. FLUID 3D HOLOGRAPHIC NEUROMAP ENVIRONMENT
  // ============================================================================
  const TONE_HEX = {
    accent: 0x78ffe2, teal: 0x38e8d4, sky: 0x60c8ff, amber: 0xffcf5c,
    coral: 0xff7b6b, lilac: 0xb99cff, lime: 0xaef562, red: 0xff5a6e, white: 0xeafffb,
  };

  function buildNeuromap(H, opts = {}) {
    const rawNodes = Array.isArray(opts.nodes) && opts.nodes.length ? opts.nodes : [
      { id: 'core', label: opts.title || 'Neural Core', group: 0, size: 1.45, tone: 'accent' },
      { id: 'n1', label: 'Perception', group: 1, tone: 'sky' },
      { id: 'n2', label: 'Reasoning', group: 2, tone: 'lilac' },
      { id: 'n3', label: 'Memory', group: 3, tone: 'amber' },
      { id: 'n4', label: 'Spatial 3D', group: 4, tone: 'teal' },
      { id: 'n5', label: 'Physics', group: 4, tone: 'coral' },
      { id: 'n6', label: 'Synthesis', group: 1, tone: 'lime' },
      { id: 'n7', label: 'Kinematics', group: 4, tone: 'amber' },
    ];
    const rawLinks = Array.isArray(opts.links) && opts.links.length ? opts.links : [
      { from: 'core', to: 'n1' }, { from: 'core', to: 'n2' }, { from: 'core', to: 'n3' },
      { from: 'core', to: 'n4' }, { from: 'n4', to: 'n5' }, { from: 'n1', to: 'n6' },
      { from: 'n4', to: 'n7' }, { from: 'n2', to: 'n5' }, { from: 'n3', to: 'n2' },
    ];

    const state = {
      nodes: [],
      byId: new Map(),
      links: [],
      pulses: [],
      selectedId: null,
      repulsion: opts.repulsion ?? 3.4,
      springLen: opts.springLen ?? 2.8,
      flowSpeed: opts.flowSpeed ?? 1.0,
      fluidDrift: opts.fluidDrift ?? 0.55,
    };

    const nodeGroup = new THREE.Group();
    const linkGroup = new THREE.Group();
    const pulseGroup = new THREE.Group();
    H.root.add(linkGroup, pulseGroup, nodeGroup);

    // Ambient holographic spatial containment grid + floating neural dust
    const grid = H.makeHoloGrid(11, 0x28c4b8, 0.14);
    grid.position.y = -3.8;
    H.root.add(grid);

    const sphereGeo = new THREE.IcosahedronGeometry(0.32, 3);
    const haloGeo = new THREE.IcosahedronGeometry(0.46, 2);
    const ringGeo = new THREE.TorusGeometry(0.58, 0.018, 12, 48);
    const pulseGeo = new THREE.SphereGeometry(0.058, 10, 10);

    function addNode(def, idx) {
      const id = String(def.id ?? `n${state.nodes.length}`);
      if (state.byId.has(id)) return state.byId.get(id);
      const colHex = TONE_HEX[def.tone] ?? TONE_HEX.accent;
      const scale = Math.max(0.55, Math.min(2.2, Number(def.size) || (idx === 0 ? 1.35 : 0.92)));
      // Golden spiral initial 3D shell distribution
      const n = Math.max(8, rawNodes.length + state.nodes.length);
      const y = idx === 0 ? 0 : 1 - (2 * (idx + 0.5)) / n;
      const r = idx === 0 ? 0 : Math.sqrt(Math.max(0, 1 - y * y));
      const a = idx * 2.39996;
      const rad = idx === 0 ? 0 : 2.6 + (idx % 3) * 0.7;
      const pos = Array.isArray(def.at) && def.at.length === 3
        ? new THREE.Vector3(def.at[0], def.at[1], def.at[2])
        : new THREE.Vector3(Math.cos(a) * r * rad, y * rad * 0.85, Math.sin(a) * r * rad);

      const g = new THREE.Group();
      g.position.copy(pos);

      const coreMat = new THREE.MeshStandardMaterial({
        color: colHex,
        emissive: colHex,
        emissiveIntensity: 1.45,
        roughness: 0.18,
        metalness: 0.2,
      });
      const core = new THREE.Mesh(sphereGeo, coreMat);
      core.scale.setScalar(scale);
      core.userData = { nodeId: id, label: def.label || id, info: def.info || def.detail || '' };

      const haloMat = H.materials.holo(colHex, { opacity: 0.42, fresnel: 2.2 });
      const halo = new THREE.Mesh(haloGeo, haloMat);
      halo.scale.setScalar(scale);

      g.add(core, halo);

      let orbitRing = null;
      if (idx === 0 || scale > 1.15 || def.hub) {
        orbitRing = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: colHex, transparent: true, opacity: 0.55 }));
        orbitRing.scale.setScalar(scale);
        g.add(orbitRing);
      }

      nodeGroup.add(g);
      const labelHandle = H.addLabel(def.label || id, pos, {
        tone: def.tone || 'accent',
        sub: def.detail || def.sub || '',
        clickable: true,
        id: `node:${id}`,
        onClick: () => focusNode(id),
      });

      const node = {
        id,
        label: def.label || id,
        detail: def.detail || def.info || '',
        tone: def.tone || 'accent',
        color: colHex,
        scale,
        pos,
        vel: new THREE.Vector3(),
        pinned: idx === 0 && opts.pinRoot !== false,
        mesh: g,
        core,
        halo,
        orbitRing,
        labelHandle,
        phase: Math.random() * Math.PI * 2,
      };
      state.nodes.push(node);
      state.byId.set(id, node);
      return node;
    }

    function addLink(def) {
      const a = state.byId.get(String(def.from));
      const b = state.byId.get(String(def.to));
      if (!a || !b || a === b) return null;
      const colHex = TONE_HEX[def.tone] ?? a.color;

      const curve = new THREE.QuadraticBezierCurve3(a.pos.clone(), new THREE.Vector3(), b.pos.clone());
      const pts = curve.getPoints(24);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const mat = new THREE.LineBasicMaterial({
        color: colHex,
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
      });
      const line = new THREE.Line(geo, mat);
      linkGroup.add(line);

      // 2-3 glowing synaptic pulses travelling smoothly along the curved axon
      const pulseCount = def.strength > 1.5 ? 3 : 2;
      const myPulses = [];
      for (let i = 0; i < pulseCount; i++) {
        const pm = new THREE.Mesh(
          pulseGeo,
          new THREE.MeshBasicMaterial({ color: 0xeafffb, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending })
        );
        pulseGroup.add(pm);
        myPulses.push({
          mesh: pm,
          u: i / pulseCount + Math.random() * 0.25,
          speed: (0.28 + Math.random() * 0.24) * (def.bidirectional && i % 2 ? -1 : 1),
        });
      }

      const link = {
        a, b,
        label: def.label || '',
        strength: Number(def.strength) || 1,
        curve,
        geo,
        line,
        mat,
        pulses: myPulses,
        archSign: (state.links.length % 2 ? 1 : -1) * (0.25 + (state.links.length % 4) * 0.08),
      };
      state.links.push(link);
      return link;
    }

    rawNodes.forEach((n, i) => addNode(n, i));
    rawLinks.forEach((l) => addLink(l));

    function focusNode(id) {
      const n = state.byId.get(String(id));
      if (!n) return;
      state.selectedId = n.id;
      const dir = n.pos.lengthSq() > 0.01 ? n.pos.clone().normalize() : new THREE.Vector3(0.4, 0.3, 1).normalize();
      const targetPos = n.pos.clone().addScaledVector(dir, 3.8).add(new THREE.Vector3(0, 0.65, 0));
      H.flyTo(n.pos, targetPos, 0.75);
      // Highlight connected neighbors
      const neighbors = new Set([n.id]);
      for (const l of state.links) {
        if (l.a.id === n.id) neighbors.add(l.b.id);
        if (l.b.id === n.id) neighbors.add(l.a.id);
      }
      for (const node of state.nodes) {
        const hot = neighbors.has(node.id);
        node.core.material.emissiveIntensity = node.id === n.id ? 1.75 : hot ? 1.25 : 0.45;
      }
      for (const l of state.links) {
        const hot = l.a.id === n.id || l.b.id === n.id;
        l.mat.opacity = hot ? 0.92 : 0.16;
      }
      H.emit('node_click', { id: n.id, label: n.label, detail: n.detail });
    }

    H.onClickMesh((mesh) => {
      if (mesh?.userData?.nodeId) focusNode(mesh.userData.nodeId);
    });

    H.setCamera([0, 2.2, 10.5], [0, 0, 0], { autoRotate: true, autoRotateSpeed: 0.4 });

    // Live voice/chat graph mutations (holo_update)
    H.onAction((msg) => {
      if (Array.isArray(msg.add_nodes)) {
        msg.add_nodes.forEach((n) => addNode(n, state.nodes.length));
      }
      if (Array.isArray(msg.add_links)) {
        msg.add_links.forEach((l) => addLink(l));
      }
      if (msg.focus_node) focusNode(msg.focus_node);
    });

    H.addParam('flowSpeed', { label: 'Synapse Flow', min: 0, max: 3, step: 0.1, value: state.flowSpeed, onChange: (v) => { state.flowSpeed = v; } });
    H.addParam('repulsion', { label: 'Spread', min: 0.6, max: 6, step: 0.2, value: state.repulsion, onChange: (v) => { state.repulsion = v; } });
    H.addParam('fluidDrift', { label: 'Fluid Drift', min: 0, max: 1.5, step: 0.05, value: state.fluidDrift, onChange: (v) => { state.fluidDrift = v; } });

    const tmpDelta = new THREE.Vector3();
    const tmpMid = new THREE.Vector3();
    const tmpPerp = new THREE.Vector3();

    H.onUpdate((dt, t) => {
      const nodes = state.nodes;
      const stepDt = Math.min(dt, 0.033);

      // 3D Force-directed physics + organic fluid wave
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        if (a.pinned) continue;
        // Soft pull toward center so graph stays cohesive
        a.vel.addScaledVector(a.pos, -0.35 * stepDt);
        // Gentle fluid sine-field drift
        const fl = state.fluidDrift;
        a.vel.x += Math.sin(t * 0.7 + a.phase + a.pos.y * 0.6) * 0.22 * fl * stepDt;
        a.vel.y += Math.cos(t * 0.6 + a.phase + a.pos.x * 0.5) * 0.22 * fl * stepDt;
        a.vel.z += Math.sin(t * 0.5 + a.phase + a.pos.z * 0.5) * 0.22 * fl * stepDt;

        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          tmpDelta.subVectors(a.pos, b.pos);
          const d2 = Math.max(0.18, tmpDelta.lengthSq());
          const f = (state.repulsion / d2) * stepDt;
          tmpDelta.normalize().multiplyScalar(f);
          a.vel.add(tmpDelta);
          if (!b.pinned) b.vel.sub(tmpDelta);
        }
      }

      // Spring attraction along synaptic links
      for (const l of state.links) {
        tmpDelta.subVectors(l.b.pos, l.a.pos);
        const dist = Math.max(0.05, tmpDelta.length());
        const target = state.springLen / Math.sqrt(l.strength);
        const force = (dist - target) * 1.45 * stepDt;
        tmpDelta.normalize().multiplyScalar(force);
        if (!l.a.pinned) l.a.vel.add(tmpDelta);
        if (!l.b.pinned) l.b.vel.sub(tmpDelta);
      }

      // Integrate + damp + animate nodes
      const exp = H.explodeAmount;
      for (const n of nodes) {
        if (!n.pinned) {
          n.vel.multiplyScalar(Math.exp(-3.6 * stepDt));
          n.pos.addScaledVector(n.vel, stepDt);
        }
        const breath = 1 + 0.06 * Math.sin(t * 2.2 + n.phase);
        const disp = 1 + exp * 0.85;
        n.mesh.position.copy(n.pos).multiplyScalar(disp);
        n.core.scale.setScalar(n.scale * breath);
        n.halo.scale.setScalar(n.scale * (1.04 + 0.05 * Math.cos(t * 1.7 + n.phase)));
        if (n.orbitRing) {
          n.orbitRing.rotation.x = t * 0.7 + n.phase;
          n.orbitRing.rotation.y = t * 0.45;
        }
        n.labelHandle.worldPos.copy(n.mesh.position);
      }

      // Update curved volumetric Bezier axons & travelling synaptic pulses
      for (const l of state.links) {
        const p0 = l.a.mesh.position;
        const p2 = l.b.mesh.position;
        tmpMid.addVectors(p0, p2).multiplyScalar(0.5);
        tmpDelta.subVectors(p2, p0);
        tmpPerp.set(-tmpDelta.z, tmpDelta.x * 0.4 + 0.3, tmpDelta.x).normalize();
        const bend = Math.min(1.6, tmpDelta.length() * 0.22) * l.archSign;
        tmpMid.addScaledVector(tmpPerp, bend + Math.sin(t * 1.2 + l.archSign * 9.0) * 0.12 * state.fluidDrift);

        l.curve.v0.copy(p0);
        l.curve.v1.copy(tmpMid);
        l.curve.v2.copy(p2);

        const posAttr = l.geo.attributes.position;
        for (let k = 0; k <= 24; k++) {
          const q = l.curve.getPoint(k / 24);
          posAttr.setXYZ(k, q.x, q.y, q.z);
        }
        posAttr.needsUpdate = true;

        for (const p of l.pulses) {
          p.u = (p.u + stepDt * p.speed * state.flowSpeed + 1) % 1;
          const q = l.curve.getPoint(p.u);
          p.mesh.position.copy(q);
          const s = 0.7 + 0.5 * Math.sin(p.u * Math.PI);
          p.mesh.scale.setScalar(s);
        }
      }
    });
  }

  // ============================================================================
  // 3. WORKING ARTICULATED TURBOFAN JET ENGINE (Moving Mechanics + Cutaway)
  // ============================================================================
  function buildTurbofan(H) {
    const engine = new THREE.Group();
    H.root.add(engine);

    const metalMat = (hex, metalness = 0.85, roughness = 0.24) => new THREE.MeshStandardMaterial({
      color: hex, metalness, roughness, emissive: hex, emissiveIntensity: 0.08, side: THREE.DoubleSide,
    });
    const glowMat = (hex, intensity = 1.6) => new THREE.MeshStandardMaterial({
      color: hex, emissive: hex, emissiveIntensity: intensity, roughness: 0.2, metalness: 0.1,
    });

    // Outer translucent holographic bypass nacelle cowl (lathe profile)
    const cowlPts = [
      new THREE.Vector2(1.48, -2.1), new THREE.Vector2(1.68, -1.7), new THREE.Vector2(1.74, -0.4),
      new THREE.Vector2(1.65, 1.0), new THREE.Vector2(1.42, 1.8), new THREE.Vector2(1.22, 2.2),
    ];
    const cowlGeo = new THREE.LatheGeometry(cowlPts, 48);
    cowlGeo.rotateZ(-Math.PI / 2);
    const cowl = new THREE.Mesh(cowlGeo, H.materials.holo(0x78ffe2, { opacity: 0.24, fresnel: 2.6 }));
    cowl.name = 'Bypass Nacelle';
    engine.add(cowl);

    // Inner core engine housing
    const corePts = [
      new THREE.Vector2(0.75, -1.1), new THREE.Vector2(0.95, -0.3), new THREE.Vector2(0.92, 0.7),
      new THREE.Vector2(0.84, 1.5), new THREE.Vector2(0.55, 2.45),
    ];
    const coreGeo = new THREE.LatheGeometry(corePts, 40);
    coreGeo.rotateZ(-Math.PI / 2);
    const coreCase = new THREE.Mesh(coreGeo, H.materials.holo(0x60c8ff, { opacity: 0.3, fresnel: 2.1 }));
    coreCase.name = 'Core Casing';
    engine.add(coreCase);

    // Central drive shaft
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 4.1, 24), metalMat(0xb8d8e0, 0.9, 0.2));
    shaft.rotation.z = Math.PI / 2;
    shaft.name = 'Main Drive Shaft';
    engine.add(shaft);

    // Nose spinner cone + intake fan rotor (20 twisted airfoil blades)
    const fanRotor = new THREE.Group();
    fanRotor.position.x = -1.55;
    fanRotor.name = 'High-Bypass Fan';
    const spinner = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.85, 32), metalMat(0x78ffe2, 0.8, 0.25));
    spinner.rotation.z = Math.PI / 2;
    spinner.position.x = -0.35;
    fanRotor.add(spinner);

    const bladeGeo = new THREE.BoxGeometry(0.06, 1.15, 0.28);
    const bladeMat = metalMat(0x9beee0, 0.88, 0.2);
    for (let i = 0; i < 20; i++) {
      const holder = new THREE.Group();
      holder.rotation.x = (i / 20) * Math.PI * 2;
      const blade = new THREE.Mesh(bladeGeo, bladeMat);
      blade.position.y = 0.84;
      blade.rotation.y = 0.48; // realistic aerodynamic pitch
      holder.add(blade);
      fanRotor.add(holder);
    }
    engine.add(fanRotor);

    // 4-stage axial high-pressure compressor (counter-rotating stages)
    const compStages = [];
    for (let s = 0; s < 4; s++) {
      const stage = new THREE.Group();
      stage.position.x = -0.78 + s * 0.34;
      stage.name = `Compressor Stage ${s + 1}`;
      const r = 0.82 - s * 0.06;
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.16, 24), metalMat(0x56b4d3));
      hub.rotation.z = Math.PI / 2;
      stage.add(hub);
      const count = 18 + s * 2;
      const bGeo = new THREE.BoxGeometry(0.04, r - 0.22, 0.13);
      for (let i = 0; i < count; i++) {
        const h2 = new THREE.Group();
        h2.rotation.x = (i / count) * Math.PI * 2;
        const b = new THREE.Mesh(bGeo, metalMat(0x66d2e8, 0.85, 0.25));
        b.position.y = 0.26 + (r - 0.22) * 0.5;
        b.rotation.y = (s % 2 ? -1 : 1) * 0.42;
        h2.add(b);
        stage.add(h2);
      }
      engine.add(stage);
      compStages.push(stage);
    }

    // Annular combustion chamber + plasma flame ring
    const combustor = new THREE.Group();
    combustor.position.x = 0.72;
    combustor.name = 'Combustion Chamber';
    const flameRing = new THREE.Mesh(new THREE.TorusGeometry(0.56, 0.17, 20, 48), glowMat(0xff8c2b, 2.2));
    flameRing.rotation.y = Math.PI / 2;
    combustor.add(flameRing);
    // Fuel injectors
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const inj = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.26, 8), metalMat(0xffcf5c));
      inj.position.set(-0.22, Math.cos(a) * 0.58, Math.sin(a) * 0.58);
      inj.rotation.z = Math.PI / 2;
      combustor.add(inj);
    }
    engine.add(combustor);

    // 2-stage High-Pressure & Low-Pressure Turbines
    const turbines = [];
    for (let s = 0; s < 2; s++) {
      const turb = new THREE.Group();
      turb.position.x = 1.28 + s * 0.38;
      turb.name = s === 0 ? 'HP Turbine' : 'LP Turbine';
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.25, 0.16, 24), metalMat(0xffa963));
      hub.rotation.z = Math.PI / 2;
      turb.add(hub);
      for (let i = 0; i < 22; i++) {
        const h2 = new THREE.Group();
        h2.rotation.x = (i / 22) * Math.PI * 2;
        const b = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.54, 0.14), metalMat(0xff9654, 0.8, 0.3));
        b.position.y = 0.52;
        b.rotation.y = -0.45;
        h2.add(b);
        turb.add(h2);
      }
      engine.add(turb);
      turbines.push(turb);
    }

    // Exhaust cone & glowing jet plume
    const exhaustCone = new THREE.Mesh(new THREE.ConeGeometry(0.36, 0.95, 32), metalMat(0x4b7480));
    exhaustCone.rotation.z = -Math.PI / 2;
    exhaustCone.position.x = 2.22;
    exhaustCone.name = 'Exhaust Cone';
    engine.add(exhaustCone);

    // Animated bypass (cold cyan) + core (hot amber-orange) airflow particle streamlines
    const flowCount = 420;
    const flowPos = new Float32Array(flowCount * 3);
    const flowCol = new Float32Array(flowCount * 3);
    const flowMeta = [];
    const cCold = new THREE.Color(0x60e8ff);
    const cWarm = new THREE.Color(0xff9b38);
    const cHot = new THREE.Color(0xfff1c2);
    for (let i = 0; i < flowCount; i++) {
      const isBypass = i < 220;
      const a = Math.random() * Math.PI * 2;
      const u = Math.random();
      flowMeta.push({ isBypass, a, u, rOff: Math.random() });
    }
    const flowGeo = new THREE.BufferGeometry();
    flowGeo.setAttribute('position', new THREE.BufferAttribute(flowPos, 3));
    flowGeo.setAttribute('color', new THREE.BufferAttribute(flowCol, 3));
    const flowPts = new THREE.Points(flowGeo, new THREE.PointsMaterial({
      size: 0.065, vertexColors: true, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    H.root.add(flowPts);

    H.registerExplodable(engine, { axisScale: [1.45, 0.65, 0.65] });
    H.setCamera([-2.8, 1.7, 6.8], [0.1, 0, 0], { autoRotate: true, autoRotateSpeed: 0.5 });

    H.addLabel('Intake Fan', [-1.55, 1.55, 0], { tone: 'accent' });
    H.addLabel('Axial Compressor', [-0.35, 1.25, 0], { tone: 'sky' });
    H.addLabel('Combustor', [0.72, -1.05, 0], { tone: 'amber' });
    H.addLabel('Turbine Stages', [1.55, 1.05, 0], { tone: 'coral' });
    H.addLabel('Exhaust Plume', [2.65, -0.25, 0], { tone: 'white' });

    let throttle = 1.0;
    H.addParam('throttle', { label: 'Throttle', min: 0.05, max: 2.5, step: 0.05, value: 1.0, onChange: (v) => { throttle = v; } });

    H.onUpdate((dt, t) => {
      const rpm = throttle * 4.2;
      fanRotor.rotation.x += dt * rpm;
      compStages.forEach((s, i) => { s.rotation.x += dt * rpm * (1.7 + i * 0.25) * (i % 2 ? -1 : 1); });
      turbines.forEach((tb, i) => { tb.rotation.x += dt * rpm * (2.4 - i * 0.6); });
      flameRing.material.emissiveIntensity = (1.6 + 0.6 * Math.sin(t * 28.0) * Math.cos(t * 17.0)) * Math.max(0.3, throttle);

      const pos = flowGeo.attributes.position.array;
      const col = flowGeo.attributes.color.array;
      const tmpC = new THREE.Color();
      for (let i = 0; i < flowCount; i++) {
        const m = flowMeta[i];
        m.u = (m.u + dt * (m.isBypass ? 0.55 : 0.78) * Math.max(0.2, throttle)) % 1;
        const x = -2.4 + m.u * 5.8;
        let r;
        if (m.isBypass) {
          r = 1.08 + m.rOff * 0.46 - Math.max(0, (x - 0.8) * 0.14);
          tmpC.copy(cCold);
        } else {
          r = x < 0.6 ? 0.42 + m.rOff * 0.34 : 0.45 + m.rOff * 0.25 - Math.max(0, (x - 1.6) * 0.12);
          if (x < 0.35) tmpC.copy(cCold);
          else if (x < 1.1) tmpC.lerpColors(cWarm, cHot, (x - 0.35) / 0.75);
          else tmpC.lerpColors(cHot, cWarm, Math.min(1, (x - 1.1) / 1.8));
        }
        const swirl = m.a + (x > -1.5 && x < 1.8 ? (x + 1.5) * 0.6 : 0);
        pos[i * 3] = x;
        pos[i * 3 + 1] = Math.cos(swirl) * r;
        pos[i * 3 + 2] = Math.sin(swirl) * r;
        col[i * 3] = tmpC.r; col[i * 3 + 1] = tmpC.g; col[i * 3 + 2] = tmpC.b;
      }
      flowGeo.attributes.position.needsUpdate = true;
      flowGeo.attributes.color.needsUpdate = true;
    });
  }

  // ============================================================================
  // 4. ANATOMICAL BEATING HUMAN HEART (Chambers + Valves + Dual Blood Flow)
  // ============================================================================
  function buildHeart(H) {
    const heart = new THREE.Group();
    H.root.add(heart);

    const makeOrganicLobe = (rx, ry, rz, color, opacity = 0.78) => {
      const geo = new THREE.SphereGeometry(1, 36, 28);
      const pos = geo.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
        // Sculpt tapered apex downward + subtle anatomical muscle sulci
        const taper = y < 0 ? 1.0 + y * 0.32 : 1.0;
        const ripple = 1.0 + 0.04 * Math.sin(x * 6.0 + y * 4.0) * Math.cos(z * 5.0);
        pos.setXYZ(i, x * rx * taper * ripple, y * ry * ripple, z * rz * taper * ripple);
      }
      geo.computeVertexNormals();
      const mat = new THREE.MeshPhysicalMaterial({
        color, emissive: color, emissiveIntensity: 0.25, roughness: 0.35, metalness: 0.05,
        transparent: true, opacity, transmission: 0.15, side: THREE.DoubleSide,
      });
      return new THREE.Mesh(geo, mat);
    };

    const makeVessel = (pts, radius, color, name) => {
      const curve = new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p)));
      const geo = new THREE.TubeGeometry(curve, 36, radius, 16, false);
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color, emissive: color, emissiveIntensity: 0.32, roughness: 0.32, metalness: 0.1,
        transparent: true, opacity: 0.82, side: THREE.DoubleSide,
      }));
      mesh.name = name;
      return { mesh, curve };
    };

    // 4 Chambers
    const lv = makeOrganicLobe(0.88, 1.32, 0.82, 0xe84855, 0.76);
    lv.position.set(0.32, -0.32, 0.08);
    lv.rotation.z = 0.22;
    lv.name = 'Left Ventricle';

    const rv = makeOrganicLobe(0.76, 1.12, 0.72, 0x3b8ec4, 0.74);
    rv.position.set(-0.42, -0.25, 0.26);
    rv.rotation.z = -0.18;
    rv.name = 'Right Ventricle';

    const la = makeOrganicLobe(0.56, 0.54, 0.56, 0xff6b78, 0.72);
    la.position.set(0.58, 0.72, -0.16);
    la.name = 'Left Atrium';

    const ra = makeOrganicLobe(0.58, 0.60, 0.54, 0x4ca8dc, 0.72);
    ra.position.set(-0.62, 0.65, 0.12);
    ra.name = 'Right Atrium';

    // Outer translucent holographic pericardium shell
    const peri = makeOrganicLobe(1.48, 1.72, 1.25, 0x78ffe2, 0.16);
    peri.material = H.materials.holo(0x78ffe2, { opacity: 0.18, fresnel: 2.8 });
    peri.position.set(-0.02, -0.05, 0.05);
    peri.name = 'Pericardium';

    // Major vessels
    const aorta = makeVessel(
      [[0.18, 0.25, 0.04], [0.22, 1.15, 0.06], [0.10, 1.85, -0.05], [-0.45, 2.02, -0.28], [-0.88, 1.55, -0.42], [-0.72, 0.1, -0.62], [-0.55, -1.5, -0.58]],
      0.24, 0xff5a68, 'Aortic Arch'
    );
    const svc = makeVessel(
      [[-0.72, 2.05, 0.14], [-0.68, 1.28, 0.14], [-0.62, 0.72, 0.12]],
      0.19, 0x3da5d9, 'Superior Vena Cava'
    );
    const ivc = makeVessel(
      [[-0.65, -1.65, -0.10], [-0.62, -0.65, 0.0], [-0.60, 0.42, 0.08]],
      0.19, 0x3da5d9, 'Inferior Vena Cava'
    );
    const pulm = makeVessel(
      [[-0.22, 0.15, 0.36], [-0.15, 1.02, 0.34], [0.35, 1.38, 0.20], [1.18, 1.28, 0.06]],
      0.18, 0x5cc4f5, 'Pulmonary Artery'
    );

    // Cardiac valves (animated iris rings)
    const valveGeo = new THREE.TorusGeometry(0.18, 0.045, 12, 24);
    const valveMat = new THREE.MeshStandardMaterial({ color: 0xffe8b6, emissive: 0xffcf5c, emissiveIntensity: 0.85 });
    const mitralValve = new THREE.Mesh(valveGeo, valveMat);
    mitralValve.position.set(0.45, 0.22, -0.02);
    mitralValve.rotation.x = Math.PI / 2;
    mitralValve.name = 'Mitral Valve';

    const tricuspidValve = new THREE.Mesh(valveGeo, valveMat.clone());
    tricuspidValve.position.set(-0.52, 0.20, 0.18);
    tricuspidValve.rotation.x = Math.PI / 2;
    tricuspidValve.name = 'Tricuspid Valve';

    heart.add(lv, rv, la, ra, peri, aorta.mesh, svc.mesh, ivc.mesh, pulm.mesh, mitralValve, tricuspidValve);

    // Dual-circuit physiological blood-flow particles
    const oxyCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(1.1, 0.85, -0.25), new THREE.Vector3(0.58, 0.72, -0.14),
      new THREE.Vector3(0.45, 0.22, -0.02), new THREE.Vector3(0.32, -0.65, 0.08),
      new THREE.Vector3(0.18, 0.25, 0.04), new THREE.Vector3(0.20, 1.35, 0.02),
      new THREE.Vector3(-0.35, 2.0, -0.24), new THREE.Vector3(-0.78, 1.2, -0.48),
      new THREE.Vector3(-0.58, -1.4, -0.58),
    ]);
    const deoxyCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.72, 2.05, 0.14), new THREE.Vector3(-0.62, 0.65, 0.12),
      new THREE.Vector3(-0.52, 0.20, 0.18), new THREE.Vector3(-0.42, -0.58, 0.26),
      new THREE.Vector3(-0.22, 0.25, 0.36), new THREE.Vector3(-0.10, 1.05, 0.34),
      new THREE.Vector3(0.45, 1.36, 0.18), new THREE.Vector3(1.18, 1.28, 0.06),
    ]);

    const oxyFlow = H.addFlow(oxyCurve, { count: 95, color: 0xff6b7a, size: 0.075, speed: 0.42 });
    const deoxyFlow = H.addFlow(deoxyCurve, { count: 95, color: 0x58dcff, size: 0.075, speed: 0.42 });

    H.registerExplodable(heart);
    H.setCamera([0.4, 0.4, 5.6], [0, 0.15, 0], { autoRotate: true, autoRotateSpeed: 0.45 });

    H.addLabel('Aortic Arch', [-0.35, 2.15, -0.25], { tone: 'coral' });
    H.addLabel('Superior Vena Cava', [-0.82, 1.85, 0.15], { tone: 'sky' });
    H.addLabel('Pulmonary Artery', [0.85, 1.35, 0.12], { tone: 'sky' });
    H.addLabel('Left Ventricle', [0.75, -0.45, 0.3], { tone: 'coral' });
    H.addLabel('Right Ventricle', [-0.78, -0.42, 0.45], { tone: 'sky' });
    H.addLabel('Mitral Valve', [0.45, 0.22, 0.22], { tone: 'amber' });

    let bpm = 72;
    H.addParam('bpm', { label: 'Heart Rate (BPM)', min: 30, max: 180, step: 2, value: 72, onChange: (v) => { bpm = v; } });

    H.onUpdate((dt, t) => {
      const hz = bpm / 60;
      const ph = (t * hz) % 1;
      // Physiological atrial kick followed by ventricular systole ("lub-dub")
      const atrialBeat = Math.exp(-Math.pow((ph - 0.12) / 0.065, 2));
      const ventBeat = Math.exp(-Math.pow((ph - 0.30) / 0.085, 2)) + 0.35 * Math.exp(-Math.pow((ph - 0.54) / 0.07, 2));

      la.scale.setScalar(1 + atrialBeat * 0.10);
      ra.scale.setScalar(1 + atrialBeat * 0.10);
      lv.scale.set(1 - ventBeat * 0.11, 1 + ventBeat * 0.04, 1 - ventBeat * 0.11);
      rv.scale.set(1 - ventBeat * 0.10, 1 + ventBeat * 0.04, 1 - ventBeat * 0.10);

      // Valves open during diastole, snap shut during systole
      const openK = 1 - ventBeat * 0.65;
      mitralValve.scale.set(openK, openK, 1);
      tricuspidValve.scale.set(openK, openK, 1);

      const flowMul = (0.55 + ventBeat * 1.65) * (bpm / 72);
      oxyFlow.speed = 0.42 * flowMul;
      deoxyFlow.speed = 0.42 * flowMul;
    });
  }

  window.HOLO_PRESETS = {
    gargantua: buildGargantua,
    neuromap: buildNeuromap,
    turbofan: buildTurbofan,
    heart: buildHeart,
  };
})();
