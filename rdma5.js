/* ============================================================================
 * rdma5.js — 05 / 3D 双节点 RDMA 硬件演示器（v2 重构）
 *
 * 一级场景：Server A（请求发起端） / Server B（远端内存节点）两台 3D 服务器 + RDMA 网络
 *           —— RDMA WRITE / RDMA READ（请求→数据两段） / 并发竞争（TX·RX 排队）
 * 二级场景：点击任一 RNIC → 3D 网卡内部功能区域（7 大逻辑模块 + 网络接口）
 *           —— [内部结构] [RDMA WRITE] [RDMA READ]，模块接力点亮 + 数据块流动
 *
 * 说明：模块位置为「通用 RDMA RNIC 逻辑功能架构」的可视化布局，不代表真实芯片物理
 *       布局；并发竞争使用可配置教学参数，不接入 E1 实验数据。
 * 接入方式：index.html 的 #rdma5-view + window.__RDMA5__（render / hide / snap）。
 * ========================================================================== */
(function () {
  'use strict';
  if (!window.THREE) return;
  var T = window.THREE;
  var root = document.getElementById('rdma5-view');
  if (!root) return;
  var SVGNS = 'http://www.w3.org/2000/svg';
  var MONO = 'Consolas, "Segoe UI", Arial, sans-serif';

  /* ============================================================
   * 0. 颜色规范（硬件工作状态）
   * ============================================================ */
  var COL = {
    cpu: 0x4f9dff,     // 蓝：CPU 控制与任务提交
    pcie: 0x2ee6ee,    // 青：PCIe 数据传输
    rnic: 0xa77bff,    // 紫：RNIC 内部处理
    dma: 0xff9a3c,     // 橙：DMA 内存访问
    net: 0x35e08d,     // 绿：网络数据传输
    queue: 0xffd23f,   // 黄：队列等待 / 资源竞争
    done: 0xffffff,    // 白：操作完成
    kv: 0xffb265,
    red: 0xff5a5a
  };
  var CSSHEX = {
    cpu: '#5aa9ff', pcie: '#3fe3ec', rnic: '#b08cff', dma: '#ffa64d',
    net: '#45e695', queue: '#ffd84a', done: '#ffffff', req: '#5aa9ff'
  };

  /* ============================================================
   * 1. 运行时状态
   * ============================================================ */
  var renderer, scene, camera, controls, clock;
  var raf = 0, ready = false, active = false, W = 1, H = 1, time = 0;
  var view = 'world';
  var world = { mode: 'idle', step: 0, t: 0, playing: false };
  var nic = { mode: 'struct', step: 0, t: 0, playing: false, side: 'A', exploded: true, sel: null };
  var cam = { tween: null };
  var gfx = {};
  var servers = {};
  var paths = {};         // 路径 {name:{curve, tube, baseOp, baseCol}}
  var wFlows = [];        // 当前步骤的世界级数据流
  var lFlows = [];        // 当前步骤的网卡内部数据流
  var worldPick = [];
  var labPick = [];
  var HL = null;
  var ray = new T.Raycaster(), ndc = new T.Vector2();
  var pointer = { x: 0, y: 0, inside: false };
  var hoverTick = 0;
  var conc = null;
  var _v = new T.Vector3();

  /* 视角（世界） */
  var VIEWS = {
    overview: { p: [2.5, 11.8, 41.5], t: [2.5, 2.7, 0.6] },
    A: { p: [-23.8, 10.2, 18.5], t: [-15.2, 2.5, 0.6] },
    B: { p: [24.2, 10.2, 18.5], t: [15.2, 2.5, 0.6] },
    net: { p: [0.5, 12.5, 29], t: [0.5, 7.2, 0.4] }
  };
  /* 视角（网卡内部实验室） */
  var LABVIEWS = {
    all: { p: [3.8, 13.0, 20.3], t: [2.2, 1.05, 0.2] },
    straight: { p: [2.6, 23.5, 14.5], t: [2.0, 0.55, 0.2] }
  };

  /* ============================================================
   * 2. 通用三维构建工具
   * ============================================================ */
  function mat(color, o) {
    o = o || {};
    return new T.MeshStandardMaterial({
      color: color,
      metalness: o.metalness === undefined ? 0.18 : o.metalness,
      roughness: o.roughness === undefined ? 0.72 : o.roughness,
      emissive: o.emissive === undefined ? 0x000000 : o.emissive,
      emissiveIntensity: o.ei === undefined ? 1 : o.ei,
      transparent: !!o.opacity,
      opacity: o.opacity === undefined ? 1 : o.opacity,
      side: o.side || T.FrontSide
    });
  }
  function box(w, h, d, material, x, y, z) {
    var g = new T.Mesh(new T.BoxGeometry(w, h, d), material);
    g.position.set(x || 0, y || 0, z || 0);
    return g;
  }
  function edges(w, h, d, color, opacity) {
    return new T.LineSegments(
      new T.EdgesGeometry(new T.BoxGeometry(w, h, d)),
      new T.LineBasicMaterial({ color: color, transparent: true, opacity: opacity === undefined ? 0.5 : opacity })
    );
  }
  function edgesOf(mesh, color, opacity) {
    var l = new T.LineSegments(
      new T.EdgesGeometry(mesh.geometry),
      new T.LineBasicMaterial({ color: color, transparent: true, opacity: opacity === undefined ? 0.5 : opacity })
    );
    mesh.add(l);
    return l;
  }

  var _glowTex = null;
  function glowTex() {
    if (_glowTex) return _glowTex;
    var s = 128, c = document.createElement('canvas');
    c.width = c.height = s;
    var g = c.getContext('2d');
    var grd = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.25, 'rgba(255,255,255,.55)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
    _glowTex = new T.CanvasTexture(c);
    return _glowTex;
  }
  function glow(color, size, opacity) {
    var sp = new T.Sprite(new T.SpriteMaterial({
      map: glowTex(), color: color, transparent: true, opacity: opacity === undefined ? 0.7 : opacity,
      blending: T.AdditiveBlending, depthWrite: false
    }));
    sp.scale.set(size, size, 1);
    return sp;
  }

  function tube(points, color, radius, opacity, seg) {
    var curve = new T.CatmullRomCurve3(points.map(function (p) {
      return p.isVector3 ? p.clone() : new T.Vector3(p[0], p[1], p[2]);
    }), false, 'catmullrom', 0.35);
    var mesh = new T.Mesh(
      new T.TubeGeometry(curve, seg || 80, radius || 0.07, 7, false),
      new T.MeshBasicMaterial({
        color: color, transparent: true, opacity: opacity === undefined ? 0.4 : opacity,
        blending: T.AdditiveBlending, depthWrite: false
      })
    );
    mesh.renderOrder = 3;
    return { curve: curve, mesh: mesh };
  }

  /* 3D 数据块 / 报文 / 信号珠 */
  function makeBit(kind, colorKey) {
    var c = COL[colorKey] === undefined ? colorKey : COL[colorKey];
    var g = new T.Group();
    var geo = kind === 'packet' ? new T.BoxGeometry(0.44, 0.14, 0.2)
      : (kind === 'bead' ? new T.SphereGeometry(0.11, 10, 8) : new T.BoxGeometry(0.27, 0.2, 0.27));
    var m = new T.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1.12, roughness: 0.42, metalness: 0.15 });
    var core = new T.Mesh(geo, m);
    g.add(core);
    if (kind !== 'bead') {
      var e = new T.LineSegments(new T.EdgesGeometry(geo),
        new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 }));
      core.add(e);
    }
    var gl = glow(c, kind === 'packet' ? 0.9 : (kind === 'bead' ? 0.58 : 1.0), 0.78);
    g.add(gl);
    g.visible = false;
    g.userData.bit = { core: m, glow: gl.material };
    return g;
  }
  function tintBit(g, colorKey) {
    var c = COL[colorKey] === undefined ? colorKey : COL[colorKey];
    var b = g.userData.bit;
    if (!b) return;
    b.core.color.setHex(c); b.core.emissive.setHex(c);
    b.glow.color.setHex(c);
  }

  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }
  /* 画布文字牌（贴片），带 data.noHL 防止被点亮逻辑染色 */
  function drawPlate(mesh, text, color, o) {
    o = o || mesh.userData.plateOpt || {};
    var d = mesh.userData.plateData;
    var g = d.ctx, cw = d.cw, ch = d.ch;
    g.clearRect(0, 0, cw, ch);
    if (o.bg) { g.fillStyle = o.bg; roundRect(g, 4, 4, cw - 8, ch - 8, 20); g.fill(); }
    if (o.border) { g.strokeStyle = o.border; g.lineWidth = 5; roundRect(g, 6, 6, cw - 12, ch - 12, 20); g.stroke(); }
    var fs = o.fs || Math.round(ch * 0.56);
    g.font = '700 ' + fs + 'px ' + MONO;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = color;
    g.fillText(text, cw / 2, ch / 2 + fs * 0.04, cw - 30);
    d.tex.needsUpdate = true;
  }
  function textPlate(text, color, w, h, o) {
    o = o || {};
    var cw = 1024, ch = Math.max(72, Math.round(1024 * h / w));
    var cv = document.createElement('canvas');
    cv.width = cw; cv.height = ch;
    var ctx = cv.getContext('2d');
    var tex = new T.CanvasTexture(cv);
    tex.minFilter = T.LinearFilter; tex.magFilter = T.LinearFilter;
    var material = new T.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: o.double ? T.DoubleSide : T.FrontSide });
    var mesh = new T.Mesh(new T.PlaneGeometry(w, h), material);
    mesh.userData.noHL = true;
    mesh.userData.plateData = { ctx: ctx, cw: cw, ch: ch, tex: tex };
    mesh.userData.plateOpt = o;
    drawPlate(mesh, text, color, o);
    return mesh;
  }
  function setPlateText(mesh, text, color) { drawPlate(mesh, text, color); }

  /* ============================================================
   * 3. 点亮系统（高亮注册表）
   *    world：A.cpu / B.dimm … ；lab：pcie / qm / qm.sq / lk:dma-te …
   * ============================================================ */
  HL = {
    nodes: {},
    reg: function (key, obj, o) {
      o = o || {};
      var n = this.nodes[key];
      if (!n) n = this.nodes[key] = { k: 0, on: false, col: 0xffffff, tmp: new T.Color(), mats: [], edges: [], sprites: [], _off: true };
      if (obj) {
        obj.traverse(function (ch) {
          if (ch.userData && ch.userData.noHL) return;
          if (ch.isSprite) {
            if (ch.userData.hlGlow) n.sprites.push({ m: ch.material, boost: o.glowBoost === undefined ? 0.6 : o.glowBoost });
            return;
          }
          var mm = ch.material;
          if (!mm) return;
          if (mm.isMeshStandardMaterial) {
            n.mats.push({ m: mm, baseEI: mm.emissiveIntensity, base: mm.emissive.clone(), boost: o.boost === undefined ? 2.5 : o.boost });
          } else if (mm.isMeshBasicMaterial || mm.isLineBasicMaterial) {
            if (o.trackBasic === false) return;
            n.edges.push({ m: mm, base: mm.color.clone(), baseOp: mm.opacity, boost: o.opBoost === undefined ? 0.55 : o.opBoost });
          }
        });
      }
      return n;
    },
    on: function (key, hex) {
      var n = this.nodes[key];
      if (!n) return;
      n.on = true; n.col = hex;
    },
    off: function (key) { var n = this.nodes[key]; if (n) n.on = false; },
    offPrefix: function (prefix) {
      for (var k in this.nodes) if (k.indexOf(prefix) === 0) this.nodes[k].on = false;
    },
    only: function (list) {
      var map = {};
      list.forEach(function (it) { map[it[0]] = it[1]; });
      for (var k in this.nodes) {
        var n = this.nodes[k];
        if (map[k] !== undefined) { n.on = true; n.col = map[k]; } else n.on = false;
      }
    },
    anim: function (dt, pulse) {
      for (var key in this.nodes) {
        var n = this.nodes[key];
        var tgt = n.on ? 1 : 0;
        var d = tgt - n.k;
        if (Math.abs(d) < 0.0005) n.k = tgt; else n.k += d * Math.min(1, dt * 8.5);
        if (n.k === 0 && tgt === 0) { if (n._off) continue; n._off = true; } else n._off = false;
        n.tmp.setHex(n.col);
        var i, k;
        for (i = 0; i < n.mats.length; i++) {
          k = n.mats[i];
          k.m.emissive.copy(k.base).lerp(n.tmp, n.k);
          k.m.emissiveIntensity = k.baseEI * (1 - n.k) + n.k * k.boost * pulse;
        }
        for (i = 0; i < n.edges.length; i++) {
          k = n.edges[i];
          k.m.color.copy(k.base).lerp(n.tmp, n.k);
          k.m.opacity = Math.min(1, k.baseOp + n.k * k.boost);
        }
        for (i = 0; i < n.sprites.length; i++) {
          k = n.sprites[i];
          k.m.color.copy(n.tmp);
          k.m.opacity = n.k * k.boost * pulse;
        }
      }
    }
  };

  /* ============================================================
   * 4. 场景环境
   * ============================================================ */
  function buildEnv() {
    scene = new T.Scene();
    scene.background = new T.Color(0x04080d);
    scene.fog = new T.FogExp2(0x03060a, 0.0015);

    camera = new T.PerspectiveCamera(40, W / H, 0.3, 700);
    camera.position.set(VIEWS.overview.p[0], VIEWS.overview.p[1], VIEWS.overview.p[2]);

    renderer = new T.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(W, H, false);
    if ('outputEncoding' in renderer && T.LinearEncoding != null) renderer.outputEncoding = T.LinearEncoding;
    renderer.toneMapping = T.NoToneMapping;
    root.querySelector('#r5-canvas').appendChild(renderer.domElement);
    clock = new T.Clock();

    scene.add(new T.HemisphereLight(0x9fc3d8, 0x05090d, 0.62));
    var d1 = new T.DirectionalLight(0xffffff, 1.0);
    d1.position.set(24, 46, 36);
    scene.add(d1);
    var d2 = new T.DirectionalLight(0x86b6d8, 0.5);
    d2.position.set(-32, 22, -18);
    scene.add(d2);
    var d3 = new T.DirectionalLight(0x4f9dff, 0.14);
    d3.position.set(0, -10, 12);
    scene.add(d3);

    gfx.worldGroup = new T.Group();
    gfx.labGroup = new T.Group();
    gfx.labGroup.visible = false;
    scene.add(gfx.worldGroup, gfx.labGroup);

    /* ---- 世界地面 ---- */
    var floor = new T.Mesh(new T.PlaneGeometry(240, 160), mat(0x02050a, { metalness: 0, roughness: 1 }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.03;
    gfx.worldGroup.add(floor);

    var grid = new T.GridHelper(220, 55, 0x1f4a5e, 0x102632);
    grid.material.transparent = true;
    grid.material.opacity = 0.22;
    gfx.worldGroup.add(grid);

    [[-15.6, 0x2ee6ee], [15.6, 0x8a7bff]].forEach(function (it) {
      var ring = new T.Mesh(new T.RingGeometry(5.8, 7.4, 72),
        new T.MeshBasicMaterial({ color: it[1], transparent: true, opacity: 0.09, side: T.DoubleSide, blending: T.AdditiveBlending, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(it[0], 0.015, 0.4);
      gfx.worldGroup.add(ring);
    });

    gfx.wFlow = new T.Group();
    gfx.worldGroup.add(gfx.wFlow);

    /* ---- 网卡内部场景：底座 + 网格 ---- */
    gfx.labFlow = new T.Group();
    gfx.labGroup.add(gfx.labFlow);
    var labFloor = new T.Mesh(new T.PlaneGeometry(90, 64), mat(0x03070c, { metalness: 0, roughness: 1 }));
    labFloor.rotation.x = -Math.PI / 2;
    labFloor.position.y = -0.7;
    gfx.labGroup.add(labFloor);
    var grid2 = new T.GridHelper(80, 40, 0x17414e, 0x0c222c);
    grid2.material.transparent = true;
    grid2.material.opacity = 0.18;
    grid2.position.y = -0.68;
    gfx.labGroup.add(grid2);
  }

  /* ============================================================
   * 5. 一级场景：两台 3D 服务器
   * ============================================================ */
  var SW = 17.4, SH = 4.7, SD = 9.8;

  function buildServer(id, side, ox) {
    var g = new T.Group();
    g.position.set(ox, 0, 0);
    gfx.worldGroup.add(g);
    var S = { id: id, side: side, group: g, parts: {}, anc: {} };
    function X(x) { return x * side; }

    /* ---- 底座 / 机箱骨架（只留边线、立柱、横梁，内部不被壳糊住）---- */
    g.add(box(SW + 2.4, 0.5, SD + 2.2, mat(0x0b161d, { metalness: 0.3, roughness: 0.85 }), 0, -0.25, 0));
    var ed0 = edges(SW + 2.4, 0.5, SD + 2.2, 0x2c5b6b, 0.4); ed0.position.y = -0.25; g.add(ed0);

    var ed = edges(SW, SH, SD, 0x6fa6ba, 0.36); ed.position.y = SH / 2; g.add(ed);
    var edTop = edges(SW, 0.08, SD, 0x5f97ad, 0.4); edTop.position.y = SH; g.add(edTop);
    g.add(box(SW - 0.2, 0.1, 0.16, mat(0x35596a, { metalness: 0.7, roughness: 0.4 }), 0, SH, 0));
    [[-1, -1], [-1, 1], [1, -1], [1, 1]].forEach(function (s) {
      g.add(box(0.22, SH, 0.22, mat(0x527d8c, { metalness: 0.85, roughness: 0.32 }), s[0] * (SW / 2 - 0.12), SH / 2, s[1] * (SD / 2 - 0.12)));
    });
    [-1, 1].forEach(function (sz) {
      [0.36, SH - 0.1].forEach(function (yy) {
        g.add(box(SW, 0.14, 0.14, mat(0x335a69, { metalness: 0.7, roughness: 0.42 }), 0, yy, sz * SD / 2));
      });
    });

    /* ---- 主板 ---- */
    g.add(box(SW - 0.3, 0.16, SD - 0.3, mat(0x101f27, { metalness: 0.5, roughness: 0.72 }), 0, 0.08, 0));
    g.add(box(SW - 0.9, 0.1, SD - 1.0, mat(0x0d2a30, { metalness: 0.35, roughness: 0.78 }), 0, 0.21, 0));
    for (var t = 0; t < 6; t++) {
      g.add(box(SW - 2.6, 0.02, 0.05, mat(0x1c535c, { emissive: 0x0b3138, ei: 0.6 }), 0, 0.27, -3.3 + t * 1.32));
    }

    function reg(key, obj, o) {
      HL.reg(id + '.' + key, obj, o);
      if (obj) {
        obj.traverse(function (ch) {
          if (ch.isMesh) ch.userData.pick = { t: 'srv', s: id };
        });
        worldPick.push(obj);
      }
    }
    function addGlow(key, size, hex, parent, x, y, z) {
      var sp = glow(hex, size, 0);
      sp.position.set(x, y, z);
      parent.add(sp);
      var n = HL.nodes[id + '.' + key];
      if (n) n.sprites.push({ m: sp.material, boost: 0.38 });
    }

    /* ---- GPU ×2（左侧，KV Cache 的研究背景器件）---- */
    var gpuZ = [-2.5, 0.55];
    gpuZ.forEach(function (gz, gi) {
      var gg = new T.Group();
      gg.position.set(X(-3.45), 0, gz);
      g.add(gg);
      var pcb = box(5.3, 0.16, 2.3, mat(0x17332f, { metalness: 0.12, roughness: 0.85 }), 0, 0.4, 0);
      gg.add(pcb);
      edgesOf(pcb, 0x3d6b78, 0.42);
      var die = box(1.65, 0.26, 1.5, mat(0x1f544b, { metalness: 0.25, roughness: 0.35, emissive: 0x1a6a5c, ei: 0.35 }), 0, 0.6, 0);
      gg.add(die);
      edgesOf(die, 0x86d8c8, 0.55);
      [-1.0, 1.0].forEach(function (dz) {
        [-1.5, 0, 1.5].forEach(function (dx) {
          gg.add(box(0.7, 0.32, 0.7, mat(0x203a44, { metalness: 0.15, roughness: 0.6, emissive: 0x0c2f3a, ei: 0.3 }), dx, 0.62, dz));
          gg.add(box(0.72, 0.05, 0.72, mat(0x6f6340, { metalness: 0.4, roughness: 0.45, emissive: 0x241d08, ei: 0.25 }), dx, 0.8, dz));
        });
      });
      gg.add(box(0.6, 0.2, 0.9, mat(0x0c2029, { metalness: 0.4 }), 2.3, 0.44, 0));
      reg('gpu', gg);
    });

    /* ---- CPU ×2（中部，蓝色：控制与任务提交）---- */
    var cpuZ = [-2.35, 1.15];
    cpuZ.forEach(function (cz) {
      var cg = new T.Group();
      cg.position.set(X(1.75), 0, cz);
      g.add(cg);
      cg.add(box(2.9, 0.14, 2.9, mat(0x1d3843, { metalness: 0.25, roughness: 0.6 }), 0, 0.34, 0));
      cg.add(box(0.2, 0.18, 2.9, mat(0x152b34, { metalness: 0.5 }), 1.4, 0.34, 0));
      var hs = box(2.5, 0.9, 2.5, mat(0x48626f, { metalness: 0.4, roughness: 0.5, emissive: 0x0c2238, ei: 0.3 }), 0, 0.9, 0);
      cg.add(hs);
      edgesOf(hs, 0xa9c8d6, 0.4);
      for (var f = 0; f < 5; f++) {
        cg.add(box(2.42, 0.82, 0.1, mat(0x5f7c8a, { metalness: 0.42, roughness: 0.48 }), 0, 0.9, -0.95 + f * 0.475));
      }
      reg('cpu', cg, { boost: 1.45 });
    });
    addGlow('cpu', 4.6, COL.cpu, g, X(1.75), 1.9, 0.2);

    /* ---- DRAM ×8（右中，橙色：DMA 访问的主机内存）---- */
    var dramG = new T.Group();
    g.add(dramG);
    for (var i = 0; i < 8; i++) {
      var dz2 = -3.15 + i * 0.9;
      var d = box(0.14, 1.85, 0.76, mat(0x18343f, { metalness: 0.12, roughness: 0.7, emissive: 0x0b2830, ei: 0.35 }), X(5.3), 1.2, dz2);
      dramG.add(d);
      edgesOf(d, 0x5d93a4, 0.35);
      dramG.add(box(0.2, 0.5, 0.6, mat(0x0f1c22, { metalness: 0.3, roughness: 0.8 }), X(5.3), 1.25, dz2));
      var led = box(0.19, 0.07, 0.7, mat(0x14343d, { emissive: COL.dma, ei: 0.25 }), X(5.3), 2.16, dz2);
      dramG.add(led);
    }
    dramG.add(box(0.66, 0.18, 7.6, mat(0x122229, { metalness: 0.4 }), X(5.3), 0.31, 0));
    reg('dram', dramG, { boost: 1.15 });
    addGlow('dram', 4.4, COL.dma, g, X(5.3), 2.35, 0.2);

    /* ---- PCIe 交换芯片 + 青色 PCIe 通道 ---- */
    var pcieG = new T.Group();
    g.add(pcieG);
    var sw = box(1.25, 0.48, 1.25, mat(0x1c3f4a, { metalness: 0.75, roughness: 0.32, emissive: 0x0d3640, ei: 0.3 }), X(4.05), 0.57, 0.9);
    pcieG.add(sw);
    edgesOf(sw, 0x86d8e4, 0.6);
    for (var k = 0; k < 4; k++) {
      var lane = box(1.2, 0.045, 0.07, mat(0x1a4d56, { metalness: 0.4, roughness: 0.4, emissive: COL.pcie, ei: 0.35 }), X(5.32), 0.37, 0.62 + k * 0.19);
      pcieG.add(lane);
    }
    pcieG.add(box(0.42, 0.045, 0.72, mat(0x1a4d56, { metalness: 0.4, roughness: 0.4, emissive: COL.pcie, ei: 0.35 }), X(3.38), 0.37, 1.0));
    reg('pcie', pcieG, { boost: 1.5, glowBoost: 0.55 });
    addGlow('pcie', 3.0, COL.pcie, g, X(4.6), 1.05, 0.85);

    /* ---- RNIC：抬起的网卡 PCB（顶部朝上、正面向观察者，芯片可见）---- */
    var nicG = new T.Group();
    nicG.position.set(X(7.15), 1.5, 0.6);
    nicG.rotation.y = 0.55 * side;
    g.add(nicG);
    // 插槽 / 转接支架
    g.add(box(2.1, 0.2, 0.5, mat(0x17343e, { metalness: 0.6, roughness: 0.4 }), X(6.55), 0.32, 0.3));
    g.add(box(1.9, 0.1, 0.34, mat(0x8a7b4a, { metalness: 0.6, roughness: 0.4 }), X(6.55), 0.4, 0.3));

    var cardMat = mat(0x123640, { metalness: 0.35, roughness: 0.46, emissive: 0x0a2830, ei: 0.3 });
    var card = box(2.9, 2.05, 0.2, cardMat, 0, 0, 0);
    nicG.add(card);
    edgesOf(card, 0x7fe0f0, 0.65);
    reg('nic', card, { boost: 1.2, glowBoost: 0.55 });
    // 点网卡本体 / 芯片 / 端口都算「进网卡内部」
    card.userData.pick = { t: 'nic', s: id };
    addGlow('nic', 3.6, COL.rnic, nicG, 0, 0.85, 0.4);

    // 金手指
    var finger = box(2.3, 0.14, 0.26, mat(0x9a8444, { metalness: 0.55, roughness: 0.4, emissive: 0x2a2208, ei: 0.35 }), 0, -1.07, 0);
    nicG.add(finger);
    finger.userData.pick = { t: 'nic', s: id };
    worldPick.push(finger);
    for (var fg = 0; fg < 9; fg++) {
      nicG.add(box(0.12, 0.1, 0.28, mat(0xc2a854, { metalness: 0.6, roughness: 0.35 }), -1.0 + fg * 0.25, -1.14, 0));
    }

    function chip(key, w, h, lx, ly, base, edgeCol, o) {
      var c = box(w, h, 0.13, mat(base, { metalness: 0.35, roughness: 0.4, emissive: o && o.emi || 0x000000, ei: 0.3 }), lx, ly, 0.13);
      nicG.add(c);
      edgesOf(c, edgeCol, 0.72);
      reg(key, c, o);
      c.userData.pick = { t: 'nic', s: id };
      return c;
    }
    chip('queue', 0.62, 0.38, -0.8, 0.52, 0x2a2a52, 0xc7b6fa, { boost: 1.3 });
    chip('mp', 0.62, 0.34, -0.8, 0.02, 0x21304f, 0xb9d2ff, { boost: 1.3 });
    chip('dma', 0.64, 0.62, -0.06, 0.36, 0x4a331d, 0xffc181, { boost: 1.35 });
    chip('te', 0.86, 0.3, -0.06, -0.36, 0x2a2a52, 0xc7b6fa, { boost: 1.3 });
    chip('tx', 0.5, 0.32, 0.76, 0.56, 0x2a2a52, 0xc7b6fa, { boost: 1.35 });
    chip('rx', 0.5, 0.32, 0.76, 0.14, 0x1f3548, 0x9fd8ff, { boost: 1.35 });
    chip('cq', 0.5, 0.2, 0.76, -0.3, 0x2a3440, 0xdfeaf2, { boost: 1.35 });
    addGlow('dma', 1.7, COL.dma, nicG, -0.06, 0.36, 0.35);
    addGlow('tx', 1.4, COL.rnic, nicG, 0.76, 0.56, 0.35);
    addGlow('rx', 1.4, COL.net, nicG, 0.76, 0.14, 0.35);
    addGlow('queue', 1.5, COL.queue, nicG, -0.8, 0.52, 0.35);
    addGlow('cq', 1.2, COL.done, nicG, 0.76, -0.3, 0.35);

    // 网络端口（QSFP 光笼，朝网络一侧）
    var portG = new T.Group();
    portG.position.set(1.56 * side, 0.05, 0.02);
    nicG.add(portG);
    var cage = box(0.64, 0.56, 0.6, mat(0x3f6472, { metalness: 0.9, roughness: 0.28, emissive: 0x0c3038, ei: 0.25 }), 0, 0, 0);
    portG.add(cage);
    edgesOf(cage, 0xa8dbe8, 0.6);
    portG.add(box(0.08, 0.42, 0.46, mat(0x081116, { metalness: 0.4 }), 0.31 * side, 0, 0));
    var portLed = box(0.1, 0.08, 0.08, mat(0x0d2028, { emissive: COL.net, ei: 0.3 }), 0.2 * side, 0.31, 0.2);
    portG.add(portLed);
    reg('port', portG, { boost: 1.5 });
    portG.traverse(function (ch) { if (ch.userData.pick) ch.userData.pick = { t: 'nic', s: id }; });
    addGlow('port', 1.5, COL.net, portG, 0, 0.2, 0.45);

    /* ---- 风扇 / 电源（装饰）---- */
    [-2.4, 2.4].forEach(function (fz) {
      var fan = new T.Mesh(new T.CylinderGeometry(0.9, 0.9, 0.22, 20, 1, true),
        mat(0x142c36, { metalness: 0.6, roughness: 0.55, side: T.DoubleSide }));
      fan.rotation.z = Math.PI / 2;
      fan.position.set(X(-7.75), 2.9, fz);
      g.add(fan);
      for (var b = 0; b < 5; b++) {
        var blade = box(0.8, 0.05, 0.22, mat(0x22424d, { metalness: 0.6 }), X(-7.9), 2.9, fz);
        blade.rotation.x = b * Math.PI / 5;
        g.add(blade);
      }
    });
    g.add(box(2.3, 0.85, 2.2, mat(0x182d36, { metalness: 0.55, roughness: 0.6 }), X(-6.5), 0.7, 3.6));

    /* ---- 服务器地面铭牌 ---- */
    var p1 = textPlate(id === 'A' ? 'SERVER A · REQUESTER' : 'SERVER B · REMOTE MEMORY', '#c8ecf4', 9.4, 0.46, { fs: 92 });
    p1.position.set(X(0), 0.44, SD / 2 + 0.74);
    g.add(p1);
    var p2 = textPlate(id === 'A' ? '请求发起端 · 本地 KV 源（DRAM）' : '远端内存节点 · 被写入 / 被读取的 DRAM', '#7fa9ba', 9.4, 0.22, { fs: 46 });
    p2.position.set(X(0), 0.12, SD / 2 + 0.74);
    g.add(p2);

    /* ---- 锚点（本地 → 世界）---- */
    function lw(lx, ly, lz) { return g.localToWorld(new T.Vector3(X(lx), ly, lz)); }
    function cardA(lx, ly, lz) { return function () { return nicG.localToWorld(new T.Vector3(lx, ly, lz)); }; }
    S.anc = {
      gpu: function () { return lw(-3.45, 1.0, -0.2); },
      cpu: function () { return lw(1.75, 1.95, -0.4); },
      dram: function () { return lw(5.3, 2.35, 0.2); },
      pcie: function () { return lw(4.05, 1.05, 0.9); },
      nic: cardA(0, 1.0, 0.3),
      queue: cardA(-0.8, 0.62, 0.3),
      mp: cardA(-0.8, 0.12, 0.3),
      dma: cardA(-0.06, 0.46, 0.32),
      te: cardA(-0.06, -0.26, 0.3),
      tx: cardA(0.76, 0.66, 0.3),
      rx: cardA(0.76, 0.24, 0.3),
      cq: cardA(0.76, -0.2, 0.3),
      port: function () { return portG.localToWorld(new T.Vector3(0.15 * side, 0.15, 0.1)); },
      top: function () { return lw(0, SH + 1.0, 0); }
    };

    g.updateMatrixWorld(true);
    return S;
  }

  /* ---- 网络交换机（RDMA Fabric 的一跳）---- */
  function buildSwitch() {
    var g = new T.Group();
    g.position.set(0, 9.35, 0.6);
    gfx.worldGroup.add(g);
    var body = box(3.2, 0.8, 2.2, mat(0x10232c, { metalness: 0.7, roughness: 0.35, emissive: 0x082028, ei: 0.4 }), 0, 0, 0);
    g.add(body);
    edgesOf(body, 0x76b0e0, 0.55);
    for (var i = 0; i < 10; i++) {
      var p = box(0.2, 0.08, 0.06, mat(0x0d1c24, { emissive: COL.net, ei: 0.25 }), -1.35 + i * 0.3, 0.18, 1.12);
      g.add(p);
    }
    var plate = textPlate('RDMA FABRIC · LEAF', '#9fd8e8', 2.7, 0.32, { bg: 'rgba(4,10,15,0.72)' });
    plate.position.set(0, -0.14, 1.13);
    g.add(plate);
    gfx.switch = g;
    HL.reg('net.sw', g, { boost: 1.5, opBoost: 0.6 });
  }

  /* ============================================================
   * 6. 世界路径与数据流
   * ============================================================ */
  function addPath(name, pts, radius, opacity) {
    var t = tube(pts, 0x3c7186, radius || 0.06, opacity === undefined ? 0.14 : opacity, 90);
    gfx.worldGroup.add(t.mesh);
    paths[name] = { curve: t.curve, tube: t, baseOp: opacity === undefined ? 0.14 : opacity, baseCol: 0x3c7186 };
    return t;
  }
  function off(p, dx, dy, dz) { return new T.Vector3(p.x + dx, p.y + dy, p.z + dz); }
  function revPts(pts) { return pts.slice().reverse(); }

  function buildWorldPaths() {
    var A = servers.A, B = servers.B;
    function P(srv, x, y, z) { return srv.group.localToWorld(new T.Vector3(x * srv.side, y, z)); }
    var aDram = P(A, 5.3, 2.05, 0.45), aSw = P(A, 4.05, 0.95, 0.9);
    var bDram = P(B, 5.3, 2.05, 0.45), bSw = P(B, 4.05, 0.95, 0.9);
    var aPort = A.anc.port(), bPort = B.anc.port();
    var aNicDma = A.anc.dma(), aNicRx = A.anc.rx(), aNicTx = A.anc.tx(), aNicQ = A.anc.queue(), aCpu = P(A, 1.75, 1.8, -1.2);
    var bNicDma = B.anc.dma(), bNicRx = B.anc.rx(), bNicTx = B.anc.tx(), bNicQ = B.anc.queue(), bCpu = P(B, 1.75, 1.8, -1.2);
    var aOut = off(aPort, A.side * 2.7, 0.42, 0.25), bOut = off(bPort, B.side * 2.7, 0.42, 0.25);

    /* 本端：CPU ↔ PCIe ↔ RNIC */
    addPath('A.cpu2nic', [aCpu, P(A, 2.7, 1.35, -0.2), aSw, P(A, 5.75, 1.55, 0.95), aNicQ], 0.05, 0.1);
    addPath('A.nic2cpu', revPts([aCpu, P(A, 2.7, 1.35, -0.2), aSw, P(A, 5.75, 1.55, 0.95), aNicQ]), 0.05, 0.1);
    addPath('B.cpu2nic', [bCpu, P(B, 2.7, 1.35, -0.2), bSw, P(B, 5.75, 1.55, 0.95), bNicQ], 0.05, 0.1);

    /* 本端 DRAM ↔ RNIC（DMA 经过 PCIe） */
    addPath('A.dram2nic', [aDram, P(A, 4.9, 1.55, 0.65), aSw, P(A, 5.8, 1.55, 0.95), aNicDma], 0.075, 0.14);
    addPath('A.nic2dram', revPts([aDram, P(A, 4.9, 1.55, 0.65), aSw, P(A, 5.8, 1.55, 0.95), aNicDma]), 0.075, 0.14);
    addPath('B.dram2nic', [bDram, P(B, 4.9, 1.55, 0.65), bSw, P(B, 5.8, 1.55, 0.95), bNicDma], 0.075, 0.14);
    addPath('B.nic2dram', revPts([bDram, P(B, 4.9, 1.55, 0.65), bSw, P(B, 5.8, 1.55, 0.95), bNicDma]), 0.075, 0.14);

    /* RNIC ↔ 网络端口 */
    addPath('A.nic2port', [aNicTx, P(A, 6.45, 2.05, 0.95), aPort, aOut], 0.065, 0.12);
    addPath('A.port2rx', [aOut, aPort, P(A, 6.4, 1.85, 0.8), aNicRx], 0.065, 0.12);
    addPath('B.nic2port', [bNicTx, P(B, 6.45, 2.05, 0.8), bPort, bOut], 0.065, 0.12);
    addPath('B.port2rx', [bOut, bPort, P(B, 6.4, 1.85, 0.6), bNicRx], 0.065, 0.12);
    addPath('B.port2dram', [bOut, bPort, bNicRx, P(B, 6.3, 1.6, 0.7), bSw, P(B, 4.9, 1.55, 0.5), bDram], 0.075, 0.14);
    addPath('A.port2dram', [aOut, aPort, aNicRx, P(A, 6.3, 1.6, 0.9), aSw, P(A, 4.9, 1.55, 0.7), aDram], 0.075, 0.14);

    /* 跨节点网络（经中间 Leaf 交换机） */
    var netPts = [aOut, new T.Vector3(-4.7, 5.3, 1.3), new T.Vector3(-2.5, 9.25, 0.68), new T.Vector3(0, 10.2, 0.64),
      new T.Vector3(2.5, 9.25, 0.66), new T.Vector3(4.6, 4.75, 0.2), bOut];
    addPath('netAB', netPts, 0.085, 0.18);
    addPath('netBA', revPts(netPts), 0.085, 0.18);

    gfx.netMid = new T.Vector3(0, 10.2, 0.64);
    gfx.swMid = new T.Vector3(0, 10.0, 0.6);
  }

  function clearGroup(g) {
    while (g.children.length) {
      var ch = g.children.pop();
      ch.traverse(function (o) {
        if (o.geometry) o.geometry.dispose();
        if (o.material && o.material.dispose) o.material.dispose();
      });
    }
  }

  function buildFlows(defs, parent) {
    clearGroup(parent);
    var list = [];
    (defs || []).forEach(function (d) {
      var p = paths[d.path];
      if (!p) return;
      var g = new T.Group();
      parent.add(g);
      if (d.cycle === undefined) d = { path: d.path, color: d.color, kind: d.kind, n: d.n, scale: d.scale, cycle: true, speed: d.speed || 0.55 };
      var bits = [];
      var n = d.n || 4;
      for (var i = 0; i < n; i++) {
        var b = makeBit(d.kind || 'block', d.color || 'dma');
        g.add(b);
        bits.push(b);
      }
      list.push({ d: d, curve: p.curve, path: p, bits: bits });
    });
    return list;
  }

  function updateFlows(list, elapsed) {
    for (var name in paths) {
      var p0 = paths[name];
      p0.tube.mesh.material.opacity = p0.baseOp;
      p0.tube.mesh.material.color.setHex(p0.baseCol);
    }
    list.forEach(function (f) {
      var d = f.d, n = f.bits.length;
      var op = 0.2;
      for (var i = 0; i < n; i++) {
        var u;
        if (d.cycle) u = (elapsed * d.speed + i / n) % 1;
        else u = ((elapsed - (d.delay || 0)) * d.speed - i * (d.stag === undefined ? 0.14 : d.stag)) / (d.trav || 1.2);
        var b = f.bits[i];
        var vis = u >= 0 && u <= 1;
        b.visible = vis;
        if (!vis) continue;
        if (d.dir === -1) u = 1 - u;
        f.curve.getPointAt(Math.max(0, Math.min(0.999, u)), _v);
        b.position.copy(_v);
        b.rotation.y = time * 1.4 + i * 0.8;
        var pulse = 0.86 + 0.16 * Math.sin(time * 9 + i * 1.7);
        b.scale.setScalar((d.scale || 1) * pulse);
        op = Math.max(op, 0.32 + 0.36 * (0.5 + 0.5 * Math.sin(elapsed * 7)));
      }
      var p = f.path;
      var c = COL[d.glowColor || d.color];
      if (c === undefined) c = COL[d.color] || 0xffffff;
      p.tube.mesh.material.color.setHex(c);
      p.tube.mesh.material.opacity = d.tubeOp === undefined ? op : d.tubeOp;
    });
  }

  /* ============================================================
   * 7. 一级场景：步骤剧本（WRITE / READ）
   * ============================================================ */
  var worldCallouts = [];
  var nicCallouts = [];

  var WRITE_STEPS = [
    {
      name: 'CPU 提交', ph: 'w', dur: 4.0,
      lit: [['A.cpu', COL.cpu]],
      co: [{ name: 'CPU · SUBMIT WR', act: '提交 RDMA WRITE 请求', srv: 'A', part: 'cpu', dx: -84, dy: -96, cls: 'cpu' }],
      flows: [],
      title: 'CPU 提交 WRITE 请求',
      desc: 'CPU 在主机内存的发送队列 SQ 里写入一条 <b>WQE</b>（操作码 RDMA WRITE、本地源地址、远端地址 / RKey、长度）。此刻还没有数据离开服务器。',
      hw: [['cpu', 'CPU']]
    },
    {
      name: 'SQ · Doorbell', ph: 'w', dur: 4.2,
      lit: [['A.queue', COL.queue], ['A.cpu', COL.cpu], ['A.pcie', COL.cpu]],
      co: [{ name: 'SQ · WQE READY', act: 'WQE 入队 · Doorbell 通知 RNIC', srv: 'A', part: 'queue', dx: 26, dy: -126, cls: 'queue' }],
      flows: [{ path: 'A.cpu2nic', color: 'cpu', kind: 'bead', n: 3, speed: 1, trav: 1.5, stag: 0.22 }],
      title: 'WQE 入队，Doorbell 通知 RNIC',
      desc: 'SQ 是主机内存里的环形队列。<b>Doorbell 不是数据通道</b>：CPU 只是写一个寄存器值，蓝色信号珠沿 PCIe 控制路径，告诉 RNIC「队列里多了新任务」。',
      hw: [['queue', 'SQ'], ['cpu', 'Doorbell'], ['pcie', 'PCIe Control']]
    },
    {
      name: 'RNIC 取 WQE', ph: 'w', dur: 4.0,
      lit: [['A.nic', COL.rnic], ['A.queue', COL.rnic], ['A.mp', COL.rnic], ['A.te', COL.rnic], ['A.pcie', COL.pcie]],
      co: [{ name: 'RNIC · FETCH WQE', act: '取回 WQE · 解析操作类型', srv: 'A', part: 'nic', dx: -14, dy: -132, cls: 'rnic' }],
      flows: [{ path: 'A.cpu2nic', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 1.6, stag: 0.32 }],
      title: 'RNIC 取回 WQE',
      desc: 'RNIC 内部的控制与队列管理模块按 Doorbell 指向的位置取回 WQE，由传输引擎解析出「读本地哪段内存、写到远端哪里」。',
      hw: [['rnic', 'RNIC Queue Manager'], ['pcie', 'PCIe']]
    },
    {
      name: 'DMA 读内存', ph: 'w', dur: 4.4,
      lit: [['A.dram', COL.dma], ['A.pcie', COL.pcie], ['A.dma', COL.dma], ['A.nic', COL.rnic]],
      co: [{ name: 'DMA ENGINE', act: 'Reading Source KV · 经 PCIe 读取源端 DRAM', srv: 'A', part: 'dma', dx: -36, dy: -136, cls: 'dma' }],
      flows: [{ path: 'A.dram2nic', color: 'dma', kind: 'block', n: 5, speed: 1, trav: 1.5, stag: 0.16 }],
      title: 'DMA 数据读取',
      desc: 'RNIC 的 <b>DMA Engine</b> 按 WQE 里的本地地址，经 <b>PCIe</b> 从主机 <b>DRAM</b> 直接读取 KV（橙色数据块）——CPU 不参与逐字节拷贝。',
      hw: [['dma', 'DMA Engine'], ['pcie', 'PCIe'], ['dma', 'DRAM']]
    },
    {
      name: 'TX 发送', ph: 'w', dur: 4.2,
      lit: [['A.nic', COL.rnic], ['A.tx', COL.rnic], ['A.port', COL.net]],
      co: [{ name: 'TX · PACKET SCHEDULING', act: '进入发送队列 · 组包后从端口发出', srv: 'A', part: 'tx', dx: 62, dy: -122, cls: 'rnic' }],
      flows: [{ path: 'A.nic2port', color: 'rnic', kind: 'block', n: 4, speed: 1, trav: 1.25, stag: 0.18 }],
      title: 'TX 发送处理',
      desc: '数据进入 <b>TX 队列</b>，调度器拿到发送资源后把数据组织成 RDMA WRITE 报文，再从 <b>Network Port</b> 发出。发送资源被占用时，后面的 Flow 会在这里等待。',
      hw: [['rnic', 'TX Processing'], ['net', 'Network Port']]
    },
    {
      name: '网络传输', ph: 'w', dur: 4.6,
      lit: [['net.sw', COL.net]],
      co: [{ name: 'RDMA NETWORK', act: 'Transfer · 绿色数据包 A → B', anc: function () { return gfx.swMid.clone(); }, dx: 0, dy: -92, cls: 'net' }],
      flows: [{ path: 'netAB', color: 'net', kind: 'packet', n: 7, cycle: true, speed: 0.62 }],
      title: 'RDMA 网络传输',
      desc: '绿色报文沿网络链路从 Server A 的端口出发，经中间交换机转发到 Server B。<b>链路本身不解析 KV</b>，只负责把报文送到对端网卡。',
      hw: [['net', 'RDMA Network'], ['net', 'Leaf Switch']]
    },
    {
      name: 'RX + DMA 写入', ph: 'w', dur: 5.0,
      lit: [['B.port', COL.net], ['B.nic', COL.rnic], ['B.rx', COL.net], ['B.dma', COL.dma], ['B.pcie', COL.pcie], ['B.dram', COL.dma]],
      co: [
        { name: 'RX · RECEIVE', act: '远端网卡接收 · 校验并解析', srv: 'B', part: 'rx', dx: -128, dy: -152, cls: 'net' },
        { name: 'DMA · WRITE MEMORY', act: '写入远端 DRAM', srv: 'B', part: 'dram', dx: 26, dy: -196, cls: 'dma' }
      ],
      flows: [
        { path: 'B.port2rx', color: 'net', kind: 'packet', n: 3, speed: 1, trav: 1.0, stag: 0.16 },
        { path: 'B.port2dram', color: 'dma', kind: 'block', n: 5, speed: 1, trav: 1.7, stag: 0.18, delay: 0.3 }
      ],
      title: '远端 RX 接收 + DMA 写入',
      desc: 'Server B 的网卡 <b>RX</b> 区域收到报文并校验，随后它自己的 <b>DMA Engine</b> 经 PCIe 把数据写入远端 <b>DRAM</b>（橙色块）——这一次由接收端网卡发起内存写。',
      hw: [['net', 'RX Processing'], ['dma', 'DMA Engine'], ['pcie', 'PCIe'], ['dma', 'Remote DRAM']]
    },
    {
      name: 'CQE 完成', ph: 'w', dur: 4.2,
      lit: [['A.cq', COL.done], ['A.queue', COL.done], ['A.nic', COL.done], ['B.dram', COL.done], ['B.nic', COL.done]],
      co: [{ name: 'CQE · COMPLETED', act: 'ACK 回传 · 请求端 CQE 完成', srv: 'A', part: 'cq', dx: 26, dy: -132, cls: 'done' }],
      flows: [{ path: 'netBA', color: 'done', kind: 'packet', n: 3, speed: 1, trav: 2.0, stag: 0.26, scale: 0.8 }],
      title: '完成：CQE',
      desc: '远端写入完成后回传 <b>ACK</b>，请求端 RNIC 在 <b>CQ</b> 里写入一条 CQE（白色点亮）。主机看到 CQE 才知道这一层 KV 真正写入远端内存。',
      hw: [['done', 'CQE'], ['done', 'ACK']]
    }
  ];

  var READ_STEPS = [
    {
      name: 'CPU 提交 READ', ph: 'req', dur: 3.8,
      lit: [['A.cpu', COL.cpu]],
      co: [{ name: 'CPU · SUBMIT READ', act: '提交 RDMA READ 请求', srv: 'A', part: 'cpu', dx: -84, dy: -96, cls: 'cpu' }],
      flows: [],
      title: 'CPU 提交 READ 请求',
      desc: 'CPU 写入一条 READ 的 WQE：远端地址 / RKey、本地目的地址、长度。<b>本地数据还没有动</b>——必须先把读请求发给远端。',
      hw: [['cpu', 'CPU']]
    },
    {
      name: 'SQ · Doorbell', ph: 'req', dur: 4.0,
      lit: [['A.queue', COL.queue], ['A.cpu', COL.cpu], ['A.pcie', COL.cpu]],
      co: [{ name: 'SQ · WQE READY', act: 'READ WQE 入队 · Doorbell 通知 RNIC', srv: 'A', part: 'queue', dx: 26, dy: -126, cls: 'queue' }],
      flows: [{ path: 'A.cpu2nic', color: 'cpu', kind: 'bead', n: 3, speed: 1, trav: 1.5, stag: 0.22 }],
      title: 'WQE 入队，Doorbell 通知',
      desc: '与 WRITE 一样，READ 也走发送队列 SQ：CPU 写好 WQE 后敲门铃，蓝色信号沿 PCIe 控制路径通知 RNIC。',
      hw: [['queue', 'SQ'], ['cpu', 'Doorbell'], ['pcie', 'PCIe Control']]
    },
    {
      name: 'RNIC 构造请求', ph: 'req', dur: 4.0,
      lit: [['A.nic', COL.rnic], ['A.queue', COL.rnic], ['A.mp', COL.rnic], ['A.te', COL.rnic], ['A.pcie', COL.pcie]],
      co: [{ name: 'RNIC · BUILD READ REQ', act: '取 WQE · 校验 LKey · 构造 READ 请求', srv: 'A', part: 'nic', dx: -14, dy: -132, cls: 'rnic' }],
      flows: [{ path: 'A.cpu2nic', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 1.6, stag: 0.32 }],
      title: 'RNIC 构造 READ 请求',
      desc: 'RNIC 取回 WQE，<b>Memory Protection</b> 校验本地 LKey（本端作为数据最终落地的一方，需要本地缓冲区合法），传输引擎把请求组织成报文。',
      hw: [['rnic', 'RNIC Queue Manager'], ['rnic', 'Memory Protection'], ['rnic', 'Transport Engine']]
    },
    {
      name: 'TX 发请求', ph: 'req', dur: 3.8,
      lit: [['A.nic', COL.rnic], ['A.tx', COL.req], ['A.port', COL.req]],
      co: [{ name: 'TX · SEND REQUEST', act: '蓝色 READ 请求小包从 A 发出', srv: 'A', part: 'tx', dx: 62, dy: -122, cls: 'req' }],
      flows: [{ path: 'A.nic2port', color: 'req', kind: 'packet', n: 2, speed: 1, trav: 1.15, stag: 0.26, scale: 0.85 }],
      title: '发出 READ 请求',
      desc: 'READ 请求本身很小（只带地址、RKey、长度），以<b>蓝色小包</b>从 A 的端口发出。这就是 READ 的第一段方向：A → B。',
      hw: [['req', 'TX Processing'], ['req', 'READ Request']]
    },
    {
      name: '网络 · 请求 A→B', ph: 'req', dur: 4.4,
      lit: [['net.sw', COL.req]],
      co: [{ name: 'RDMA NETWORK', act: 'READ Request · 请求包 A → B', anc: function () { return gfx.swMid.clone(); }, dx: 0, dy: -92, cls: 'req' }],
      flows: [{ path: 'netAB', color: 'req', kind: 'packet', n: 3, cycle: true, speed: 0.44, scale: 0.85 }],
      title: '请求包穿越网络',
      desc: '蓝色请求包沿链路向 Server B 转发。注意这一段<b>只有请求，没有 KV 数据</b>；KV 要等远端网卡把内存读出来才会返回。',
      hw: [['req', 'RDMA Network']]
    },
    {
      name: 'RX 校验 RKey', ph: 'req', dur: 4.2,
      lit: [['B.port', COL.req], ['B.nic', COL.rnic], ['B.rx', COL.rnic], ['B.mp', COL.rnic]],
      co: [{ name: 'RX · VALIDATE RKEY', act: '远端 RX 接收请求 · 查 QP · 校验 RKey', srv: 'B', part: 'nic', dx: -18, dy: -136, cls: 'rnic' }],
      flows: [{ path: 'B.port2rx', color: 'req', kind: 'packet', n: 2, speed: 1, trav: 1.0, stag: 0.2, scale: 0.85 }],
      title: '远端 RX 校验 RKey',
      desc: 'B 的网卡 RX 收到请求，按 QPN 找到 QP 上下文，再由 <b>Memory Protection</b> 用请求里的 <b>RKey</b> 检查「这块远端内存是否允许这个请求端读」。通过才会继续。',
      hw: [['rnic', 'RX Processing'], ['rnic', 'Memory Protection'], ['rnic', 'RKey Check']]
    },
    {
      name: '远端 DMA 读', ph: 'data', dur: 4.4,
      lit: [['B.dram', COL.dma], ['B.pcie', COL.pcie], ['B.dma', COL.dma], ['B.nic', COL.rnic]],
      co: [{ name: 'DMA ENGINE', act: 'Reading Remote KV · 读取远端 DRAM', srv: 'B', part: 'dma', dx: -8, dy: -138, cls: 'dma' }],
      flows: [{ path: 'B.dram2nic', color: 'dma', kind: 'block', n: 5, speed: 1, trav: 1.5, stag: 0.16 }],
      title: '远端 DMA 读取 KV',
      desc: '校验通过后，B 的 <b>DMA Engine</b> 经 PCIe 从远端 DRAM 读出 KV（橙色块）。READ 的代价在这里：<b>由远端网卡发起一次内存读</b>。',
      hw: [['dma', 'Remote DMA Engine'], ['pcie', 'PCIe'], ['dma', 'Remote DRAM']]
    },
    {
      name: '远端 TX 发 KV', ph: 'data', dur: 4.0,
      lit: [['B.nic', COL.rnic], ['B.tx', COL.net], ['B.port', COL.net]],
      co: [{ name: 'TX · SEND KV', act: '远端把 KV 组包发回请求端', srv: 'B', part: 'tx', dx: 26, dy: -124, cls: 'net' }],
      flows: [{ path: 'B.nic2port', color: 'net', kind: 'packet', n: 3, speed: 1, trav: 1.2, stag: 0.2 }],
      title: '远端把 KV 发回',
      desc: 'B 的 <b>TX</b> 把读出的 KV 数据组织成响应报文，绿色数据包从 B 的端口发出——方向反转为 B → A。',
      hw: [['net', 'Remote TX Processing'], ['net', 'Network Port']]
    },
    {
      name: '网络 · 数据 B→A', ph: 'data', dur: 4.6,
      lit: [['net.sw', COL.net]],
      co: [{ name: 'RDMA NETWORK', act: 'KV Return · 绿色 KV 数据 B → A', anc: function () { return gfx.swMid.clone(); }, dx: 0, dy: -92, cls: 'net' }],
      flows: [{ path: 'netBA', color: 'net', kind: 'packet', n: 6, cycle: true, speed: 0.62 }],
      title: 'KV 数据穿越网络（返回）',
      desc: '同一张网卡、同一条链路，这次运的是 <b>KV 数据本体</b>。READ 的第二段方向：B → A，与请求包方向相反。',
      hw: [['net', 'RDMA Network']]
    },
    {
      name: '本端 RX + DMA 写入', ph: 'data', dur: 5.0,
      lit: [['A.port', COL.net], ['A.nic', COL.rnic], ['A.rx', COL.rnic], ['A.dma', COL.dma], ['A.pcie', COL.pcie], ['A.dram', COL.dma]],
      co: [
        { name: 'RX · RECEIVE', act: '本端网卡接收 KV 数据', srv: 'A', part: 'rx', dx: -150, dy: -148, cls: 'net' },
        { name: 'DMA · WRITE LOCAL DRAM', act: '写入本端 DRAM', srv: 'A', part: 'dram', dx: -70, dy: -196, cls: 'dma' }
      ],
      flows: [
        { path: 'A.port2rx', color: 'net', kind: 'packet', n: 2, speed: 1, trav: 1.0, stag: 0.16 },
        { path: 'A.nic2dram', color: 'dma', kind: 'block', n: 4, speed: 1, trav: 1.45, stag: 0.2, delay: 0.45 }
      ],
      title: '本端接收并写入 DRAM',
      desc: 'A 的网卡 RX 收到返回的 KV，自己的 <b>DMA Engine</b> 再把它写入本端 DRAM（橙色块）。至此 READ 的数据才真正在请求端可用。',
      hw: [['net', 'RX Processing'], ['dma', 'DMA Engine'], ['dma', 'Local DRAM']]
    },
    {
      name: 'CQE 完成', ph: 'done', dur: 4.0,
      lit: [['A.cq', COL.done], ['A.queue', COL.done], ['A.nic', COL.done], ['A.dram', COL.done]],
      co: [{ name: 'CQE · COMPLETED', act: '写入完成队列 · READ 结束', srv: 'A', part: 'cq', dx: 26, dy: -132, cls: 'done' }],
      flows: [],
      title: '完成：CQE',
      desc: '数据在本端落地后，RNIC 在 <b>CQ</b> 里写入 CQE（白色点亮），主机得知 READ 完成。对比 WRITE：READ 的一次操作有<b>请求 + 数据返回两段方向相反的通信</b>。',
      hw: [['done', 'CQE']]
    }
  ];

  function curSteps() {
    if (world.mode === 'write') return WRITE_STEPS;
    if (world.mode === 'read') return READ_STEPS;
    return null;
  }
  function qs(sel) { return root.querySelector(sel); }

  /* ============================================================
   * 7.1 并发竞争（可配置教学参数 · 非实测）
   * ============================================================ */
  var CONC_CFG = { txService: 1.4, rxService: 1.8, netTime: 1.0, relGap: 0.5, total: 12.6 };

  function concReset() {
    if (conc && conc.group && conc.group.parent) conc.group.parent.remove(conc.group);
    if (conc && conc.group) clearGroup(conc.group);
    var grp = new T.Group();
    gfx.worldGroup.add(grp);
    conc = { t: 0.0001, flows: [], txBusy: null, txQ: [], rxBusy: null, rxQ: [], done: 0, finished: false, group: grp, _sig: '' };
    var qp1 = textPlate('TX QUEUE  ·  WAITING FOR RNIC TX', '#ffd84a', 7.6, 0.8, { fs: 50, bg: 'rgba(22,18,6,.8)', border: 'rgba(255,216,74,.5)' });
    qp1.position.set(-8.2, 8.1, 0.6);
    grp.add(qp1);
    var qp2 = textPlate('RX QUEUE  ·  WAITING FOR RNIC RX', '#ffd84a', 7.6, 0.8, { fs: 50, bg: 'rgba(22,18,6,.8)', border: 'rgba(255,216,74,.5)' });
    qp2.position.set(8.2, 8.1, 0.5);
    grp.add(qp2);
    for (var i = 0; i < 5; i++) {
      var bit = makeBit('block', 'queue');
      bit.visible = false;
      grp.add(bit);
      conc.flows.push({ i: i, st: 'pending', rel: i * CONC_CFG.relGap, start: 0, bit: bit, color: 'queue' });
    }
  }

  function concStep(dt) {
    if (!conc) return;
    var C = CONC_CFG, i, f;
    conc.t += dt;
    for (i = 0; i < conc.flows.length; i++) {
      f = conc.flows[i];
      if (f.st === 'pending' && conc.t >= f.rel) { f.st = 'txwait'; conc.txQ.push(f); }
    }
    if (conc.txBusy && conc.t - conc.txBusy.start >= C.txService) {
      var fb = conc.txBusy; conc.txBusy = null;
      fb.st = 'net'; fb.start = conc.t;
    }
    if (!conc.txBusy && conc.txQ.length) {
      var f2 = conc.txQ.shift();
      f2.st = 'tx'; f2.start = conc.t; conc.txBusy = f2;
    }
    for (i = 0; i < conc.flows.length; i++) {
      f = conc.flows[i];
      if (f.st === 'net' && conc.t - f.start >= C.netTime) { f.st = 'rxwait'; f.start = conc.t; conc.rxQ.push(f); }
    }
    if (conc.rxBusy && conc.t - conc.rxBusy.start >= C.rxService) {
      var rb = conc.rxBusy; conc.rxBusy = null;
      rb.st = 'done'; rb.start = conc.t; conc.done++;
    }
    if (!conc.rxBusy && conc.rxQ.length) {
      var f4 = conc.rxQ.shift();
      f4.st = 'rx'; f4.start = conc.t; conc.rxBusy = f4;
    }
    if ((conc.finished || conc.t >= C.total) && world.playing) {
      conc.finished = true;
      if (conc.t >= C.total) { world.playing = false; syncPlayUI(); }
    }
  }

  function concLayout() {
    if (!conc) return;
    var C = CONC_CFG;
    for (var i = 0; i < conc.flows.length; i++) {
      var f = conc.flows[i], b = f.bit;
      var col = null, pos = null, sc = 1;
      if (f.st === 'pending') { b.visible = false; continue; }
      b.visible = true;
      if (f.st === 'txwait') {
        col = 'queue';
        var j = conc.txQ.indexOf(f); if (j < 0) j = 0;
        pos = new T.Vector3(-9.6 + (j % 3) * 1.4, 5.5 + Math.floor(j / 3) * 1.18, 0.6);
        sc = 2.9 + 0.14 * Math.sin(time * 5 + i);
      } else if (f.st === 'tx') {
        col = 'rnic';
        var u = Math.min(1, (conc.t - f.start) / C.txService);
        pos = paths['A.nic2port'].curve.getPointAt(Math.max(0.02, Math.min(0.98, u)));
        sc = 3.0;
      } else if (f.st === 'net') {
        col = 'net';
        var u2 = Math.min(1, (conc.t - f.start) / C.netTime);
        pos = paths['netAB'].curve.getPointAt(Math.max(0.01, Math.min(0.98, u2)));
        sc = 3.1;
      } else if (f.st === 'rxwait') {
        col = 'queue';
        var j2 = conc.rxQ.indexOf(f); if (j2 < 0) j2 = 0;
        pos = new T.Vector3(6.8 + (j2 % 3) * 1.4, 5.5 + Math.floor(j2 / 3) * 1.18, 0.5);
        sc = 2.9 + 0.14 * Math.sin(time * 5 + i);
      } else if (f.st === 'rx') {
        var u3 = Math.min(1, (conc.t - f.start) / C.rxService);
        col = u3 < 0.45 ? 'rnic' : 'dma';
        pos = paths['B.port2dram'].curve.getPointAt(Math.max(0.02, Math.min(0.98, u3)));
        sc = 3.0;
      } else if (f.st === 'done') {
        var dt2 = conc.t - f.start;
        if (dt2 > 1.3) { b.visible = false; continue; }
        col = 'done';
        var u4 = Math.min(1, dt2 / 1.1);
        pos = paths['B.port2dram'].curve.getPointAt(0.985);
        sc = 3.0 + u4 * 2.6;
      }
      if (pos) b.position.copy(pos);
      b.scale.setScalar(sc);
      if (col && f.color !== col) { f.color = col; tintBit(b, col); }
    }
  }

  function concSeek(target) {
    concReset();
    var guard = 0;
    while (conc.t < target && guard++ < 2000) concStep(0.03);
    conc.finished = conc.done >= 5;
    concLayout();
    conc._sig = '';
  }

  function renderConcSide() {
    if (!conc) return;
    var C = CONC_CFG;
    var txq = conc.txQ.length, rxq = conc.rxQ.length;
    var sig = [txq, rxq, conc.done, conc.txBusy ? conc.txBusy.i : -1, conc.rxBusy ? conc.rxBusy.i : -1].join('|');
    if (sig === conc._sig) return;
    conc._sig = sig;
    var txName = conc.txBusy ? 'F' + (conc.txBusy.i + 1) : null;
    var desc;
    if (conc.done >= 5) desc = '5 条 Flow 全部完成：黄色 = 在队列里等待，紫色 = 正在被 RNIC 服务，绿色 = 在链路中传输。';
    else if (txq > 0) desc = '<b>' + (txName || '—') + '</b> 正占用 <b>TX</b> 资源，其余 <b>' + txq + '</b> 条 Flow 停在发送队列里等待（黄色）。';
    else if (txName) desc = '<b>' + txName + '</b> 正在使用 RNIC 的 <b>TX</b> 发送资源，绿色报文在链路中传输。';
    else desc = '多条 Flow 依次注入，争用同一块 RNIC 的 TX / RX 资源。';
    qs('#r5-kicker').innerHTML = '并发竞争 · 教学参数 · <b>' + conc.done + '/5</b> 完成';
    qs('#r5-stitle').textContent = '5 条 Flow 争用同一块 RNIC';
    qs('#r5-sdesc').innerHTML = desc;
    qs('#r5-shw').innerHTML =
      '<div class="r5-stats" style="width:100%">' +
        '<div><span>TX 队列</span><b class="' + (txq ? 'is-hot' : '') + '">' + txq + '</b></div>' +
        '<div><span>RX 队列</span><b class="' + (rxq ? 'is-hot' : '') + '">' + rxq + '</b></div>' +
        '<div><span>已完成</span><b>' + conc.done + '/5</b></div>' +
      '</div>' +
      '<span class="r5-chip c-rnic"><i></i>TX 服务 ' + C.txService.toFixed(1) + 's</span>' +
      '<span class="r5-chip c-dma"><i></i>RX 服务 ' + C.rxService.toFixed(1) + 's</span>' +
      '<span class="r5-chip c-queue"><i></i>到达间隔 ' + C.relGap.toFixed(1) + 's</span>' +
      '<p class="r5-note">教学示意，非实测：TX / RX 一次只服务一个 Flow，服务时间、到达间隔均为可配置参数。</p>';
  }

  /* ============================================================
   * 7.2 世界：模式切换 / 步骤
   * ============================================================ */
  function setMode(m) {
    if (view === 'nic') exitNic(true);
    HL.offPrefix('A.'); HL.offPrefix('B.'); HL.off('net.sw');
    clearGroup(gfx.wFlow); wFlows = []; worldCallouts = [];
    if (conc && conc.group) conc.group.visible = false;
    world.step = 0; world.t = 0;

    if (m === 'init') {
      world.mode = 'idle'; world.playing = false;
      buildTimeline(); syncModeBadge(); syncModeBtns(); renderWorldSide(); syncPlayUI();
      focusTo('overview', true);
      return;
    }
    world.mode = m; world.playing = true;
    if (m === 'conc') {
      concReset(); concLayout();
      buildTimeline(); syncModeBadge(); syncModeBtns(); renderWorldSide(); syncPlayUI();
      focusTo('overview', true);
      return;
    }
    buildTimeline(); syncModeBadge(); syncModeBtns();
    setWorldStep(0, true);
    focusTo('overview', true);
  }

  function applyWorldStepLights(st) {
    HL.offPrefix('A.'); HL.offPrefix('B.'); HL.off('net.sw');
    (st.lit || []).forEach(function (it) { HL.on(it[0], it[1]); });
  }

  function setWorldStep(i, keepPlay) {
    var steps = curSteps();
    if (!steps) return;
    world.step = Math.max(0, Math.min(steps.length - 1, i));
    world.t = 0;
    if (!keepPlay) world.playing = false;
    var st = steps[world.step];
    applyWorldStepLights(st);
    wFlows = buildFlows(st.flows, gfx.wFlow);
    worldCallouts = (st.co || []).map(function (c, k) {
      return {
        id: 'w' + k, name: c.name, act: c.act, cls: c.cls || 'rnic', dx: c.dx || 0, dy: c.dy === undefined ? -110 : c.dy, mod: null,
        anc: c.anc ? c.anc : (function () { return servers[c.srv].anc[c.part](); })
      };
    });
    syncSegs(); renderWorldSide(); syncPlayUI();
  }

  function advanceWorld(dt) {
    var steps = curSteps();
    if (!steps) return;
    var st = steps[world.step];
    world.t += dt * world.speed / st.dur;
    if (world.t >= 1) {
      if (world.step < steps.length - 1) setWorldStep(world.step + 1, true);
      else { world.t = 1; world.playing = false; syncPlayUI(); }
    }
    syncSegs();
  }

  /* ---- 右侧说明（世界）---- */
  function renderWorldSide() {
    var k = qs('#r5-kicker'), t = qs('#r5-stitle'), d = qs('#r5-sdesc'), h = qs('#r5-shw');
    if (!k) return;
    if (world.mode === 'idle') {
      k.textContent = '系统待机 · STANDBY';
      t.textContent = '选择一种演示模式';
      d.innerHTML = '点击上方 <b>RDMA WRITE</b> / <b>RDMA READ</b> / <b>并发竞争</b>，看两台服务器里哪些硬件在依次工作。<br>也可以直接点击任一服务器上的 <b>RNIC</b>，进入网卡内部。';
      h.innerHTML = '';
      return;
    }
    if (world.mode === 'conc') { conc._sig = ''; renderConcSide(); return; }
    var steps = curSteps();
    var st = steps[world.step];
    var phNote = '';
    if (world.mode === 'read') phNote = st.ph === 'req' ? ' · <b>请求阶段</b> A → B' : (st.ph === 'data' ? ' · <b>数据返回阶段</b> B → A' : ' · <b>完成</b>');
    k.innerHTML = '当前阶段 · ' + ('0' + (world.step + 1)).slice(-2) + ' / ' + ('0' + steps.length).slice(-2) + phNote;
    t.textContent = st.title;
    d.innerHTML = st.desc;
    h.innerHTML = (st.hw || []).map(function (it) {
      return '<span class="r5-chip c-' + it[0] + '"><i></i>' + it[1] + '</span>';
    }).join('');
  }

  function syncModeBadge() {
    var badge = {
      idle: ['初始化 · 待机', 'SELECT A DEMO MODE'],
      write: ['RDMA WRITE', 'SERVER A → SERVER B · 写入远端内存'],
      read: ['RDMA READ', '请求 A → B · KV 数据 B → A'],
      conc: ['并发竞争', '5 FLOWS → 1 RNIC · TX / RX 排队']
    }[world.mode] || ['初始化 · 待机', ''];
    root.setAttribute('data-mode', world.mode);
    var mt = qs('#r5-mode-text'), ms = qs('#r5-mode-sub');
    if (mt) mt.textContent = badge[0];
    if (ms) ms.textContent = badge[1];
  }
  function syncModeBtns() {
    root.querySelectorAll('#r5-modes button').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-mode') === world.mode);
    });
  }

  /* ============================================================
   * 8. 二级场景：3D 网卡内部（逻辑功能架构）
   * ============================================================ */
  var LM = {};          // 模块注册表
  var LAB_KEYS = [];    // 参与「只亮当前步骤」的 key（模块 / 子件 / 连线）
  var MOD_DEFS = [
    { key: 'pcie', en: 'PCIE INTERFACE', cn: 'PCIe 接口', color: 'pcie', x: -6.3, z: 0, w: 2.4, h: 0.9, d: 5.6, base: 0x173c46, edge: 0x6fd8e4, glow: 4.6,
      role: '主机接口 · 控制 / DMA 读写三条通道',
      desc: 'RNIC 与服务器主板连接的入口：Control Path + DMA Read + DMA Write 三条逻辑通道。CPU 不逐字节搬 KV，而是通过 PCIe 提交任务，RNIC 再经 DMA 访问内存。' },
    { key: 'qm', en: 'CONTROL & QUEUE MANAGER', cn: '控制与队列管理', color: 'rnic', x: -3.3, z: -2.8, w: 3.2, h: 1.0, d: 2.8, base: 0x27264a, edge: 0xb9a4f4, glow: 4.2,
      role: 'QP / SQ / RQ / CQ 与 Doorbell',
      desc: '管理通信上下文（QP）与工作队列：SQ 保存发送请求（WQE）、RQ 保存接收请求（SEND/RECV 用）、CQ 保存完成通知（CQE）。Doorbell 只负责通知「队列里多了活」。' },
    { key: 'mp', en: 'MEMORY PROTECTION', cn: '内存保护与地址翻译', color: 'rnic', x: -3.3, z: 2.8, w: 3.2, h: 1.0, d: 2.8, base: 0x1f3048, edge: 0xa8c4f6, glow: 4.2,
      role: 'MR 表 · LKey / RKey 权限校验',
      desc: 'MR 表登记每个已注册内存区域的 RKey、起始地址、长度与权限。访问请求先解析 Memory Key，再查 MR 表校验权限：合法放行（绿色），非法拒绝（红色）。' },
    { key: 'dma', en: 'DMA ENGINE', cn: 'DMA 数据搬运', color: 'dma', x: 0.15, z: 0, w: 2.6, h: 1.2, d: 3.8, base: 0x3f2c18, edge: 0xffbf82, glow: 5.0,
      role: '负责 RNIC 与主机内存之间的数据搬运',
      desc: '负责 RNIC 与主机内存之间的数据搬运：WRITE 时读取源端 DRAM；READ 时由远端 DMA 读出 KV、再由请求端 DMA 写入本端 DRAM。这里按逻辑拆成读 / 写控制器、请求队列与完成状态。' },
    { key: 'te', en: 'RDMA TRANSPORT ENGINE', cn: 'RDMA 传输引擎', color: 'rnic', x: 3.0, z: 0, w: 2.4, h: 1.0, d: 2.0, base: 0x27264a, edge: 0xb9a4f4, glow: 3.8,
      role: '识别 WRITE / READ，维护 PSN / ACK / 重传',
      desc: '识别 RDMA WRITE / READ 操作，维护传输上下文与 PSN 序号，处理 ACK 与重传（第一版以 RC 可靠连接为例）。它与 TX / RX 交互，而不是所有数据都必须串行穿过它。' },
    { key: 'tx', en: 'TX PROCESSING', cn: '发送处理', color: 'rnic', x: 4.7, z: -2.9, w: 3.0, h: 1.0, d: 2.8, base: 0x27264a, edge: 0xb9a4f4, glow: 4.2,
      role: 'TX 队列 · 调度器 · 组包器',
      desc: 'TX Queue 排队 → TX Scheduler 分配发送资源 → Packetizer 把数据组织成协议报文 → 交给网络接口。发送资源忙时，数据停在队列里等待（黄色），这就是源端排队点。' },
    { key: 'rx', en: 'RX PROCESSING', cn: '接收处理', color: 'net', x: 4.7, z: 2.9, w: 3.0, h: 1.0, d: 2.8, base: 0x1c3440, edge: 0x9ad8ec, glow: 4.2,
      role: 'RX 缓冲 · 解析 · QP 查找 · 分发',
      desc: '报文从端口进来先落 RX Buffer，再依次解析报文、按 QPN 查 QP 上下文、做权限检查，然后分发给 DMA 或传输引擎。多 Flow 同时到达时缓冲会增长（接收端排队点）。' },
    { key: 'net', en: 'NETWORK INTERFACE', cn: '网络接口', color: 'net', x: 7.4, z: 0, w: 1.7, h: 0.95, d: 3.6, base: 0x16382c, edge: 0x86e8b8, glow: 3.8,
      role: 'MAC / PHY · 光模块端口',
      desc: 'MAC 加帧头 / CRC 校验，再经光模块发出或接收。报文真正离开 / 进入网卡的地方。' }
  ];
  var LINK_PAIRS = [['pcie', 'qm'], ['pcie', 'mp'], ['pcie', 'dma'], ['qm', 'dma'], ['qm', 'te'], ['mp', 'dma'], ['mp', 'rx'],
    ['dma', 'te'], ['dma', 'rx'], ['te', 'tx'], ['te', 'rx'], ['tx', 'net'], ['rx', 'net']];
  var lab = { lift: 0, lidY: 5.4, lidOp: 0, lid: null, lidPlate: null, lidEdge: null };

  function addLabPath(name, pts, radius, opacity) {
    var t = tube(pts, 0x2a6272, radius || 0.055, opacity === undefined ? 0.4 : opacity, 64);
    gfx.labGroup.add(t.mesh);
    paths[name] = { curve: t.curve, tube: t, baseOp: opacity === undefined ? 0.4 : opacity, baseCol: 0x2a6272 };
  }

  function buildLab() {
    var G = gfx.labGroup;

    /* ---- 载板（PCB）---- */
    G.add(box(21.6, 0.16, 12.4, mat(0x060f14, { metalness: 0.3, roughness: 0.8 }), 0, -0.46, 0));
    var board = box(19.6, 0.34, 10.6, mat(0x082720, { metalness: 0.32, roughness: 0.72, emissive: 0x031210, ei: 0.5 }), 0, -0.17, 0);
    G.add(board);
    edgesOf(board, 0x2f8f86, 0.55);
    // 装饰走线
    for (var t = 0; t < 4; t++) {
      G.add(box(18.2, 0.012, 0.035, mat(0x14443f, { emissive: 0x0d3833, ei: 0.6 }), 0, 0.008, 4.55 - t * 0.055));
    }
    // 金手指
    var gf = box(0.5, 0.36, 5.0, mat(0x9a8444, { metalness: 0.55, roughness: 0.38, emissive: 0x2a2208, ei: 0.35 }), -9.55, -0.16, 0);
    G.add(gf);
    edgesOf(gf, 0xd9c680, 0.5);
    for (var fg = 0; fg < 11; fg++) {
      G.add(box(0.2, 0.08, 0.3, mat(0xc2a854, { metalness: 0.6, roughness: 0.35 }), -9.88, -0.16, -2.2 + fg * 0.44));
    }
    // 丝印
    var silk = textPlate('GENERIC RDMA RNIC · LOGICAL FUNCTION VIEW  ( NOT PHYSICAL CHIP LAYOUT )', '#3f9a90', 11.5, 0.26, { fs: 44 });
    silk.rotation.x = -Math.PI / 2;
    silk.position.set(0.9, 0.012, 4.98);
    G.add(silk);

    /* ---- 七大模块 ---- */
    function sbox(sg, w, h, d, x, y, z, base, hex) {
      var m = box(w, h, d, mat(base, { metalness: 0.36, roughness: 0.42, emissive: hex, ei: 0.12 }), x, y, z);
      sg.add(m);
      edgesOf(m, 0xcfe8f0, 0.32);
      return m;
    }
    function flat(text, color, w, h, x, y, z, o) {
      var p = textPlate(text, color, w, h, o || { fs: 76 });
      p.rotation.x = -Math.PI / 2;
      p.position.set(x, y, z);
      return p;
    }

    MOD_DEFS.forEach(function (def) {
      var g = new T.Group();
      g.position.set(def.x, 0, def.z);
      G.add(g);
      var body = box(def.w, def.h, def.d, mat(def.base, { metalness: 0.42, roughness: 0.44, emissive: 0x000000, ei: 1 }), 0, def.h / 2, 0);
      g.add(body);
      edgesOf(body, def.edge, 0.62);
      g.add(box(def.w + 0.16, 0.07, def.d + 0.16, mat(0x0a2028, { metalness: 0.3, roughness: 0.6 }), 0, 0.035, 0));
      HL.reg(def.key, g, { boost: 0.62, opBoost: 0.5 });
      LAB_KEYS.push(def.key);
      LM[def.key] = { en: def.en, cn: def.cn, desc: def.desc, role: def.role, color: def.color, group: g, def: def };

      function sub(key, fn) {
        var sg = new T.Group();
        g.add(sg);
        fn(sg);
        HL.reg(key, sg, { boost: 1.3, glowBoost: 0.5 });
        LAB_KEYS.push(key);
      }

      var h = def.h;
      if (def.key === 'pcie') {
        // 三条逻辑通道（沿 x 方向：手指 → 芯片）
        sub('pcie.ctl', function (sg) {
          sbox(sg, 2.0, 0.09, 0.58, 0, h + 0.045, -1.75, 0x102c36, COL.cpu);
          sg.add(flat('CTRL PATH', '#8cc6ff', 1.35, 0.3, 0, h + 0.1, -1.75));
        });
        sub('pcie.rd', function (sg) {
          sbox(sg, 2.0, 0.09, 0.58, 0, h + 0.045, 0, 0x102c36, COL.dma);
          sg.add(flat('DMA READ', '#ffc48a', 1.35, 0.3, 0, h + 0.1, 0));
        });
        sub('pcie.wr', function (sg) {
          sbox(sg, 2.0, 0.09, 0.58, 0, h + 0.045, 1.75, 0x102c36, COL.dma);
          sg.add(flat('DMA WRITE', '#ffc48a', 1.35, 0.3, 0, h + 0.1, 1.75));
        });
      }
      if (def.key === 'qm') {
        // QP / SQ / RQ / CQ 四个队列面板
        var names = ['QP', 'SQ', 'RQ', 'CQ'], cols = ['rnic', 'queue', 'rnic', 'done'], keys = ['qm.qp', 'qm.sq', 'qm.rq', 'qm.cq'];
        var px = [-1.14, -0.38, 0.38, 1.14];
        px.forEach(function (x, i) {
          sub(keys[i], function (sg) {
            sbox(sg, 0.66, 0.22, 2.25, x, h + 0.11, 0.05, 0x161a38, COL[cols[i]]);
            sg.add(flat(names[i], CSSHEX[cols[i]] === '#ffffff' ? '#eef6fa' : CSSHEX[cols[i]], 0.56, 0.22, x, h + 0.235, 0.78));
            if (i === 1) {
              // SQ 的 WQE 小格
              [-0.42, 0, 0.42].forEach(function (dz) {
                sbox(sg, 0.42, 0.14, 0.26, x, h + 0.3, dz, 0x2a2412, COL.queue);
              });
            }
            if (i === 3) {
              [-0.5, 0, 0.5].forEach(function (dz) {
                sbox(sg, 0.42, 0.1, 0.26, x, h + 0.26, dz, 0x20262e, COL.done);
              });
            }
          });
        });
      }
      if (def.key === 'mp') {
        sub('mp.mr', function (sg) {
          sbox(sg, 1.75, 0.22, 2.0, -0.6, h + 0.11, 0, 0x14283c, COL.rnic);
          [-0.55, 0, 0.55].forEach(function (dz) {
            sbox(sg, 1.45, 0.06, 0.3, -0.6, h + 0.25, dz, 0x1b3348, 0x5f8fd0);
          });
          sg.add(flat('MR TABLE', '#cfe0ff', 1.55, 0.28, -0.6, h + 0.3, -0.86));
        });
        sub('mp.lk', function (sg) {
          sbox(sg, 0.78, 0.32, 0.9, 0.95, h + 0.16, 0.58, 0x123a2c, COL.net);
          sg.add(flat('LKEY', '#7df0b6', 0.7, 0.24, 0.95, h + 0.35, 0.58));
        });
        sub('mp.rk', function (sg) {
          sbox(sg, 0.78, 0.32, 0.9, 0.95, h + 0.16, -0.58, 0x3a2f16, 0xffc04d);
          sg.add(flat('RKEY', '#ffd27d', 0.7, 0.24, 0.95, h + 0.35, -0.58));
        });
      }
      if (def.key === 'dma') {
        sub('dma.rd', function (sg) {
          sbox(sg, 1.0, 0.32, 1.25, -0.6, h + 0.16, -0.95, 0x3a2814, COL.dma);
          sg.add(flat('RD CTRL', '#ffc48a', 0.9, 0.24, -0.6, h + 0.35, -0.95));
        });
        sub('dma.wr', function (sg) {
          sbox(sg, 1.0, 0.32, 1.25, 0.6, h + 0.16, -0.95, 0x3a2814, COL.dma);
          sg.add(flat('WR CTRL', '#ffc48a', 0.9, 0.24, 0.6, h + 0.35, -0.95));
        });
        sub('dma.q', function (sg) {
          sbox(sg, 1.0, 0.28, 1.1, -0.6, h + 0.14, 0.85, 0x2c2714, COL.queue);
          sg.add(flat('REQ QUEUE', '#ffe08a', 0.9, 0.22, -0.6, h + 0.31, 0.85));
        });
        sub('dma.done', function (sg) {
          sbox(sg, 1.0, 0.28, 1.1, 0.6, h + 0.14, 0.85, 0x222b33, COL.done);
          sg.add(flat('DONE', '#eef6fa', 0.9, 0.22, 0.6, h + 0.31, 0.85));
        });
      }
      if (def.key === 'te') {
        var opPlate = flat('WRITE', '#dcd0ff', 1.9, 0.56, 0, h + 0.24, -0.32);
        LM.te.opPlate = opPlate;
        sub('te.op', function (sg) {
          sbox(sg, 2.0, 0.14, 0.74, 0, h + 0.08, -0.32, 0x1d1c3c, COL.rnic);
        });
        g.add(opPlate);
        var tk = ['PSN', 'ACK', 'RETRY'], tc = ['rnic', 'done', 'red'], tx2 = [-0.76, 0, 0.76];
        tk.forEach(function (nm, i) {
          sub('te.' + nm.toLowerCase(), function (sg) {
            sbox(sg, 0.64, 0.16, 0.34, tx2[i], h + 0.08, 0.64, 0x17203a, COL[tc[i]]);
            sg.add(flat(nm, nm === 'ACK' ? '#eef6fa' : CSSHEX[tc[i]], 0.6, 0.2, tx2[i], h + 0.19, 0.64));
          });
        });
      }
      if (def.key === 'tx') {
        sub('tx.q', function (sg) {
          [-1.05, -0.35, 0.35, 1.05].forEach(function (x) {
            sbox(sg, 0.46, 0.22, 0.95, x, h + 0.11, -0.42, 0x2c2714, COL.queue);
          });
          sg.add(flat('TX QUEUE', '#ffe08a', 2.5, 0.24, 0, h + 0.27, -0.42));
        });
        sub('tx.sch', function (sg) {
          sbox(sg, 1.0, 0.26, 0.66, -0.62, h + 0.13, 0.78, 0x1d1c3c, COL.rnic);
          sg.add(flat('SCHEDULER', '#d9ccff', 0.9, 0.2, -0.62, h + 0.29, 0.78));
        });
        sub('tx.pkt', function (sg) {
          sbox(sg, 1.0, 0.26, 0.66, 0.62, h + 0.13, 0.78, 0x15332a, COL.net);
          sg.add(flat('PACKETIZER', '#8ff0c0', 0.9, 0.2, 0.62, h + 0.29, 0.78));
        });
      }
      if (def.key === 'rx') {
        sub('rx.buf', function (sg) {
          [-1.05, -0.35, 0.35, 1.05].forEach(function (x) {
            sbox(sg, 0.46, 0.22, 0.95, x, h + 0.11, -0.42, 0x15332a, COL.net);
          });
          sg.add(flat('RX BUFFER', '#8ff0c0', 2.5, 0.24, 0, h + 0.27, -0.42));
        });
        sub('rx.prs', function (sg) {
          sbox(sg, 0.74, 0.26, 0.66, -0.88, h + 0.13, 0.78, 0x1d1c3c, COL.rnic);
          sg.add(flat('PARSER', '#d9ccff', 0.68, 0.2, -0.88, h + 0.29, 0.78));
        });
        sub('rx.lkp', function (sg) {
          sbox(sg, 0.74, 0.26, 0.66, 0, h + 0.13, 0.78, 0x1d1c3c, COL.rnic);
          sg.add(flat('QP LOOKUP', '#d9ccff', 0.68, 0.2, 0, h + 0.29, 0.78));
        });
        sub('rx.dsp', function (sg) {
          sbox(sg, 0.74, 0.26, 0.66, 0.88, h + 0.13, 0.78, 0x3a2814, COL.dma);
          sg.add(flat('DISPATCH', '#ffc48a', 0.68, 0.2, 0.88, h + 0.29, 0.78));
        });
      }
      if (def.key === 'net') {
        sub('net.mac', function (sg) {
          sbox(sg, 1.25, 0.3, 2.3, 0, h + 0.15, -0.35, 0x143428, COL.net);
          sg.add(flat('MAC / PHY', '#8ff0c0', 1.15, 0.24, 0, h + 0.33, -0.35));
        });
        sub('net.port', function (sg) {
          [-0.95, 0.95].forEach(function (z) {
            sbox(sg, 0.85, 0.62, 0.86, 1.15, 0.38, z, 0x2a4c58, COL.net);
            sbox(sg, 0.08, 0.46, 0.66, 1.58, 0.38, z, 0x081116, COL.net);
            sbox(sg, 0.1, 0.1, 0.1, 1.2, 0.76, z + 0.3, 0x12332a, COL.net);
          });
          sg.add(flat('NETWORK PORT', '#8ff0c0', 1.65, 0.22, 0, h + 0.06, 1.5));
        });
      }

      // 交互拾取 + 发光
      g.traverse(function (ch) { if (ch.isMesh || ch.isLineSegments) ch.userData.mod = def.key; });
      labPick.push(g);
      var sp = glow(COL[def.color], def.glow || 4.0, 0);
      sp.position.set(0, def.h + 0.75, 0);
      sp.userData.mod = def.key;
      g.add(sp);
      var n = HL.nodes[def.key];
      if (n) n.sprites.push({ m: sp.material, boost: 0.4 });
    });

    /* ---- 模块间逻辑连线（PCB 上的发光走线）---- */
    LINK_PAIRS.forEach(function (pr) {
      var a = LM[pr[0]].def, b = LM[pr[1]].def;
      var dx = b.x - a.x, dz = b.z - a.z;
      function edge(m, tx, tz) {
        var hw = m.w / 2 + 0.08, hd = m.d / 2 + 0.08;
        var sx = Math.min(hw / Math.abs(tx || 1e-6), hd / Math.abs(tz || 1e-6));
        return new T.Vector3(m.x + tx * sx, 0.06, m.z + tz * sx);
      }
      var p1 = edge(a, dx, dz), p2 = edge(b, -dx, -dz);
      var mid = new T.Vector3((p1.x + p2.x) / 2, 0.062, (p1.z + p2.z) / 2);
      var name = pr[0] + '-' + pr[1];
      var tb = tube([p1, mid, p2], 0x1f5564, 0.05, 0.5, 26);
      tb.mesh.material.blending = T.NormalBlending;
      G.add(tb.mesh);
      HL.reg('lk:' + name, tb.mesh, { opBoost: 0.5, glowBoost: 0.5 });
      LAB_KEYS.push('lk:' + name);
    });

    /* ---- 可揭开的外壳（lid）---- */
    lab.lid = new T.Group();
    var lidGeo = new T.MeshStandardMaterial({ color: 0x0c1c25, metalness: 0.5, roughness: 0.35, transparent: true, opacity: 0, emissive: 0x0a2a33, emissiveIntensity: 0.5, depthWrite: false });
    var lidBody = new T.Mesh(new T.BoxGeometry(20.2, 0.1, 11.0), lidGeo);
    lab.lid.add(lidBody);
    lab.lidMat = lidGeo;
    var lidEd = new T.LineSegments(new T.EdgesGeometry(new T.BoxGeometry(20.2, 0.1, 11.0)),
      new T.LineBasicMaterial({ color: 0x6fc0d0, transparent: true, opacity: 0 }));
    lab.lid.add(lidEd);
    lab.lidEdge = lidEd;
    var lidPlate = textPlate('RNIC  COVER  ·  LIFTED FOR CUTAWAY', '#6fc0d0', 8.5, 0.42, { fs: 60 });
    lidPlate.rotation.x = -Math.PI / 2;
    lidPlate.position.set(0, 0.07, 0);
    lab.lid.add(lidPlate);
    lab.lidPlate = lidPlate;
    lab.lid.position.y = 5.4;
    lab.lid.visible = false;
    G.add(lab.lid);

    /* ---- 网卡内部流动路径 ---- */
    addLabPath('L.db', [[-10.8, 1.5, -0.2], [-8.8, 1.85, -0.5], [-7.3, 2.45, -0.8], [-5.7, 2.65, -1.8], [-4.3, 2.55, -2.5], [-3.3, 2.3, -2.7]]);
    addLabPath('L.l2m', [[-3.3, 2.3, -2.1], [-4.15, 2.75, -1.3], [-4.15, 2.75, 1.3], [-3.3, 2.3, 2.1]]);
    var dmaIn = [[-10.8, 1.5, 0.7], [-8.8, 1.85, 0.6], [-7.2, 2.5, 0.5], [-5.4, 2.9, 0.55], [-3.5, 3.0, 0.45], [-1.7, 2.8, 0.3], [-0.4, 2.5, 0.1], [0.05, 2.35, 0]];
    addLabPath('L.dmaIn', dmaIn);
    addLabPath('L.dmaOut', dmaIn.slice().reverse());
    addLabPath('L.d2te', [[0.3, 2.3, 0], [1.2, 2.7, 0], [2.2, 2.5, 0], [3.0, 2.3, 0]]);
    addLabPath('L.te2tx', [[3.0, 2.3, -0.4], [3.4, 2.7, -1.1], [4.1, 2.5, -2.0], [4.7, 2.3, -2.9]]);
    addLabPath('L.tx2net', [[4.7, 2.3, -2.9], [5.6, 2.7, -2.1], [6.5, 2.5, -1.1], [7.4, 2.3, -0.3], [8.6, 2.0, 0.0]]);
    var netOut = [[8.8, 2.0, 0.0], [10.5, 2.15, 0.2], [13.4, 2.2, 0.6]];
    addLabPath('L.netOut', netOut);
    addLabPath('L.netIn', netOut.slice().reverse());
    addLabPath('L.net2rx', [[8.8, 2.0, 0.15], [7.4, 2.45, 0.65], [6.3, 2.7, 1.7], [5.3, 2.5, 2.55], [4.7, 2.3, 2.9]]);
    addLabPath('L.rx2dma', [[4.7, 2.3, 2.9], [3.6, 2.75, 2.2], [2.2, 2.85, 1.0], [0.9, 2.55, 0.55], [0.2, 2.35, 0.4]]);
    addLabPath('L.rx2mp', [[4.3, 2.35, 2.6], [2.6, 2.8, 3.15], [0.5, 2.85, 3.25], [-1.5, 2.75, 3.1], [-2.7, 2.35, 2.9]]);
    addLabPath('L.ackIn', [[13.4, 2.2, 0.6], [10.5, 2.1, 0.2], [8.8, 2.0, 0.0], [7.0, 2.5, -0.4], [4.5, 2.95, -0.9], [3.0, 2.5, 0], [1.6, 2.9, -1.4], [-0.6, 2.95, -2.4], [-2.4, 2.55, -2.8], [-3.0, 2.35, -2.75]]);
  }

  function modAnc(key, up) {
    var M = LM[key];
    if (!M) return new T.Vector3();
    var d = M.def;
    return M.group.localToWorld(new T.Vector3(0, d.h + (up === undefined ? 0.8 : up), 0));
  }

  /* ============================================================
   * 9. 二级场景：步骤剧本（块内 WRITE / READ）
   * ============================================================ */
  var NIC_WRITE = [
    {
      name: 'WQE 入队', ph: 'w', dur: 3.8, side: 'local', lc: 'rnic', op: 'WRITE',
      mods: ['qm'], subs: [['qm.sq', 'queue']], links: [],
      flows: [{ path: 'L.db', color: 'queue', kind: 'block', n: 3, speed: 1, trav: 1.45, stag: 0.2 }],
      co: { mod: 'qm', name: 'QUEUE MANAGER', act: 'SQ 中出现 WQE' },
      title: 'Queue Manager：SQ 中出现 WQE',
      desc: 'CPU 把 WRITE 的 WQE 写进主机内存的 SQ。Queue Manager 维护 QP 上下文与 SQ / RQ / CQ 的队列指针。',
      act: 'SQ 中出现 WQE · 等待调度', src: '主机内存 · SQ'
    },
    {
      name: 'Doorbell', ph: 'w', dur: 3.6, side: 'local', lc: 'cpu', op: 'WRITE',
      mods: ['pcie'], subs: [['pcie.ctl', 'cpu']], links: ['pcie-qm'],
      flows: [{ path: 'L.db', color: 'cpu', kind: 'bead', n: 3, cycle: true, speed: 0.46 }],
      co: { mod: 'pcie', name: 'PCIE INTERFACE', act: 'Doorbell 信号进入 RNIC' },
      title: 'PCIe Interface：Doorbell 进入',
      desc: 'CPU 写 Doorbell 寄存器，蓝色控制信号沿 PCIe Control Path 进入网卡通知 Queue Manager（Doorbell 不是数据通道）。',
      act: 'Doorbell 信号进入 RNIC', src: 'CPU · Doorbell 寄存器'
    },
    {
      name: 'LKey 校验', ph: 'w', dur: 3.8, side: 'local', lc: 'rnic', op: 'WRITE',
      mods: ['mp'], subs: [['mp.lk', 'net'], ['mp.mr', 'rnic']], links: [],
      flows: [{ path: 'L.l2m', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 1.15, stag: 0.22 }],
      co: { mod: 'mp', name: 'MEMORY PROTECTION', act: '校验本地 LKey · 通过' },
      title: 'Memory Protection：检查本地 LKey',
      desc: '解析 Memory Key、查 MR 表，确认源内存区间的读权限合法（绿色 = 通过；非法访问会红色拒绝）。MR 注册在通信前完成，这里只是复用已注册的区域。',
      act: '校验本地 LKey · 通过', src: '本地 MR 表'
    },
    {
      name: 'DMA 读源内存', ph: 'w', dur: 4.4, side: 'local', lc: 'dma', op: 'WRITE',
      mods: ['dma', 'pcie'], subs: [['dma.rd', 'dma'], ['dma.q', 'dma'], ['pcie.rd', 'dma']], links: ['pcie-dma'],
      flows: [{ path: 'L.dmaIn', color: 'dma', kind: 'block', n: 4, speed: 1, trav: 1.45, stag: 0.17 }],
      co: { mod: 'dma', name: 'DMA ENGINE', act: 'Reading Source KV · 经 PCIe 读取源端 DRAM' },
      title: 'DMA Engine：读取源端 DRAM',
      desc: 'DMA Engine 的读控制器发起内存读请求，经 PCIe 的 DMA Read 通道把 KV 从主机 DRAM 拉进网卡。橙色数据块是 KV 的可视化抽象。',
      act: 'Reading Source KV · 读取源端 DRAM', src: '本端 DRAM（Server A）'
    },
    {
      name: '进入 TX 队列', ph: 'w', dur: 4.0, side: 'local', lc: 'queue', op: 'WRITE',
      mods: ['tx', 'dma'], subs: [['tx.q', 'queue'], ['dma.rd', 'dma']], links: ['dma-te', 'te-tx'],
      flows: [
        { path: 'L.d2te', color: 'rnic', kind: 'block', n: 2, speed: 1, trav: 1.2, stag: 0.2 },
        { path: 'L.te2tx', color: 'queue', kind: 'block', n: 3, speed: 1, trav: 1.3, stag: 0.2, delay: 0.25 }
      ],
      co: { mod: 'tx', name: 'TX PROCESSING', act: '数据进入 TX 队列排队' },
      title: 'TX Processing：数据进入 TX 队列',
      desc: '读出的数据进入 TX Queue。TX Scheduler 判断发送资源是否可用：忙时数据停在队列里等待（黄色），获得资源才继续。',
      act: 'TX 队列排队 · 等待发送资源', src: 'DMA Engine'
    },
    {
      name: '组织 WRITE 报文', ph: 'w', dur: 3.8, side: 'local', lc: 'rnic', op: 'WRITE',
      mods: ['te', 'tx'], subs: [['te.op', 'rnic'], ['te.psn', 'rnic'], ['tx.sch', 'rnic'], ['tx.pkt', 'net']], links: ['te-tx'],
      flows: [{ path: 'L.d2te', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 1.0, stag: 0.22 }],
      co: { mod: 'te', name: 'RDMA TRANSPORT ENGINE', act: '组织 RDMA WRITE 报文 · 写入 PSN' },
      title: 'RDMA Transport Engine：组织 WRITE 报文',
      desc: '传输引擎生成 RDMA WRITE 报文（BTH + RETH + payload），写入 PSN 序号，再由 TX 的 Packetizer 组帧。',
      act: '组织 RDMA WRITE 报文 · 写入 PSN', src: 'TX Queue · DMA 数据'
    },
    {
      name: '从网卡发出', ph: 'w', dur: 4.0, side: 'local', lc: 'net', op: 'WRITE',
      mods: ['net', 'tx'], subs: [['tx.pkt', 'net'], ['net.mac', 'net'], ['net.port', 'net']], links: ['tx-net'],
      flows: [{ path: 'L.netOut', color: 'net', kind: 'packet', n: 5, speed: 1, trav: 1.5, stag: 0.16 }],
      co: { mod: 'net', name: 'NETWORK INTERFACE', act: '报文从网卡端口发出' },
      title: 'Network Interface：报文发出',
      desc: 'Packetizer 组帧后经 MAC 发到光模块，绿色数据包离开这块网卡进入网络。',
      act: '报文从网卡端口发出', src: 'TX Packetizer'
    },
    {
      name: '远端 RX 接收', ph: 'w', dur: 4.2, side: 'remote', lc: 'net', op: 'WRITE',
      mods: ['rx', 'net'], subs: [['rx.buf', 'net'], ['rx.prs', 'rnic'], ['net.mac', 'net'], ['net.port', 'net']], links: ['rx-net'],
      flows: [{ path: 'L.netIn', color: 'net', kind: 'packet', n: 5, speed: 1, trav: 1.5, stag: 0.16 }],
      co: { mod: 'rx', name: 'RX PROCESSING', act: '远端网卡接收报文 · 解析' },
      title: 'RX Processing：远端网卡接收报文',
      desc: '报文从端口进入 RX Buffer，Packet Parser 解析出 BTH / RETH，QP Lookup 按 QPN 找到对应 QP 上下文。',
      act: '远端接收报文 · 解析并查 QP', src: '网络端口 · 对端发出'
    },
    {
      name: '远端 RKey 校验', ph: 'w', dur: 3.8, side: 'remote', lc: 'rnic', op: 'WRITE',
      mods: ['mp', 'rx'], subs: [['mp.rk', 'net'], ['mp.mr', 'rnic'], ['rx.lkp', 'rnic'], ['rx.dsp', 'rnic']], links: ['mp-rx'],
      flows: [{ path: 'L.rx2mp', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 1.35, stag: 0.22 }],
      co: { mod: 'mp', name: 'MEMORY PROTECTION', act: '校验远端 RKey · 权限通过' },
      title: 'Memory Protection：检查远端 RKey',
      desc: '远端网卡用报文里的 RKey 查 MR 表，确认目标地址与写权限合法；RKey 对不上就拒绝写入。',
      act: '校验远端 RKey · 权限通过', src: '远端 MR 表'
    },
    {
      name: '远端 DMA 写 DRAM', ph: 'w', dur: 4.4, side: 'remote', lc: 'dma', op: 'WRITE',
      mods: ['dma', 'pcie'], subs: [['dma.wr', 'dma'], ['dma.done', 'done'], ['pcie.wr', 'dma']], links: ['pcie-dma', 'dma-rx'],
      flows: [{ path: 'L.dmaOut', color: 'dma', kind: 'block', n: 4, speed: 1, trav: 1.45, stag: 0.17 }],
      co: { mod: 'dma', name: 'DMA ENGINE', act: 'Writing Remote DRAM · 写入远端 DRAM' },
      title: 'DMA Engine：写入远端 DRAM',
      desc: '远端 DMA Engine 的写控制器把 KV 经 PCIe 的 DMA Write 通道写入主机 DRAM 的目标地址，并更新完成状态。',
      act: 'Writing Remote DRAM · 写入远端 DRAM', src: 'RX 数据 · 远端 DRAM'
    },
    {
      name: 'CQE 完成', ph: 'done', dur: 4.0, side: 'local', lc: 'done', op: 'WRITE',
      mods: ['qm', 'te'], subs: [['qm.cq', 'done'], ['te.ack', 'done']], links: ['qm-te'],
      flows: [{ path: 'L.ackIn', color: 'done', kind: 'bead', n: 3, speed: 1, trav: 2.3, stag: 0.24 }],
      co: { mod: 'qm', name: 'COMPLETION · CQE', act: 'ACK 回传 · 更新 CQE' },
      title: '完成：ACK 回传，更新 CQ',
      desc: 'ACK 回传后传输引擎更新状态，完成逻辑在 CQ 里写入 CQE（白色）。主机轮询或中断看到 CQE 才知道操作完成。',
      act: 'ACK 回传 · 写入 CQE', src: 'ACK · 传输引擎'
    }
  ];

  var NIC_READ = [
    {
      name: 'READ WQE 入队', ph: 'req', dur: 3.8, side: 'local', lc: 'rnic', op: 'READ',
      mods: ['qm'], subs: [['qm.sq', 'queue']], links: [],
      flows: [{ path: 'L.db', color: 'queue', kind: 'block', n: 3, speed: 1, trav: 1.45, stag: 0.2 }],
      co: { mod: 'qm', name: 'QUEUE MANAGER', act: 'SQ 中出现 READ WQE' },
      title: 'Queue Manager：READ WQE 入队',
      desc: 'CPU 把 READ 的 WQE 写进 SQ：远端地址 / RKey、本地目的地址、长度。READ 同样使用发送队列 SQ。',
      act: 'SQ 中出现 READ WQE', src: '主机内存 · SQ'
    },
    {
      name: 'Doorbell', ph: 'req', dur: 3.6, side: 'local', lc: 'cpu', op: 'READ',
      mods: ['pcie'], subs: [['pcie.ctl', 'cpu']], links: ['pcie-qm'],
      flows: [{ path: 'L.db', color: 'cpu', kind: 'bead', n: 3, cycle: true, speed: 0.46 }],
      co: { mod: 'pcie', name: 'PCIE INTERFACE', act: 'Doorbell 信号进入 RNIC' },
      title: 'PCIe Interface：Doorbell 进入',
      desc: 'CPU 敲门铃，蓝色控制信号经 PCIe Control Path 进入 RNIC，通知 Queue Manager 检查 SQ。',
      act: 'Doorbell 信号进入 RNIC', src: 'CPU · Doorbell 寄存器'
    },
    {
      name: 'LKey 校验', ph: 'req', dur: 3.8, side: 'local', lc: 'rnic', op: 'READ',
      mods: ['mp'], subs: [['mp.lk', 'net'], ['mp.mr', 'rnic']], links: [],
      flows: [{ path: 'L.l2m', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 1.15, stag: 0.22 }],
      co: { mod: 'mp', name: 'MEMORY PROTECTION', act: '校验本地 LKey · 准备接收数据' },
      title: 'Memory Protection：检查本地 LKey',
      desc: '校验本地缓冲区（数据最终要写入的位置）的 LKey 与写权限，准备好接收返回的数据。',
      act: '校验本地 LKey · 通过', src: '本地 MR 表'
    },
    {
      name: '构造 READ 请求', ph: 'req', dur: 3.8, side: 'local', lc: 'rnic', op: 'READ',
      mods: ['te'], subs: [['te.op', 'rnic'], ['te.psn', 'rnic']], links: [],
      flows: [{ path: 'L.d2te', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 0.9, stag: 0.22 }],
      co: { mod: 'te', name: 'RDMA TRANSPORT ENGINE', act: '构造 READ 请求（BTH + RETH）' },
      title: 'RDMA Transport Engine：构造 READ 请求',
      desc: '传输引擎识别 READ 操作，生成只带远端地址、RKey 与长度的请求报文（蓝色），并分配 PSN。',
      act: '构造 READ 请求报文', src: 'SQ · WQE'
    },
    {
      name: '请求报文发出', ph: 'req', dur: 3.8, side: 'local', lc: 'req', op: 'READ REQ',
      mods: ['tx', 'net'], subs: [['tx.pkt', 'req'], ['tx.q', 'queue'], ['net.mac', 'net'], ['net.port', 'net']], links: ['te-tx', 'tx-net'],
      flows: [
        { path: 'L.te2tx', color: 'req', kind: 'packet', n: 1, speed: 1, trav: 1.0, delay: 0.05, scale: 0.85 },
        { path: 'L.netOut', color: 'req', kind: 'packet', n: 2, speed: 1, trav: 1.3, stag: 0.26, delay: 0.25, scale: 0.85 }
      ],
      co: { mod: 'net', name: 'NETWORK INTERFACE', act: '蓝色 READ 请求报文发出' },
      title: 'TX + 网络接口：READ 请求发出',
      desc: '请求报文很小，经 TX 队列与网络接口以蓝色小包发出。这是 READ 的第一段：本端 RNIC → 远端 RNIC。',
      act: 'READ 请求报文发出', src: 'RDMA Transport Engine'
    },
    {
      name: '远端 RX 收请求', ph: 'req', dur: 3.8, side: 'remote', lc: 'req', op: 'READ REQ',
      mods: ['rx', 'net'], subs: [['rx.buf', 'req'], ['rx.prs', 'rnic'], ['rx.lkp', 'rnic'], ['net.mac', 'net'], ['net.port', 'net']], links: ['rx-net'],
      flows: [{ path: 'L.netIn', color: 'req', kind: 'packet', n: 2, speed: 1, trav: 1.4, stag: 0.26, scale: 0.85 }],
      co: { mod: 'rx', name: 'RX PROCESSING', act: '远端 RX 收到 READ 请求 · 查 QP' },
      title: 'RX Processing：远端收到 READ 请求',
      desc: '蓝色请求包进入远端 RX Buffer，解析后按 QPN 找到 QP 上下文，识别出这是一次 RDMA READ。',
      act: '远端接收 READ 请求 · 查 QP', src: '网络端口 · 请求端发出'
    },
    {
      name: '远端 RKey 校验', ph: 'req', dur: 3.8, side: 'remote', lc: 'rnic', op: 'READ REQ',
      mods: ['mp', 'rx'], subs: [['mp.rk', 'net'], ['mp.mr', 'rnic'], ['rx.dsp', 'rnic']], links: ['mp-rx'],
      flows: [{ path: 'L.rx2mp', color: 'rnic', kind: 'bead', n: 2, speed: 1, trav: 1.35, stag: 0.22 }],
      co: { mod: 'mp', name: 'MEMORY PROTECTION', act: '校验 RKey 与读权限 · 通过' },
      title: 'Memory Protection：校验 RKey',
      desc: '远端网卡用请求里的 RKey 查 MR 表，确认这块内存允许被该 QP 读取；通过才允许 DMA 读取。',
      act: '校验 RKey 与读权限 · 通过', src: '远端 MR 表'
    },
    {
      name: '远端 DMA 读 DRAM', ph: 'data', dur: 4.4, side: 'remote', lc: 'dma', op: 'READ REQ',
      mods: ['dma', 'pcie'], subs: [['dma.rd', 'dma'], ['dma.q', 'dma'], ['pcie.rd', 'dma']], links: ['pcie-dma'],
      flows: [{ path: 'L.dmaIn', color: 'dma', kind: 'block', n: 4, speed: 1, trav: 1.45, stag: 0.17 }],
      co: { mod: 'dma', name: 'DMA ENGINE', act: 'Reading Remote KV · 读取远端 DRAM' },
      title: '远端 DMA：读取 DRAM 中的 KV',
      desc: '远端 DMA Engine 经 PCIe 的 DMA Read 通道从远端 DRAM 读出 KV（橙色块）。READ 的远端付出一次内存读。',
      act: 'Reading Remote KV · 读取远端 DRAM', src: '远端 DRAM（Server B）'
    },
    {
      name: '远端 TX 发回 KV', ph: 'data', dur: 4.2, side: 'remote', lc: 'net', op: 'READ RESP',
      mods: ['tx', 'te', 'net'], subs: [['te.op', 'net'], ['tx.q', 'net'], ['tx.sch', 'net'], ['tx.pkt', 'net'], ['net.port', 'net']], links: ['dma-te', 'te-tx', 'tx-net'],
      flows: [
        { path: 'L.tx2net', color: 'net', kind: 'packet', n: 3, speed: 1, trav: 1.3, stag: 0.18 },
        { path: 'L.netOut', color: 'net', kind: 'packet', n: 4, speed: 1, trav: 1.4, stag: 0.16, delay: 0.25 }
      ],
      co: { mod: 'tx', name: 'TX · SEND KV', act: '组织响应报文 · 把 KV 发回请求端' },
      title: '远端 TX：把 KV 数据发回',
      desc: '远端传输引擎把读出的 KV 组织成 READ 响应报文，经 TX 队列与网络接口发回。数据方向反转为 远端 → 本端。',
      act: '组织响应报文 · 把 KV 发回', src: 'DMA 读出的 KV'
    },
    {
      name: '本端 RX 收 KV', ph: 'data', dur: 4.2, side: 'local', lc: 'net', op: 'READ',
      mods: ['rx', 'net'], subs: [['rx.buf', 'net'], ['rx.prs', 'rnic'], ['net.mac', 'net'], ['net.port', 'net']], links: ['rx-net'],
      flows: [{ path: 'L.netIn', color: 'net', kind: 'packet', n: 5, speed: 1, trav: 1.5, stag: 0.16 }],
      co: { mod: 'rx', name: 'RX PROCESSING', act: '本端 RX 收到返回的 KV 数据' },
      title: 'RX Processing：本端收到 KV 数据',
      desc: '绿色 KV 数据包回到请求端网卡的 RX Buffer，解析并匹配到对应的 QP 与本地目的缓冲区。',
      act: '本端接收返回的 KV 数据', src: '网络端口 · 远端发回'
    },
    {
      name: 'DMA 写本端 DRAM', ph: 'data', dur: 4.4, side: 'local', lc: 'dma', op: 'READ',
      mods: ['dma', 'pcie'], subs: [['dma.wr', 'dma'], ['dma.done', 'done'], ['pcie.wr', 'dma'], ['rx.dsp', 'dma']], links: ['dma-rx', 'pcie-dma'],
      flows: [
        { path: 'L.rx2dma', color: 'dma', kind: 'block', n: 2, speed: 1, trav: 1.1, stag: 0.22 },
        { path: 'L.dmaOut', color: 'dma', kind: 'block', n: 4, speed: 1, trav: 1.45, stag: 0.18, delay: 0.3 }
      ],
      co: { mod: 'dma', name: 'DMA ENGINE', act: 'Writing Local DRAM · 写入本端 DRAM' },
      title: 'DMA Engine：写入本端 DRAM',
      desc: '请求端 DMA Engine 的写控制器经 PCIe 的 DMA Write 通道，把 KV 写入本端 DRAM 的目的地址（橙色块）。',
      act: 'Writing Local DRAM · 写入本端 DRAM', src: 'RX 数据 · 本端 DRAM'
    },
    {
      name: 'CQE 完成', ph: 'done', dur: 3.8, side: 'local', lc: 'done', op: 'READ',
      mods: ['qm', 'te'], subs: [['qm.cq', 'done'], ['te.ack', 'done']], links: ['qm-te'],
      flows: [{ path: 'L.ackIn', color: 'done', kind: 'bead', n: 3, speed: 1, trav: 2.3, stag: 0.24 }],
      co: { mod: 'qm', name: 'COMPLETION · CQE', act: '写入 CQE · READ 完成' },
      title: '完成：写入 CQE',
      desc: 'KV 在本端落地后，完成逻辑在 CQ 写入 CQE（白色），主机得知 READ 完成。',
      act: '写入 CQE · READ 完成', src: '本地 DMA 完成状态'
    }
  ];

  function curNicSteps() {
    if (nic.mode === 'write') return NIC_WRITE;
    if (nic.mode === 'read') return NIC_READ;
    return null;
  }

  function refreshNicCallouts() {
    if (nic.mode === 'struct') {
      if (nic.sel) {
        var M = LM[nic.sel];
        nicCallouts = [{ id: 'n0', name: M.en, act: M.role, cls: M.color, mod: nic.sel, dx: 0, dy: -96,
          anc: (function (k) { return function () { return modAnc(k, 0.85); }; })(nic.sel) }];
      } else nicCallouts = [];
      return;
    }
    var st = curNicSteps()[nic.step];
    var mc = st.co.mod;
    nicCallouts = [{
      id: 'n0', name: st.co.name, act: st.co.act, cls: st.co.cls || LM[mc].color, mod: mc,
      dx: st.co.dx || 0, dy: st.co.dy === undefined ? -96 : st.co.dy,
      anc: (function (k) { return function () { return modAnc(k, 0.9); }; })(mc)
    }];
  }

  function setNicStep(i, keepPlay) {
    var steps = curNicSteps();
    if (!steps) return;
    nic.step = Math.max(0, Math.min(steps.length - 1, i));
    nic.t = 0;
    if (!keepPlay) nic.playing = false;
    var st = steps[nic.step];
    var onMap = {};
    LAB_KEYS.forEach(function (k) { HL.off(k); });
    st.mods.forEach(function (k) { onMap[k] = COL[LM[k].color]; });
    (st.subs || []).forEach(function (it) { onMap[it[0]] = COL[it[1]]; });
    (st.links || []).forEach(function (l) { onMap['lk:' + l] = COL[st.lc || 'pcie']; });
    Object.keys(onMap).forEach(function (k) { HL.on(k, onMap[k]); });
    lFlows = buildFlows(st.flows, gfx.labFlow);
    if (st.op && LM.te.opPlate) setPlateText(LM.te.opPlate, st.op, st.op.indexOf('RESP') >= 0 ? '#9df0c8' : (st.op.indexOf('REQ') >= 0 ? '#9fc6ff' : '#dcd0ff'));
    refreshNicCallouts();
    syncSegs(); renderNicSide(); syncPlayUI();
  }

  function setNicMode(m) {
    nic.mode = m; nic.step = 0; nic.t = 0; nic.playing = (m !== 'struct');
    if (m === 'struct') {
      nic.playing = false;
      LAB_KEYS.forEach(function (k) { HL.off(k); });
      clearGroup(gfx.labFlow); lFlows = [];
      if (LM.te.opPlate) setPlateText(LM.te.opPlate, 'WRITE', '#dcd0ff');
      refreshNicCallouts();
      syncSegs(); renderNicSide(); syncPlayUI();
      tweenCam(LABVIEWS.all, 0.9);
    } else {
      setNicStep(0, true);
    }
    buildTimeline();
    syncNicTabs(); syncLidBtn();
  }

  function advanceNic(dt) {
    var steps = curNicSteps();
    if (!steps) return;
    var st = steps[nic.step];
    nic.t += dt * world.speed / st.dur;
    if (nic.t >= 1) {
      if (nic.step < steps.length - 1) setNicStep(nic.step + 1, true);
      else { nic.t = 1; nic.playing = false; syncPlayUI(); }
    }
    syncSegs();
  }

  function syncNicTabs() {
    root.querySelectorAll('#r5-nic-tabs button').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-nmode') === nic.mode);
    });
  }
  function syncLidBtn() {
    var b = qs('#r5-explode');
    if (b) { b.classList.toggle('is-active', nic.exploded); b.textContent = nic.exploded ? '拆解视图' : '合拢视图'; }
  }

  /* ---- 右侧说明（NIC）---- */
  function renderNicSide() {
    var k = qs('#r5-nkicker'), t = qs('#r5-ntitle'), d = qs('#r5-ndesc'), h = qs('#r5-nhw'), mc = qs('#r5-modcard');
    if (!k) return;
    var sideName = nic.side === 'A' ? 'SERVER A · 请求端' : 'SERVER B · 远端';
    if (nic.mode === 'struct') {
      k.innerHTML = 'RNIC 内部结构 · ' + sideName;
      t.textContent = '七大功能区域 + 网络接口';
      d.innerHTML = '这里是通用 RDMA RNIC 的<b>逻辑功能架构</b>（模块位置不代表真实芯片物理布局）。点击任一 3D 模块看职责与当前状态，或切换到 <b>RDMA WRITE / READ</b> 看模块接力。';
      h.innerHTML = '';
    } else {
      var steps = curNicSteps(), st = steps[nic.step];
      var sSide = st.side === 'remote' ? '远端 RNIC 视角' : '本端 RNIC 视角';
      k.innerHTML = '当前阶段 · ' + ('0' + (nic.step + 1)).slice(-2) + ' / ' + ('0' + steps.length).slice(-2) + ' · <b>' + sSide + '</b>';
      t.textContent = st.title;
      d.innerHTML = st.desc;
      h.innerHTML = st.mods.map(function (mk) {
        return '<span class="r5-chip c-' + LM[mk].color + '"><i></i>' + LM[mk].en + '</span>';
      }).join('');
    }
    if (nic.sel && LM[nic.sel]) {
      var M = LM[nic.sel];
      var cur = nic.mode === 'struct' ? null : curNicSteps()[nic.step];
      var busy = !!(cur && cur.mods.indexOf(nic.sel) >= 0);
      mc.hidden = false;
      mc.innerHTML =
        '<h4>' + M.en + '<small>' + M.cn + '</small></h4>' +
        '<p>' + M.desc + '</p>' +
        '<dl>' +
          '<dt>当前任务</dt><dd class="' + (busy ? 'is-busy' : 'is-idle') + '">' + (busy ? cur.act : '空闲待命') + '</dd>' +
          '<dt>数据来源</dt><dd>' + (busy ? (cur.src || '—') : '—') + '</dd>' +
          '<dt>执行状态</dt><dd class="' + (busy ? 'is-busy' : 'is-idle') + '">' + (busy ? 'BUSY · 处理中' : 'IDLE · 空闲') + '</dd>' +
        '</dl>';
    } else if (mc) { mc.hidden = true; mc.innerHTML = ''; }
  }

  function focusModule(key) {
    var M = LM[key];
    if (!M) return;
    M.group.updateMatrixWorld(true);
    var c = M.group.localToWorld(new T.Vector3(0, M.def.h * 0.5 + 0.1, 0));
    var dist = key === 'dma' ? 9.8 : (key === 'pcie' ? 11.2 : (key === 'te' ? 8.8 : 10.2));
    tweenCam({ p: [c.x + 2.4, c.y + dist * 0.66, c.z + dist * 0.82], t: [c.x, c.y + 0.15, c.z] }, 0.85);
  }

  function selectModule(key) {
    if (!key || !LM[key]) { nic.sel = null; renderNicSide(); refreshNicCallouts(); tweenCam(LABVIEWS.all, 0.8); return; }
    nic.sel = key;
    renderNicSide(); refreshNicCallouts();
    focusModule(key);
  }

  /* ============================================================
   * 10. 悬浮标注 / 引线 / 模块标签
   * ============================================================ */
  var calloutPool = {};
  var labelFrame = 0;
  var nicTags = {};

  function getCallout(id) {
    var c = calloutPool[id];
    if (c) return c;
    var el = document.createElement('div');
    el.className = 'r5-callout';
    el.innerHTML = '<b></b><span></span>';
    qs('#r5-labels').appendChild(el);
    var g = document.createElementNS(SVGNS, 'g');
    g.style.opacity = '0';
    var line = document.createElementNS(SVGNS, 'line');
    line.setAttribute('stroke-width', '1.35');
    var halo = document.createElementNS(SVGNS, 'circle');
    halo.setAttribute('r', '8');
    halo.setAttribute('fill', 'none');
    halo.setAttribute('stroke-width', '1.1');
    var dot = document.createElementNS(SVGNS, 'circle');
    dot.setAttribute('r', '3.4');
    g.appendChild(line); g.appendChild(halo); g.appendChild(dot);
    qs('#r5-leaders').appendChild(g);
    calloutPool[id] = c = { el: el, g: g, line: line, dot: dot, halo: halo, nameEl: el.children[0], actEl: el.children[1], w: 0, h: 0, txt: '', last: -1 };
    return c;
  }

  function updateOverlays() {
    labelFrame++;
    var list = view === 'world' ? worldCallouts : nicCallouts;
    var usedMod = {}, rects = [];
    var W_ = W, H_ = H;
    var sideW = W_ > 1080 ? 286 : 24;
    var topPad = view === 'nic' ? 74 : 92;
    var botPad = 96;
    var v = new T.Vector3();
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      var co = getCallout(c.id);
      co.last = labelFrame;
      var p = c.anc();
      v.copy(p).project(camera);
      if (v.z > 1 || v.x < -1.2 || v.x > 1.2 || v.y < -1.2 || v.y > 1.2) {
        co.el.setAttribute('data-on', '0'); co.g.style.opacity = '0';
        continue;
      }
      var ax = (v.x * 0.5 + 0.5) * W_, ay = (-v.y * 0.5 + 0.5) * H_;
      var key = c.name + '|' + c.act + '|' + c.cls;
      if (co.txt !== key) {
        co.txt = key;
        co.nameEl.textContent = c.name;
        co.actEl.textContent = c.act || '';
        co.el.className = 'r5-callout c-' + (c.cls || 'rnic') + (c.act ? '' : ' is-solo');
        co.w = co.el.offsetWidth || 150;
        co.h = co.el.offsetHeight || 44;
      }
      var minX = 88, maxX = W_ - sideW - 78;
      if (maxX < minX) maxX = minX;
      var lx = ax + (c.dx || 0), ly = ay + (c.dy === undefined ? -100 : c.dy);
      lx = Math.max(minX + co.w / 2, Math.min(maxX - co.w / 2, lx));
      ly = Math.max(topPad + co.h / 2, Math.min(H_ - botPad - co.h / 2, ly));
      co.el.style.transform = 'translate(-50%,-50%) translate(' + lx.toFixed(1) + 'px,' + ly.toFixed(1) + 'px)';
      co.el.setAttribute('data-on', '1');
      var ex = Math.max(lx - co.w / 2, Math.min(lx + co.w / 2, ax));
      var ey = Math.max(ly - co.h / 2, Math.min(ly + co.h / 2, ay));
      // 锚点落在标签内部时，把线拉到最近边
      if (ex === ax && ey === ay) {
        if (ax - lx > co.w / 2 - 6) ex = lx + co.w / 2; else if (lx - ax > co.w / 2 - 6) ex = lx - co.w / 2;
        if (ay - ly > co.h / 2 - 6) ey = ly + co.h / 2; else if (ly - ay > co.h / 2 - 6) ey = ly - co.h / 2;
      }
      var col = CSSHEX[c.cls] || CSSHEX.rnic;
      co.line.setAttribute('x1', ax.toFixed(1)); co.line.setAttribute('y1', ay.toFixed(1));
      co.line.setAttribute('x2', ex.toFixed(1)); co.line.setAttribute('y2', ey.toFixed(1));
      co.line.setAttribute('stroke', col);
      co.dot.setAttribute('cx', ax.toFixed(1)); co.dot.setAttribute('cy', ay.toFixed(1)); co.dot.setAttribute('fill', col);
      co.halo.setAttribute('cx', ax.toFixed(1)); co.halo.setAttribute('cy', ay.toFixed(1)); co.halo.setAttribute('stroke', col);
      co.g.style.opacity = '1';
      rects.push({ x: lx, y: ly, w: co.w, h: co.h });
      if (c.mod) usedMod[c.mod] = true;
    }
    for (var id in calloutPool) {
      var cc = calloutPool[id];
      if (cc.last !== labelFrame) { cc.el.setAttribute('data-on', '0'); cc.g.style.opacity = '0'; }
    }
    /* 网卡视图的模块名标签 */
    for (var k in nicTags) {
      var tag = nicTags[k];
      if (view !== 'nic') { tag.setAttribute('data-on', '0'); continue; }
      var pr = modAnc(k, 1.32);
      v.copy(pr).project(camera);
      var on = v.z < 1 && v.x > -1.1 && v.x < 1.1 && v.y > -1.1 && v.y < 1.1;
      var hide = usedMod[k] || k === nic.sel;
      if (on && !hide) {
        var tx = Math.max(70, Math.min(W_ - sideW - 60, (v.x * 0.5 + 0.5) * W_));
        var ty = Math.max(topPad + 12, Math.min(H_ - botPad - 14, (-v.y * 0.5 + 0.5) * H_));
        var tw = tag._w || (tag._w = tag.offsetWidth || 150), th = tag._h || (tag._h = tag.offsetHeight || 22);
        var clash = false;
        for (var q = 0; q < rects.length; q++) {
          var rr = rects[q];
          if (Math.abs(tx - rr.x) < (tw + rr.w) / 2 + 8 && Math.abs(ty - rr.y) < (th + rr.h) / 2 + 4) { clash = true; break; }
        }
        if (clash) { tag.setAttribute('data-on', '0'); continue; }
        tag.style.transform = 'translate(-50%,-50%) translate(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px)';
        var st = curNicSteps();
        var act = (nic.mode !== 'struct' && st && st[nic.step].mods.indexOf(k) >= 0);
        tag.setAttribute('data-on', '1');
        tag.classList.toggle('is-on', !!act);
        tag.classList.toggle('is-dim', nic.mode !== 'struct' && !act);
      } else {
        tag.setAttribute('data-on', '0');
      }
    }
  }

  /* ============================================================
   * 11. 相机
   * ============================================================ */
  function tweenCam(v, dur) {
    if (!v) return;
    cam.tween = {
      p0: camera.position.clone(), t0: controls.target.clone(),
      p1: new T.Vector3(v.p[0], v.p[1], v.p[2]), t1: new T.Vector3(v.t[0], v.t[1], v.t[2]),
      k: 0, dur: dur || 1.0
    };
  }
  function camJump() {
    if (!cam.tween) return;
    camera.position.copy(cam.tween.p1);
    controls.target.copy(cam.tween.t1);
    controls.update();
    cam.tween = null;
  }
  function updateCamera(dt) {
    if (!cam.tween) { controls.update(); return; }
    var tw = cam.tween;
    tw.k += dt / tw.dur;
    var k = Math.min(1, tw.k);
    var e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    camera.position.lerpVectors(tw.p0, tw.p1, e);
    controls.target.lerpVectors(tw.t0, tw.t1, e);
    controls.update();
    if (k >= 1) cam.tween = null;
  }
  function focusTo(name, soft) {
    tweenCam(VIEWS[name] || VIEWS.overview, soft ? 0.85 : 1.05);
    root.querySelectorAll('#r5-tools [data-view]').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-view') === name);
    });
  }

  /* ============================================================
   * 12. 进入 / 退出 网卡内部视图
   * ============================================================ */
  function enterNic(side) {
    if (view === 'nic') return;
    view = 'nic'; nic.side = side === 'B' ? 'B' : 'A'; nic.sel = null;
    world.playing = false;
    root.classList.add('is-nic');
    gfx.worldGroup.visible = false; gfx.labGroup.visible = true;
    worldCallouts = []; nicCallouts = [];
    clearGroup(gfx.wFlow); wFlows = [];
    qs('#r5-nic-name').textContent = (nic.side === 'A' ? 'SERVER A · REQUESTER' : 'SERVER B · REMOTE MEMORY') + ' · RNIC';
    nic.exploded = true; lab.lift = 0; lab.lidY = 5.4; lab.lidOp = 0;
    MOD_DEFS.forEach(function (d) { LM[d.key].group.position.y = 0; });
    setNicMode('struct');
    tweenCam(LABVIEWS.all, 1.05);
    syncPlayUI();
  }

  function exitNic(fromMode) {
    if (view !== 'nic') return;
    view = 'world'; nic.playing = false; nic.sel = null; nicCallouts = [];
    LAB_KEYS.forEach(function (k) { HL.off(k); });
    clearGroup(gfx.labFlow); lFlows = [];
    root.classList.remove('is-nic');
    gfx.labGroup.visible = false; gfx.worldGroup.visible = true;
    if (!fromMode) {
      tweenCam(VIEWS.overview, 1.0);
      focusTo('overview', true);
      if (world.mode === 'write' || world.mode === 'read') setWorldStep(world.step, false);
      else if (world.mode === 'conc') { buildTimeline(); if (conc) conc._sig = ''; renderWorldSide(); syncPlayUI(); }
      else { buildTimeline(); renderWorldSide(); syncPlayUI(); }
      syncModeBadge(); syncModeBtns();
    }
  }

  /* ============================================================
   * 13. 时间线 / 播放控制
   * ============================================================ */
  var timelineSegs = [];
  function timelineSpec() {
    if (view === 'nic') {
      if (nic.mode === 'struct') return { idle: '内部结构视图 · 点击模块看职责，或切换到 RDMA WRITE / READ 观看模块接力' };
      var nst = curNicSteps();
      return { segs: nst.map(function (s) { return { label: s.name, ph: s.ph }; }) };
    }
    if (world.mode === 'idle') return { idle: '初始化完成 · 选择上方演示模式开始：RDMA WRITE / RDMA READ / 并发竞争' };
    if (world.mode === 'conc') return { conc: true, segs: [{ label: 'Flow 注入', ph: 'w' }, { label: 'TX 竞争', ph: 'w' }, { label: '链路传输', ph: 'w' }, { label: 'RX 汇聚', ph: 'w' }] };
    var st = curSteps();
    return { segs: st.map(function (s) { return { label: s.name, ph: s.ph }; }) };
  }
  function buildTimeline() {
    var track = qs('#r5-track');
    if (!track) return;
    var spec = timelineSpec();
    timelineSegs = [];
    if (spec.idle) {
      track.className = 'r5-track is-idle';
      track.innerHTML = '<span>' + spec.idle + '</span>';
      return;
    }
    track.className = 'r5-track';
    track.innerHTML = spec.segs.map(function (s, i) {
      var cls = s.ph === 'req' ? ' is-req' : (s.ph === 'data' ? ' is-data' : '');
      return '<div class="r5-seg' + cls + '" data-i="' + i + '"><u><i></i></u><em>' + s.label + '</em></div>';
    }).join('');
    Array.prototype.forEach.call(track.children, function (el, i) {
      timelineSegs.push(el);
      el.addEventListener('click', function () { gotoIndex(i); });
    });
    syncSegs();
  }
  function gotoIndex(i) {
    if (view === 'world') {
      if (world.mode === 'conc' && conc) {
        world.playing = false;
        concSeek(Math.max(0.01, Math.min(CONC_CFG.total - 0.3, (i + 0.5) * CONC_CFG.total / 4)));
        if (conc.done >= 5) conc.finished = true;
        concLayout(); renderConcSide(); syncPlayUI();
      } else if (curSteps()) setWorldStep(i, false);
    } else if (nic.mode !== 'struct') setNicStep(i, false);
  }
  function syncSegs() {
    if (!timelineSegs.length) return;
    var n = timelineSegs.length, i, el, fill;
    if (view === 'world' && world.mode === 'conc' && conc) {
      var frac = Math.min(0.999, conc.t / CONC_CFG.total) * n;
      for (i = 0; i < n; i++) {
        el = timelineSegs[i];
        fill = Math.max(0, Math.min(1, frac - i));
        el.querySelector('i').style.width = (fill * 100).toFixed(1) + '%';
        el.classList.toggle('is-active', Math.floor(frac) === i && conc.done < 5);
      }
      return;
    }
    var cur = view === 'world' ? world : nic;
    for (i = 0; i < n; i++) {
      el = timelineSegs[i];
      fill = i < cur.step ? 1 : (i === cur.step ? cur.t : 0);
      el.querySelector('i').style.width = (Math.max(0, Math.min(1, fill)) * 100).toFixed(1) + '%';
      el.classList.toggle('is-active', i === cur.step);
    }
  }
  function syncPlayUI() {
    var playing = view === 'world' ? (world.mode !== 'idle' && world.playing) : (nic.mode !== 'struct' && nic.playing);
    var bar = qs('#r5-bar');
    if (bar) bar.classList.toggle('is-playing', playing);
  }
  function togglePlay() {
    if (view === 'world') {
      if (world.mode === 'idle') return;
      if (world.mode === 'conc') {
        if (conc && (conc.finished || conc.t >= CONC_CFG.total)) { concReset(); concLayout(); }
        world.playing = !world.playing;
      } else {
        var steps = curSteps();
        if (!world.playing && world.step === steps.length - 1 && world.t >= 0.99) { setWorldStep(0, true); world.playing = true; }
        else world.playing = !world.playing;
        var st = curSteps()[world.step];
        if (world.playing && world.t >= 0.99) world.t = 0;
      }
    } else {
      if (nic.mode === 'struct') return;
      var ns = curNicSteps();
      if (!nic.playing && nic.step === ns.length - 1 && nic.t >= 0.99) { setNicStep(0, true); nic.playing = true; }
      else nic.playing = !nic.playing;
    }
    syncPlayUI();
  }
  function stepActive(dir) {
    if (view === 'world') {
      if (world.mode === 'conc' && conc) {
        world.playing = false;
        var tgt = Math.max(0.02, Math.min(CONC_CFG.total - 0.2, conc.t + dir * 1.5));
        concSeek(tgt);
        if (conc.done >= 5) conc.finished = true;
        concLayout(); renderConcSide(); syncPlayUI();
        return;
      }
      if (!curSteps()) return;
      setWorldStep(world.step + dir, false);
    } else {
      if (nic.mode === 'struct') return;
      setNicStep(nic.step + dir, false);
    }
  }
  function resetActive() {
    if (view === 'world') {
      if (world.mode === 'conc' && conc) {
        world.playing = false; world.t = 0;
        concReset(); concLayout(); renderConcSide(); syncPlayUI();
        return;
      }
      if (!curSteps()) return;
      setWorldStep(world.step, false);
    } else {
      if (nic.mode === 'struct') return;
      setNicStep(nic.step, false);
    }
  }

  /* ============================================================
   * 14. 页面 DOM
   * ============================================================ */
  function chrome() {
    var legend = [['cpu', 'CPU 控制 / 提交'], ['pcie', 'PCIe 传输'], ['rnic', 'RNIC 内部处理'], ['dma', 'DMA 内存访问'], ['net', '网络传输'], ['queue', '队列等待 / 竞争'], ['done', '操作完成']]
      .map(function (it) {
        return '<div><i style="background:' + CSSHEX[it[0]] + ';color:' + CSSHEX[it[0]] + '"></i>' + it[1] + '</div>';
      }).join('');

    root.innerHTML =
      '<div class="r5-canvas" id="r5-canvas"></div>' +
      '<div class="r5-labels" id="r5-labels">' +
        '<svg class="r5-leaders" id="r5-leaders" xmlns="http://www.w3.org/2000/svg"></svg>' +
        '<div id="r5-tags"></div>' +
      '</div>' +
      '<header class="r5-head">' +
        '<div class="r5-eyebrow">RDMA HARDWARE LAB · DUAL-NODE 3D HARDWARE + RNIC</div>' +
        '<div class="r5-mode"><i class="r5-mode-dot"></i><span class="r5-mode-text" id="r5-mode-text">初始化 · 待机</span><small id="r5-mode-sub">SELECT A DEMO MODE</small></div>' +
      '</header>' +
      '<nav class="r5-modes" id="r5-modes" aria-label="演示模式">' +
        '<button type="button" data-mode="init" class="is-active"><i>INIT</i>初始化</button>' +
        '<button type="button" data-mode="write"><i>WRITE</i>RDMA WRITE</button>' +
        '<button type="button" data-mode="read"><i>READ</i>RDMA READ</button>' +
        '<button type="button" data-mode="conc"><i>CONC</i>并发竞争</button>' +
      '</nav>' +
      '<div class="r5-tools" id="r5-tools">' +
        '<button type="button" data-view="overview" class="is-active">总览</button>' +
        '<button type="button" data-view="A">Server A</button>' +
        '<button type="button" data-view="B">Server B</button>' +
      '</div>' +
      '<aside class="r5-side" id="r5-side">' +
        '<div class="r5-side-kicker" id="r5-kicker">系统待机 · STANDBY</div>' +
        '<div class="r5-side-title" id="r5-stitle">选择一种演示模式</div>' +
        '<p class="r5-side-desc" id="r5-sdesc"></p>' +
        '<div class="r5-side-hw" id="r5-shw"></div>' +
        '<div class="r5-legend" id="r5-slegend">' + legend + '</div>' +
      '</aside>' +
      '<aside class="r5-nicside" id="r5-nicside">' +
        '<div class="r5-side-kicker" id="r5-nkicker"></div>' +
        '<div class="r5-side-title" id="r5-ntitle"></div>' +
        '<p class="r5-side-desc" id="r5-ndesc"></p>' +
        '<div class="r5-side-hw" id="r5-nhw"></div>' +
        '<div class="r5-modcard" id="r5-modcard" hidden></div>' +
        '<div class="r5-legend">' + legend + '</div>' +
      '</aside>' +
      '<div class="r5-hint" id="r5-hint"><b>提示</b> 点击任一服务器上的 RNIC → 进入 3D 网卡内部；拖拽旋转、滚轮缩放</div>' +
      '<footer class="r5-bar" id="r5-bar">' +
        '<button type="button" class="r5-play" id="r5-play" title="播放 / 暂停"><span class="play">▶</span><span class="pause">❚❚</span></button>' +
        '<button type="button" class="r5-skip" id="r5-prev" title="上一步">◀|</button>' +
        '<button type="button" class="r5-skip" id="r5-next" title="下一步">|▶</button>' +
        '<button type="button" class="r5-reset" id="r5-reset" title="重置当前模式">↺</button>' +
        '<div class="r5-track is-idle" id="r5-track"></div>' +
        '<div class="r5-speed" id="r5-speed">' +
          '<button type="button" data-sp="0.6">0.6×</button>' +
          '<button type="button" data-sp="1" class="is-active">1×</button>' +
          '<button type="button" data-sp="1.6">1.6×</button>' +
        '</div>' +
      '</footer>' +
      '<div class="r5-nic-ui" id="r5-nic-ui">' +
        '<div class="r5-nic-left">' +
          '<button type="button" class="r5-back" id="r5-back">← 返回两节点</button>' +
          '<div class="r5-nic-title"><b id="r5-nic-name">RNIC</b><span>内部硬件结构 · 通用 RDMA RNIC 逻辑功能分区（非物理芯片布局）</span></div>' +
        '</div>' +
        '<div class="r5-nic-tabs" id="r5-nic-tabs">' +
          '<button type="button" data-nmode="struct" class="is-active">内部结构</button>' +
          '<button type="button" data-nmode="write">RDMA WRITE</button>' +
          '<button type="button" data-nmode="read">RDMA READ</button>' +
        '</div>' +
        '<div class="r5-nic-tools">' +
          '<button type="button" id="r5-explode" class="is-active">拆解视图</button>' +
          '<button type="button" id="r5-allview">整体视角</button>' +
        '</div>' +
      '</div>';

    /* ---- 绑定 ---- */
    root.querySelectorAll('#r5-modes button').forEach(function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode')); });
    });
    root.querySelectorAll('#r5-tools [data-view]').forEach(function (b) {
      b.addEventListener('click', function () { focusTo(b.getAttribute('data-view'), true); });
    });
    qs('#r5-play').addEventListener('click', togglePlay);
    qs('#r5-prev').addEventListener('click', function () { stepActive(-1); });
    qs('#r5-next').addEventListener('click', function () { stepActive(1); });
    qs('#r5-reset').addEventListener('click', resetActive);
    root.querySelectorAll('#r5-speed button').forEach(function (b) {
      b.addEventListener('click', function () {
        root.querySelectorAll('#r5-speed button').forEach(function (x) { x.classList.remove('is-active'); });
        b.classList.add('is-active');
        world.speed = parseFloat(b.getAttribute('data-sp')) || 1;
      });
    });
    qs('#r5-back').addEventListener('click', function () { exitNic(false); });
    root.querySelectorAll('#r5-nic-tabs button').forEach(function (b) {
      b.addEventListener('click', function () { setNicMode(b.getAttribute('data-nmode')); });
    });
    qs('#r5-explode').addEventListener('click', function () {
      nic.exploded = !nic.exploded; syncLidBtn();
      if (nic.mode === 'struct') { selectModule(null); }
    });
    qs('#r5-allview').addEventListener('click', function () {
      nic.sel = null; renderNicSide(); refreshNicCallouts(); tweenCam(LABVIEWS.all, 0.85);
    });
    // 模块名标签
    var host = qs('#r5-tags');
    MOD_DEFS.forEach(function (d) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'r5-tag'; b.setAttribute('data-mod', d.key);
      b.innerHTML = '<b>' + d.en + '</b>';
      b.addEventListener('click', function (e) { e.stopPropagation(); selectModule(d.key); });
      host.appendChild(b);
      nicTags[d.key] = b;
    });
  }

  /* ============================================================
   * 15. 交互（画布点击 / 悬停 / 键盘）
   * ============================================================ */
  function pickOf(obj) {
    var o = obj;
    while (o) { if (o.userData && o.userData.pick) return o.userData.pick; o = o.parent; }
    return null;
  }
  function modOf(obj) {
    var o = obj;
    while (o) { if (o.userData && o.userData.mod) return o.userData.mod; o = o.parent; }
    return null;
  }
  function doHover() {
    var el = renderer.domElement;
    if (!pointer.inside) return;
    var r = el.getBoundingClientRect();
    ndc.x = ((pointer.x - r.left) / r.width) * 2 - 1;
    ndc.y = -((pointer.y - r.top) / r.height) * 2 + 1;
    ray.setFromCamera(ndc, camera);
    var cur = '';
    if (view === 'nic') {
      if (ray.intersectObjects(labPick, true).length) cur = 'pointer';
    } else if (ray.intersectObjects(worldPick, true).length) cur = 'pointer';
    if (el.style.cursor !== cur) el.style.cursor = cur;
  }

  function bindCanvas() {
    var el = renderer.domElement;
    var down = { x: 0, y: 0 };
    el.addEventListener('pointermove', function (e) { pointer.x = e.clientX; pointer.y = e.clientY; pointer.inside = true; });
    el.addEventListener('pointerleave', function () { pointer.inside = false; el.style.cursor = ''; });
    el.addEventListener('pointerdown', function (e) { down.x = e.clientX; down.y = e.clientY; });
    el.addEventListener('pointerup', function (e) {
      if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 5) return;
      var r = el.getBoundingClientRect();
      ndc.x = ((e.clientX - r.left) / r.width) * 2 - 1;
      ndc.y = -((e.clientY - r.top) / r.height) * 2 + 1;
      ray.setFromCamera(ndc, camera);
      if (view === 'nic') {
        var hit = ray.intersectObjects(labPick, true);
        if (!hit.length) { if (nic.sel) selectModule(null); return; }
        var mk = modOf(hit[0].object);
        if (mk) selectModule(mk);
        return;
      }
      var h2 = ray.intersectObjects(worldPick, true);
      if (!h2.length) return;
      var pk = pickOf(h2[0].object);
      if (!pk) return;
      if (pk.t === 'nic') { enterNic(pk.s || 'A'); return; }
      if (pk.t === 'srv') focusTo(pk.s === 'B' ? 'B' : 'A', true);
    });
    document.addEventListener('keydown', function (e) {
      if (!active) return;
      if (e.key === 'Escape' || e.key === 'Esc') { if (view === 'nic') exitNic(false); }
      else if (e.key === ' ') {
        var tag = (e.target && e.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        e.preventDefault(); togglePlay();
      } else if (e.key === 'ArrowRight') { stepActive(1); }
      else if (e.key === 'ArrowLeft') { stepActive(-1); }
    });
  }

  /* ============================================================
   * 16. 主循环
   * ============================================================ */
  function animateLabLift(dt) {
    var tgt = nic.mode === 'struct' ? (nic.exploded ? 1.25 : 0) : 0.35;
    lab.lift += (tgt - lab.lift) * Math.min(1, dt * 4.5);
    if (Math.abs(tgt - lab.lift) < 0.002) lab.lift = tgt;
    for (var i = 0; i < MOD_DEFS.length; i++) LM[MOD_DEFS[i].key].group.position.y = lab.lift;
    var closed = nic.mode === 'struct' && !nic.exploded;
    var lidTgtY = closed ? 2.15 : 5.4, lidTgtO = closed ? 1 : 0;
    lab.lidY += (lidTgtY - lab.lidY) * Math.min(1, dt * 4.5);
    lab.lidOp += (lidTgtO - lab.lidOp) * Math.min(1, dt * 5);
    lab.lid.position.y = lab.lidY;
    lab.lidMat.opacity = 0.52 * lab.lidOp;
    lab.lidEdge.material.opacity = 0.8 * lab.lidOp;
    lab.lidPlate.material.opacity = Math.min(1, lab.lidOp);
    lab.lid.visible = lab.lidOp > 0.02;
    var lidTxt = closed ? 'closed' : 'lifted';
    if (lab.lidTxt !== lidTxt) {
      lab.lidTxt = lidTxt;
      setPlateText(lab.lidPlate, closed ? 'RNIC  COVER  ·  CLOSED  ( CUTAWAY HIDDEN )' : 'RNIC  COVER  ·  LIFTED FOR CUTAWAY', closed ? '#9fdfe8' : '#6fc0d0');
    }
  }

  function resetTubes() {
    for (var name in paths) {
      var p0 = paths[name];
      p0.tube.mesh.material.opacity = p0.baseOp;
      p0.tube.mesh.material.color.setHex(p0.baseCol);
    }
  }

  function loop() {
    raf = requestAnimationFrame(loop);
    if (!active) return;
    var dt = Math.min(clock.getDelta(), 0.05);
    time += dt;
    var pulse = 0.78 + 0.22 * Math.sin(time * 4.6);
    if (view === 'world') {
      if (world.mode === 'write' || world.mode === 'read') {
        if (world.playing) advanceWorld(dt);
        var st = curSteps()[world.step];
        updateFlows(wFlows, world.t * st.dur);
      } else if (world.mode === 'conc') {
        if (world.playing && conc) concStep(dt * world.speed);
        if (conc) { concLayout(); renderConcSide(); }
        syncSegs();
      }
    } else {
      if (nic.mode === 'write' || nic.mode === 'read') {
        if (nic.playing) advanceNic(dt);
        var nst = curNicSteps()[nic.step];
        updateFlows(lFlows, nic.t * nst.dur);
      }
      animateLabLift(dt);
      if ((hoverTick++ % 4) === 0) doHover();
    }
    updateCamera(dt);
    HL.anim(dt, pulse);
    renderer.render(scene, camera);
    updateOverlays();
  }

  /* ============================================================
   * 17. 初始化 / URL 参数 / 对外接口
   * ============================================================ */
  function resizeNow() {
    W = root.clientWidth || 1280; H = root.clientHeight || 720;
    if (!renderer) return;
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    renderer.setSize(W, H, false);
  }

  function applyUrl() {
    try {
      var sp = new URLSearchParams(location.search);
      var nicParam = sp.get('nic');
      if (nicParam) {
        var side = (sp.get('nicserver') || (nicParam === 'B' || nicParam === 'b' ? 'B' : 'A')).toUpperCase();
        enterNic(side === 'B' ? 'B' : 'A');
        var nm = sp.get('nicmode');
        if (nm === 'write' || nm === 'read') {
          setNicMode(nm);
          var arr = curNicSteps();
          var ns = parseInt(sp.get('nstep') || '1', 10) - 1;
          if (ns >= 0 && ns < arr.length) setNicStep(ns, false);
          var nt = parseFloat(sp.get('nt') !== null ? sp.get('nt') : sp.get('t'));
          if (nt >= 0 && nt <= 1) { nic.t = nt; syncSegs(); }
          nic.playing = sp.get('paused') === '0';
          syncPlayUI();
          var md = sp.get('module');
          if (md && LM[md]) { nic.sel = md; renderNicSide(); refreshNicCallouts(); focusModule(md); }
        } else {
          var md2 = sp.get('module');
          if (md2 && LM[md2]) { nic.sel = md2; renderNicSide(); refreshNicCallouts(); focusModule(md2); }
          if (sp.get('explode') === '0') { nic.exploded = false; syncLidBtn(); }
          if (sp.get('view') === 'straight') { nic.exploded = false; syncLidBtn(); tweenCam(LABVIEWS.straight, 0.01); }
        }
        if (sp.get('paused') !== '0' || sp.get('jump') === '1') camJump();
        return;
      }
      var mode = sp.get('mode');
      if (mode === 'write' || mode === 'read') {
        setMode(mode);
        var steps = curSteps();
        var s = parseInt(sp.get('step') || '1', 10) - 1;
        if (s >= 0 && s < steps.length) setWorldStep(s, false);
        var t2 = parseFloat(sp.get('t'));
        if (t2 >= 0 && t2 <= 1) { world.t = t2; syncSegs(); }
        world.playing = sp.get('paused') === '0';
        syncPlayUI();
        camJump();
        var vw = sp.get('view');
        if (vw && VIEWS[vw]) { focusTo(vw, false); camJump(); }
      } else if (mode === 'conc') {
        setMode('conc');
        var ct = parseFloat(sp.get('t'));
        if (ct >= 0) { world.playing = false; concSeek(ct); concLayout(); renderConcSide(); syncSegs(); syncPlayUI(); }
        if (sp.get('paused') !== '0') { world.playing = false; syncPlayUI(); }
      }
    } catch (e) {}
  }

  function init() {
    if (ready) return;
    W = root.clientWidth || 1280;
    H = root.clientHeight || 720;
    chrome();
    buildEnv();
    servers.A = buildServer('A', 1, -15.6);
    servers.B = buildServer('B', -1, 15.6);
    buildSwitch();
    buildWorldPaths();
    buildLab();
    gfx.worldGroup.updateMatrixWorld(true);

    controls = new T.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.085;
    controls.minDistance = 6;
    controls.maxDistance = 130;
    controls.maxPolarAngle = Math.PI * 0.495;
    controls.target.set(VIEWS.overview.t[0], VIEWS.overview.t[1], VIEWS.overview.t[2]);

    bindCanvas();
    window.addEventListener('resize', function () { if (ready) resizeNow(); });
    if (window.ResizeObserver) new ResizeObserver(function () { if (ready && root.clientWidth > 0) resizeNow(); }).observe(root);

    setMode('idle');
    resetTubes();
    applyUrl();
    if (view === 'nic') { camJump(); animateLabLift(0.1); lab.lift = lab.lift; }
    ready = true;
    clock.getDelta();
  }

  var API = {
    render: function () {
      root.hidden = false;
      init();
      active = true;
      resizeNow();
      clock.getDelta();
      if (!raf) loop();
    },
    hide: function () {
      root.hidden = true;
      active = false;
      world.playing = false;
      nic.playing = false;
      syncPlayUI();
    },
    onEnter: function () {},
    snap: function (name) {
      if (name && name.indexOf('mod:') === 0) { focusModule(name.slice(4)); camJump(); return; }
      if (name && LABVIEWS[name]) { tweenCam(LABVIEWS[name], 0.01); camJump(); return; }
      var v = VIEWS[name] || VIEWS.overview;
      cam.tween = null;
      camera.position.set(v.p[0], v.p[1], v.p[2]);
      controls.target.set(v.t[0], v.t[1], v.t[2]);
      controls.update();
    },
    debug: function () {
      return {
        view: view, mode: world.mode, step: world.step, t: world.t, playing: world.playing,
        nicMode: nic.mode, nicStep: nic.step, sel: nic.sel, lift: lab.lift,
        conc: conc ? { t: conc.t, done: conc.done, txQ: conc.txQ.length, rxQ: conc.rxQ.length } : null,
        hlOn: Object.keys(HL.nodes).filter(function (k) { return HL.nodes[k].on; })
      };
    },
    enterNic: enterNic, exitNic: exitNic, setMode: setMode, setNicMode: setNicMode
  };

  window.__RDMA5__ = API;
})();
