/* ═════════════════════════════════════════════════════════════════════
   DINO RUN 3D — Three.js game
   3D endless runner controlled by MediaPipe hand gestures (via /ws)
   or keyboard. Green/yellow index-finger gesture handled server-side.
   ═════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const rand = (a, b) => a + Math.random() * (b - a);
  const pad5 = (n) => String(Math.floor(n)).padStart(5, '0');

  if (!window.THREE) {
    document.body.innerHTML =
      '<div style="display:grid;place-items:center;height:100vh;color:#eaf2ff;font-family:monospace">' +
      '<p>three.js failed to load — check your internet connection (CDN fallback).</p></div>';
    return;
  }

  /* ── audio (procedural, no assets) ─────────────────────────────────── */
  const AudioFX = {
    ctx: null,
    ensure() {
      if (!this.ctx) {
        try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); }
        catch (e) { return null; }
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return this.ctx;
    },
    tone(f0, f1, dur, type, vol) {
      const ctx = this.ensure(); if (!ctx) return;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type || 'square';
      o.frequency.setValueAtTime(f0, ctx.currentTime);
      o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), ctx.currentTime + dur);
      g.gain.setValueAtTime(vol || 0.08, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur);
      o.connect(g).connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + dur + 0.03);
    },
    noise(dur, vol, freq) {
      const ctx = this.ensure(); if (!ctx) return;
      const n = Math.floor(ctx.sampleRate * dur), buf = ctx.createBuffer(1, n, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n);
      const src = ctx.createBufferSource(); src.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = freq || 400;
      const g = ctx.createGain(); g.gain.value = vol || 0.1;
      src.connect(f).connect(g).connect(ctx.destination);
      src.start();
    },
    jump()      { this.tone(480, 940, 0.14, 'square', 0.06); },
    land()      { this.noise(0.08, 0.09, 350); },
    milestone() { this.tone(660, 660, 0.09, 'sine', 0.09);
                  setTimeout(() => this.tone(990, 990, 0.13, 'sine', 0.09), 95); },
    die()       { this.tone(420, 90, 0.5, 'sawtooth', 0.09); this.noise(0.25, 0.11, 250); },
  };

  /* ── DOM refs ─────────────────────────────────────────────────────── */
  const canvas = $('game');
  const ui = {
    score: $('score'), hi: $('hiscore'), hi2: $('hiscore2'), speed: $('speed'),
    overlay: $('overlay'), gameover: $('gameover'), finalScore: $('final-score'),
    newBest: $('new-best'), banner: $('banner'), play: $('play'), restart: $('restart'),
    cam: $('cam'), camDot: $('cam-dot'), camText: $('cam-text'), card: $('hand-card'),
  };

  /* ── renderer / scene / camera ────────────────────────────────────── */
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xf2d3a0, 40, 165);

  const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.1, 900);
  camera.position.set(0, 3.4, 7.6);

  /* ── canvas texture helper ────────────────────────────────────────── */
  function canvasTex(w, h, draw) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    draw(c.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(c);
    return t;
  }

  /* ══════════════════════ ENVIRONMENT ═════════════════════ */
  const CYCLE = 38; // seconds per full day/night cycle

  const PAL = {
    day: {
      skyTop: new THREE.Color(0x5aa9e6), skyBot: new THREE.Color(0xffe2ae),
      fog: new THREE.Color(0xf2d3a0),
      hemiSky: new THREE.Color(0xcfe8ff), hemiGnd: new THREE.Color(0x9c7a52), hemiInt: 0.85,
      dirCol: new THREE.Color(0xfff1d0), dirInt: 1.15,
      ground: new THREE.Color(0xffffff), mesa: new THREE.Color(0xc98a4b),
      rock: new THREE.Color(0xb87f45), cloud: 0.85,
    },
    night: {
      skyTop: new THREE.Color(0x070b22), skyBot: new THREE.Color(0x1e2749),
      fog: new THREE.Color(0x141b38),
      hemiSky: new THREE.Color(0x33406e), hemiGnd: new THREE.Color(0x191f33), hemiInt: 0.5,
      dirCol: new THREE.Color(0xbcd0ff), dirInt: 0.35,
      ground: new THREE.Color(0x56619e), mesa: new THREE.Color(0x262c47),
      rock: new THREE.Color(0x2c3150), cloud: 0.2,
    },
  };

  /* sky dome (gradient shader) */
  const skyUniforms = {
    top:    { value: PAL.day.skyTop.clone() },
    bottom: { value: PAL.day.skyBot.clone() },
  };
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(400, 24, 12),
    new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false,
      uniforms: skyUniforms,
      vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: 'varying vec3 vP; uniform vec3 top; uniform vec3 bottom;' +
        'void main(){ float h = normalize(vP).y * 0.5 + 0.5;' +
        ' gl_FragColor = vec4(mix(bottom, top, smoothstep(0.04, 0.6, h)), 1.0); }',
    })
  );
  scene.add(sky);

  /* sun + moon sprites */
  function glowTex(inner, outer) {
    return canvasTex(128, 128, (ctx) => {
      const g = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
      g.addColorStop(0, inner); g.addColorStop(0.35, outer); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
    });
  }
  const sun = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTex('rgba(255,255,240,1)', 'rgba(255,180,80,0.55)'),
    transparent: true, depthWrite: false, fog: false,
  }));
  sun.scale.set(46, 46, 1);
  scene.add(sun);

  const moon = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTex('rgba(235,240,255,1)', 'rgba(160,190,255,0.35)'),
    transparent: true, depthWrite: false, fog: false,
  }));
  moon.scale.set(26, 26, 1);
  scene.add(moon);

  /* stars */
  const starTex = canvasTex(32, 32, (ctx) => {
    const g = ctx.createRadialGradient(16, 16, 1, 16, 16, 15);
    g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 32, 32);
  });
  const starGeo = new THREE.BufferGeometry();
  {
    const pos = new Float32Array(300 * 3);
    const v = new THREE.Vector3();
    for (let i = 0; i < 300; i++) {
      v.set(rand(-1, 1), rand(0.06, 1), rand(-1, 1)).normalize().multiplyScalar(352);
      pos.set([v.x, v.y, v.z], i * 3);
    }
    starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  }
  const starMat = new THREE.PointsMaterial({
    size: 2.2, map: starTex, transparent: true, opacity: 0,
    depthWrite: false, sizeAttenuation: false, blending: THREE.AdditiveBlending,
  });
  scene.add(new THREE.Points(starGeo, starMat));

  /* clouds */
  const cloudTex = canvasTex(128, 64, (ctx) => {
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    [[36, 40, 20], [62, 34, 26], [92, 42, 18], [50, 46, 16], [78, 46, 15]].forEach(([x, y, r]) => {
      ctx.beginPath(); ctx.ellipse(x, y, r, r * 0.55, 0, 0, Math.PI * 2); ctx.fill();
    });
  });
  const clouds = [];
  for (let i = 0; i < 7; i++) {
    const m = new THREE.Sprite(new THREE.SpriteMaterial({
      map: cloudTex, transparent: true, opacity: 0.8, depthWrite: false, fog: false,
    }));
    m.scale.set(rand(18, 32), rand(6, 10), 1);
    m.position.set(rand(-120, 120), rand(26, 68), rand(-95, -200));
    m.userData.drift = rand(1.2, 3.0);
    scene.add(m);
    clouds.push(m);
  }

  /* lights */
  const hemi = new THREE.HemisphereLight(0xcfe8ff, 0x9c7a52, 0.85);
  scene.add(hemi);

  const dirLight = new THREE.DirectionalLight(0xfff1d0, 1.15);
  dirLight.position.set(20, 90, 95);
  dirLight.castShadow = true;
  dirLight.shadow.mapSize.set(2048, 2048);
  dirLight.shadow.camera.left = -20;
  dirLight.shadow.camera.right = 20;
  dirLight.shadow.camera.top = 40;
  dirLight.shadow.camera.bottom = -20;
  dirLight.shadow.camera.near = 1;
  dirLight.shadow.camera.far = 320;
  dirLight.shadow.bias = -0.0006;
  scene.add(dirLight);
  scene.add(dirLight.target);

  /* ── ground: scrolling sand road ──────────────────────────────────── */
  const groundTex = canvasTex(256, 256, (ctx) => {
    ctx.fillStyle = '#e2b06b'; ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 900; i++) {                       // sand speckle
      ctx.fillStyle = Math.random() < 0.5 ? 'rgba(120,80,40,0.10)' : 'rgba(255,235,190,0.10)';
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
    }
    ctx.fillStyle = 'rgba(140,95,50,0.22)';               // road band
    ctx.fillRect(74, 0, 108, 256);
    ctx.fillStyle = 'rgba(90,60,30,0.55)';                // road edges
    ctx.fillRect(72, 0, 3, 256); ctx.fillRect(181, 0, 3, 256);
    ctx.fillStyle = '#f7ecd2';                            // centre dashes
    for (let y = 8; y < 256; y += 64) ctx.fillRect(126, y, 4, 26);
  });
  groundTex.wrapS = groundTex.wrapT = THREE.RepeatWrapping;
  groundTex.repeat.set(6, 42);

  const groundMat = new THREE.MeshStandardMaterial({
    map: groundTex, roughness: 1, metalness: 0, color: 0xffffff,
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 420), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.z = -180;
  ground.receiveShadow = true;
  scene.add(ground);

  /* distant mesas (static silhouettes) */
  const mesaMat = new THREE.MeshStandardMaterial({ color: 0xc98a4b, flatShading: true, roughness: 1 });
  for (let i = 0; i < 14; i++) {
    const h = rand(9, 26);
    const m = new THREE.Mesh(
      new THREE.CylinderGeometry(rand(2.5, 6), rand(5, 10), h, 5),
      mesaMat
    );
    const side = Math.random() < 0.5 ? -1 : 1;
    m.position.set(side * rand(26, 70), h / 2 - 0.5, rand(-70, -190));
    m.rotation.y = rand(0, Math.PI);
    scene.add(m);
  }

  /* recycled roadside rocks (parallax) */
  const rockGeo = new THREE.DodecahedronGeometry(1, 0);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0xb87f45, flatShading: true, roughness: 1 });
  const rocks = [];
  for (let i = 0; i < 42; i++) {
    const r = new THREE.Mesh(rockGeo, rockMat);
    const s = rand(0.25, 0.85);
    r.scale.set(s, s * rand(0.6, 1), s);
    r.position.set((Math.random() < 0.5 ? -1 : 1) * rand(5, 16), s * 0.4, rand(-260, 14));
    r.rotation.set(rand(0, 3), rand(0, 3), rand(0, 3));
    r.castShadow = true;
    scene.add(r);
    rocks.push(r);
  }

  /* ══════════════════════ DINO ═════════════════════ */
  function box(w, h, d, color, x, y, z, parent) {
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.85 })
    );
    m.position.set(x, y, z);
    m.castShadow = true;
    parent.add(m);
    return m;
  }

  function buildDino() {
    const root = new THREE.Group();
    const body = 0x59b34a, dark = 0x3e8f3a, belly = 0xd9ead3;

    box(1.15, 1.0, 2.0, body, 0, 1.35, 0.1, root);            // torso
    box(0.95, 0.5, 1.15, belly, 0, 1.02, 0.42, root);          // belly patch
    // back spikes
    for (let i = 0; i < 4; i++) box(0.16, 0.22, 0.16, dark, 0, 1.95 - i * 0.03, -0.45 + i * 0.42, root);
    // tail
    const tail = new THREE.Group();
    box(0.68, 0.66, 0.72, body, 0, 0, 0.35, tail);
    box(0.5, 0.52, 0.6, body, 0, 0.12, 0.95, tail);
    box(0.34, 0.38, 0.5, body, 0, 0.26, 1.42, tail);
    tail.position.set(0, 1.5, 0.95);
    root.add(tail);
    // neck + head
    box(0.6, 0.75, 0.55, body, 0, 2.0, -0.72, root);
    const head = new THREE.Group();
    box(0.8, 0.72, 1.05, body, 0, 0.36, -0.28, head);
    box(0.6, 0.22, 0.8, dark, 0, 0.02, -0.35, head);           // jaw
    const eyeW = new THREE.Mesh(new THREE.SphereGeometry(0.1, 8, 6),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 }));
    eyeW.position.set(0.42, 0.52, -0.6); head.add(eyeW);
    const eyeP = new THREE.Mesh(new THREE.SphereGeometry(0.05, 6, 5),
      new THREE.MeshStandardMaterial({ color: 0x222222 }));
    eyeP.position.set(0.46, 0.52, -0.65); head.add(eyeP);
    const eyeW2 = eyeW.clone(), eyeP2 = eyeP.clone();
    eyeW2.position.x *= -1; eyeP2.position.x *= -1;
    head.add(eyeW2); head.add(eyeP2);
    head.position.set(0, 2.05, -0.6);
    root.add(head);
    // tiny arms
    const armL = box(0.16, 0.44, 0.18, dark, -0.63, 1.5, -0.32, root); armL.rotation.x = -0.5;
    const armR = box(0.16, 0.44, 0.18, dark, 0.63, 1.5, -0.32, root); armR.rotation.x = -0.5;

    function leg(sideX) {
      const g = new THREE.Group();
      box(0.34, 0.8, 0.5, dark, 0, -0.38, 0, g);               // thigh
      box(0.36, 0.16, 0.66, dark, 0, -0.78, -0.12, g);          // foot
      g.position.set(sideX, 1.0, 0.5);
      root.add(g);
      return g;
    }
    const legL = leg(-0.34), legR = leg(0.34);
    root.traverse((o) => { if (o.isMesh) o.castShadow = true; });

    scene.add(root);
    return { root, tail, head, legL, legR, armL, armR };
  }

  const dinoParts = buildDino();

  const dino = {
    y: 0, vy: 0, grounded: true, phase: 0,
    squash: 1, stretch: 1, dead: false,
    reset() {
      this.y = 0; this.vy = 0; this.grounded = true; this.phase = 0;
      this.squash = 1; this.stretch = 1; this.dead = false;
      dinoParts.root.rotation.x = 0;
      dinoParts.root.position.set(0, 0, 0);
      dinoParts.root.scale.set(1, 1, 1);
    },
    tryJump() {
      if (!this.grounded || this.dead) return;
      this.vy = 12; this.grounded = false;
      this.stretch = 1.14; this.squash = 0.9;
      AudioFX.jump();
      spawnDust(0, 0.12, 0.7, 6);
    },
    update(dt, speed, running) {
      /* vertical physics */
      if (!this.grounded) {
        this.vy -= 30 * dt;
        this.y += this.vy * dt;
        if (this.y <= 0) {
          this.y = 0; this.vy = 0; this.grounded = true;
          this.squash = 0.8; this.stretch = 1.12;
          AudioFX.land();
          spawnDust(0, 0.1, 0.6, 10);
        }
      }
      /* run cycle */
      const p = dinoParts;
      if (this.grounded && running && !this.dead) {
        this.phase += dt * (6 + speed * 0.95);
        const s = Math.sin(this.phase);
        p.legL.rotation.x = s * 0.85;
        p.legR.rotation.x = -s * 0.85;
        p.armL.rotation.x = -0.5 + s * 0.25;
        p.armR.rotation.x = -0.5 - s * 0.25;
        p.root.position.y = Math.abs(s) * 0.07;
        p.tail.rotation.y = Math.sin(this.phase * 0.5) * 0.12;
        p.head.position.y = 2.05 + Math.sin(this.phase) * 0.02;
      } else if (!this.dead) {
        /* airborne tuck */
        const t = this.grounded ? 0 : 1;
        p.legL.rotation.x = lerp(p.legL.rotation.x, -1.05, t * 0.2);
        p.legR.rotation.x = lerp(p.legR.rotation.x, 0.4, t * 0.2);
        p.root.position.y = this.y;
        if (this.grounded) { p.legL.rotation.x *= 0.9; p.legR.rotation.x *= 0.9; }
      }
      /* squash & stretch */
      this.squash = lerp(this.squash, 1, dt * 10);
      this.stretch = lerp(this.stretch, 1, dt * 10);
      p.root.scale.set(this.stretch, this.squash, this.stretch);
      p.root.position.y = (this.grounded && running && !this.dead
        ? Math.abs(Math.sin(this.phase)) * 0.07 : 0) + this.y;
      /* death pose */
      if (this.dead) {
        p.root.rotation.x = lerp(p.root.rotation.x, -0.45, dt * 6);
        p.legL.rotation.x = lerp(p.legL.rotation.x, 0.4, dt * 4);
        p.legR.rotation.x = lerp(p.legR.rotation.x, -0.3, dt * 4);
      }
    },
  };

  /* ══════════════════════ DUST PARTICLES ═════════════════════ */
  const dustTex = canvasTex(64, 64, (ctx) => {
    const g = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
    g.addColorStop(0, 'rgba(190,150,100,0.9)');
    g.addColorStop(1, 'rgba(190,150,100,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 64, 64);
  });
  const dustPool = [];
  for (let i = 0; i < 48; i++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({
      map: dustTex, transparent: true, opacity: 0, depthWrite: false,
    }));
    s.userData = { life: 0, vx: 0, vy: 0, vz: 0 };
    scene.add(s);
    dustPool.push(s);
  }
  function spawnDust(x, y, z, n) {
    for (let i = 0; i < n; i++) {
      const s = dustPool.find((d) => d.userData.life <= 0);
      if (!s) return;
      s.position.set(x + rand(-0.4, 0.4), y + rand(0, 0.15), z + rand(-0.3, 0.3));
      const sc = rand(0.4, 0.9);
      s.scale.set(sc, sc, 1);
      s.material.opacity = 0.75;
      s.userData.life = rand(0.35, 0.6);
      s.userData.vx = rand(-1.2, 1.2);
      s.userData.vy = rand(0.6, 1.8);
      s.userData.vz = rand(0.5, 2.0);
    }
  }
  function updateDust(dt) {
    for (const s of dustPool) {
      const u = s.userData;
      if (u.life <= 0) continue;
      u.life -= dt;
      s.position.x += u.vx * dt;
      s.position.y += u.vy * dt;
      s.position.z += u.vz * dt;
      s.material.opacity = Math.max(0, u.life) * 1.6;
      s.scale.multiplyScalar(1 + dt * 1.6);
      if (u.life <= 0) s.material.opacity = 0;
    }
  }

  /* ══════════════════════ OBSTACLES ═════════════════════ */
  const cactusMat = new THREE.MeshStandardMaterial({ color: 0x3f8f3f, flatShading: true, roughness: 0.9 });
  const cactusMat2 = new THREE.MeshStandardMaterial({ color: 0x4faa49, flatShading: true, roughness: 0.9 });

  function buildCactusUnit(mat) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.26, 1.55, 7), mat);
    body.position.y = 0.775; body.castShadow = true; g.add(body);
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.2, 7, 5), mat);
    cap.position.y = 1.55; cap.scale.y = 0.8; cap.castShadow = true; g.add(cap);
    // left arm (elbow)
    box(0.44, 0.14, 0.14, mat, -0.28, 0.95, 0, g);
    box(0.14, 0.5, 0.14, mat, -0.46, 1.16, 0, g);
    // right arm
    box(0.44, 0.14, 0.14, mat, 0.28, 0.62, 0, g);
    box(0.14, 0.42, 0.14, mat, 0.46, 0.8, 0, g);
    return g;
  }

  function buildCactusCluster() {
    const g = new THREE.Group();
    const units = [];
    for (let i = 0; i < 3; i++) {
      const u = buildCactusUnit(i % 2 ? cactusMat : cactusMat2);
      u.visible = false;
      g.add(u);
      units.push(u);
    }
    g.userData.units = units;
    g.visible = false;
    scene.add(g);
    return g;
  }

  function buildPtero() {
    const g = new THREE.Group();
    const bodyC = 0x5f6b7a, wingC = 0x4a545f;
    const body = new THREE.Mesh(new THREE.ConeGeometry(0.3, 1.35, 6),
      new THREE.MeshStandardMaterial({ color: bodyC, flatShading: true, roughness: 0.9 }));
    body.rotation.x = Math.PI / 2;              // tip faces +z (toward dino)
    body.castShadow = true;
    g.add(body);
    const crest = box(0.16, 0.14, 0.42, 0xd9a441, 0, 0.1, 0.45, g); // beak/crest
    crest.castShadow = true;
    box(0.4, 0.08, 0.55, wingC, 0, 0.02, -0.75, g);                 // tail
    function wing(side) {
      const pivot = new THREE.Group();
      const w = box(1.9, 0.07, 0.62, wingC, side * 1.05, 0, -0.05, pivot);
      w.rotation.y = side * 0.14;
      pivot.position.set(side * 0.18, 0.08, 0);
      g.add(pivot);
      return pivot;
    }
    g.userData.wings = [wing(-1), wing(1)];
    g.scale.setScalar(1.15);
    g.visible = false;
    scene.add(g);
    return g;
  }

  const cactusPool = [], pteroPool = [];
  for (let i = 0; i < 6; i++) cactusPool.push({ kind: 'cactus', mesh: buildCactusCluster(), active: false });
  for (let i = 0; i < 4; i++) pteroPool.push({ kind: 'ptero', mesh: buildPtero(), active: false });
  const obstacles = [];   // active list

  function takeFromPool(pool) {
    let o = pool.find((x) => !x.active);
    if (!o) o = pool[0];
    return o;
  }

  function spawnObstacle() {
    const useBird = score > 140 && Math.random() < Math.min(0.32, 0.05 + score / 2400);
    const o = takeFromPool(useBird ? pteroPool : cactusPool);
    if (o.active) return;
    o.active = true;
    o.mesh.visible = true;
    o.x = 0;
    o.z = -150;
    if (o.kind === 'cactus') {
      const units = o.mesh.userData.units;
      const k = 1 + (Math.random() < 0.55 ? 1 : 0) + (speed > 14 && Math.random() < 0.4 ? 1 : 0);
      let hMax = 0;
      for (let i = 0; i < 3; i++) {
        const u = units[i];
        u.visible = i < k;
        if (i < k) {
          const s = rand(0.72, 1.25);
          u.scale.set(1, s, 1);
          u.position.x = (i - (k - 1) / 2) * 1.05;
          hMax = Math.max(hMax, 1.55 * s);
        }
      }
      o.halfX = k * 0.525 + 0.25;
      o.halfD = 0.5;
      o.y0 = 0; o.y1 = hMax;
    } else {
      o.mesh.position.x = 0;
      o.halfX = 0.7; o.halfD = 0.6;
      o.y0 = 3.05; o.y1 = 4.15;
      o.phase = rand(0, Math.PI * 2);
    }
    obstacles.push(o);
  }

  function clearObstacles() {
    for (const o of obstacles) { o.active = false; o.mesh.visible = false; }
    obstacles.length = 0;
  }

  function updateObstacles(dt) {
    for (let i = obstacles.length - 1; i >= 0; i--) {
      const o = obstacles[i];
      o.z += speed * dt * (o.kind === 'ptero' ? 1.25 : 1);
      o.mesh.position.z = o.z;
      if (o.kind === 'ptero') {
        o.mesh.position.y = 3.6 + Math.sin(tGlobal * 3 + o.phase) * 0.12;
        const flap = Math.sin(tGlobal * 11 + o.phase) * 0.55;
        o.mesh.userData.wings[0].rotation.z = -flap - 0.1;
        o.mesh.userData.wings[1].rotation.z = flap + 0.1;
      }
      if (o.z > 14) {
        o.active = false;
        o.mesh.visible = false;
        obstacles.splice(i, 1);
      }
    }
  }

  function checkCollision() {
    for (const o of obstacles) {
      const dz = Math.abs(o.z);
      if (dz > o.halfD + 0.8) continue;
      if (Math.abs(o.x) > o.halfX + 0.75) continue;
      const dBot = dino.y + 0.12, dTop = dino.y + 2.7;
      if (dBot < o.y1 && dTop > o.y0) return true;
    }
    return false;
  }

  /* ══════════════════════ GAME STATE ═════════════════════ */
  let state = 'menu';          // menu | running | dead
  let speed = 6;
  let score = 0;
  let best = Number(localStorage.getItem('dino3d_high') || 0);
  let dist = 0;
  let distSinceSpawn = 6;
  let nextGap = 24;
  let nextMilestone = 100;
  let deadT = 0;
  let shake = 0;
  let tGlobal = 0;
  let mouseNX = 0;
  let overShown = false;

  ui.hi.textContent = pad5(best);
  ui.hi2.textContent = pad5(best);

  function startGame() {
    state = 'running';
    score = 0; dist = 0; distSinceSpawn = 6;
    nextGap = rand(22, 30); nextMilestone = 100;
    deadT = 0; overShown = false;
    dino.reset();
    clearObstacles();
    ui.overlay.classList.remove('show');
    ui.gameover.classList.remove('show');
  }

  function die() {
    state = 'dead';
    deadT = 0;
    shake = 0.65;
    dino.dead = true;
    AudioFX.die();
    const isNew = score > best;
    if (isNew) {
      best = Math.floor(score);
      localStorage.setItem('dino3d_high', String(best));
    }
    ui.finalScore.textContent = 'SCORE ' + pad5(score);
    ui.newBest.classList.toggle('hidden', !isNew);
    ui.hi.textContent = pad5(best);
    ui.hi2.textContent = pad5(best);
  }

  function restart() {
    ui.gameover.classList.remove('show');
    startGame();
  }

  function flashBanner(text, ms) {
    ui.banner.textContent = text;
    ui.banner.classList.remove('pop');
    void ui.banner.offsetWidth;         // restart animation
    ui.banner.classList.add('pop');
    if (ms) setTimeout(() => ui.banner.classList.remove('pop'), ms);
  }

  function action() {
    AudioFX.ensure();
    if (state === 'menu') startGame();
    else if (state === 'running') dino.tryJump();
    else if (state === 'dead' && deadT > 0.8) restart();
  }

  /* ── environment update (day/night, tintables) ────────────────────── */
  const TINT = [
    { m: groundMat.color, d: PAL.day.ground, n: PAL.night.ground },
    { m: mesaMat.color, d: PAL.day.mesa, n: PAL.night.mesa },
    { m: rockMat.color, d: PAL.day.rock, n: PAL.night.rock },
  ];
  const sunPos = new THREE.Vector3(), moonPos = new THREE.Vector3();

  function updateEnv() {
    const p = (tGlobal % CYCLE) / CYCLE;
    const raw = Math.cos(p * Math.PI * 2);                 // 1 = noon, -1 = midnight
    const k = THREE.MathUtils.smoothstep(raw, -0.35, 0.35); // 1 = day, 0 = night

    skyUniforms.top.value.lerpColors(PAL.night.skyTop, PAL.day.skyTop, k);
    skyUniforms.bottom.value.lerpColors(PAL.night.skyBot, PAL.day.skyBot, k);
    scene.fog.color.lerpColors(PAL.night.fog, PAL.day.fog, k);
    for (const it of TINT) it.m.lerpColors(it.n, it.d, k);
    hemi.color.lerpColors(PAL.night.hemiSky, PAL.day.hemiSky, k);
    hemi.groundColor.lerpColors(PAL.night.hemiGnd, PAL.day.hemiGnd, k);
    hemi.intensity = lerp(PAL.night.hemiInt, PAL.day.hemiInt, k);
    dirLight.color.lerpColors(PAL.night.dirCol, PAL.day.dirCol, k);
    dirLight.intensity = lerp(PAL.night.dirInt, PAL.day.dirInt, k);
    starMat.opacity = (1 - k) * 0.9;

    const ang = p * Math.PI * 2;
    sunPos.set(Math.sin(ang) * 230, Math.cos(ang) * 190 + 40, -300);
    moonPos.set(-Math.sin(ang) * 230, -Math.cos(ang) * 190 + 40, -300);
    sun.position.copy(sunPos);
    moon.position.copy(moonPos);
    sun.material.opacity = k;
    moon.material.opacity = 1 - k;

    // key light follows the active body, kept above the horizon
    dirLight.position.set(
      lerp(moonPos.x, sunPos.x, k) * 0.45,
      clamp(lerp(moonPos.y, sunPos.y, k), 80, 230),
      95
    );

    for (const c of clouds) {
      c.material.opacity = lerp(PAL.night.cloud, PAL.day.cloud, k);
      c.position.x += c.userData.drift * 0.016;
      if (c.position.x > 140) c.position.x = -140;
    }
  }

  /* ── camera ───────────────────────────────────────────────────────── */
  function updateCamera(dt) {
    const targetY = 3.4 + dino.y * 0.32;
    camera.position.x = lerp(camera.position.x, mouseNX * 0.5, 0.05);
    camera.position.y = lerp(camera.position.y, targetY, 0.12);
    camera.lookAt(0, 1.55 + dino.y * 0.35, -2.5);

    const fovTarget = 55 + clamp(speed - 9, 0, 21) * 0.5;
    if (Math.abs(camera.fov - fovTarget) > 0.05) {
      camera.fov = lerp(camera.fov, fovTarget, 0.06);
      camera.updateProjectionMatrix();
    }
    if (shake > 0) {
      shake = Math.max(0, shake - dt * 1.4);
      camera.position.x += rand(-1, 1) * shake * 0.25;
      camera.position.y += rand(-1, 1) * shake * 0.2;
    }
  }

  /* ── HUD ──────────────────────────────────────────────────────────── */
  let lastScoreShown = -1, speedTimer = 0;
  function updateHUD(dt) {
    const s = Math.floor(score);
    if (s !== lastScoreShown) {
      lastScoreShown = s;
      ui.score.textContent = pad5(s);
    }
    speedTimer -= dt;
    if (speedTimer <= 0) {
      speedTimer = 0.25;
      ui.speed.textContent = Math.round(speed * 3.6);
    }
  }

  /* ── main update ──────────────────────────────────────────────────── */
  function update(dt) {
    tGlobal += dt;

    if (state === 'menu') {
      speed = lerp(speed, 6, dt * 2);
    } else if (state === 'running') {
      speed = clamp(9 + score * 0.010, 9, 30);
      score += speed * dt * 1.15;

      /* spawning */
      distSinceSpawn += speed * dt;
      if (distSinceSpawn >= nextGap) {
        distSinceSpawn = 0;
        nextGap = (10 + speed * 1.15) * rand(0.95, 1.7);
        spawnObstacle();
      }

      /* milestones */
      if (score >= nextMilestone) {
        flashBanner(String(nextMilestone) + 'm !');
        AudioFX.milestone();
        nextMilestone += 100;
      }
    } else {
      speed = lerp(speed, 0, dt * 3.5);
      deadT += dt;
      if (!overShown && deadT > 0.55) {
        overShown = true;
        ui.gameover.classList.add('show');
      }
    }

    /* world scroll */
    dist += speed * dt;
    groundTex.offset.y = (dist / 10) % 1;

    for (const r of rocks) {
      r.position.z += speed * dt;
      if (r.position.z > 15) {
        r.position.z = rand(-260, -60);
        r.position.x = (Math.random() < 0.5 ? -1 : 1) * rand(5, 16);
      }
    }

    dino.update(dt, speed, state !== 'dead');
    if (state === 'running') updateObstacles(dt);
    if (state === 'running' && checkCollision()) die();

    updateDust(dt);
    updateEnv();
    updateCamera(dt);
    updateHUD(dt);
  }

  /* ── render loop ──────────────────────────────────────────────────── */
  let last = performance.now();
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    update(dt);
    renderer.render(scene, camera);
  }
  requestAnimationFrame(frame);

  /* ── input: keyboard / mouse / buttons ────────────────────────────── */
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'KeyW') {
      e.preventDefault();
      action();
    } else if (e.code === 'KeyR') {
      if (state === 'dead') restart();
      else if (state === 'menu') startGame();
    } else if (e.code === 'Enter' && state === 'menu') {
      startGame();
    }
  });
  canvas.addEventListener('pointerdown', () => action());
  ui.play.addEventListener('click', () => { AudioFX.ensure(); startGame(); });
  ui.restart.addEventListener('click', () => restart());
  window.addEventListener('mousemove', (e) => {
    mouseNX = (e.clientX / window.innerWidth - 0.5) * 2;
  });
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  /* ── hand tracking: WebSocket from the Python backend ─────────────── */
  const HAND_TEXT = {
    none: 'show your hand to the camera ✋',
    ok: 'hand ready — raise index finger ☝️',
    point: 'JUMP!',
  };
  function setCamDot(cls) {
    ui.camDot.className = cls;
    ui.card.classList.remove('ok', 'point');
    if (cls === 'ok') ui.card.classList.add('ok');
    if (cls === 'point') ui.card.classList.add('point');
  }
  function setCamText(t) { ui.camText.textContent = t; }

  ui.cam.addEventListener('error', () => {
    setCamText('camera feed unavailable — keyboard only');
    setCamDot('none');
    ui.cam.style.opacity = '0.35';
  });

  let ws = null;
  let lastWsJump = 0;
  function connectWS() {
    try {
      ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws'
      );
    } catch (e) {
      setTimeout(connectWS, 2500);
      return;
    }
    ws.onopen = () => { setCamText('hand tracking live'); ui.cam.style.opacity = '1'; };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === 'jump') {
        const now = performance.now();
        if (now - lastWsJump > 250) {   // debounce
          lastWsJump = now;
          action();
        }
      } else if (m.type === 'state' && m.hand) {
        const h = m.hand;
        if (h.pointing) { setCamDot('point'); }
        else if (h.present) { setCamDot('ok'); }
        else { setCamDot('none'); }
        setCamText(HAND_TEXT[h.pointing ? 'point' : h.present ? 'ok' : 'none']);
      } else if (m.type === 'status') {
        flashBanner(m.msg, 4500);
      }
    };
    ws.onclose = () => {
      setCamText('server offline — keyboard only');
      setCamDot('none');
      setTimeout(connectWS, 2000);
    };
  }
  connectWS();
})();
