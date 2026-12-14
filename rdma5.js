/* ============================================================================
 * rdma5.js — 05 / 两节点 KV 传输全过程 · 三维逐跳沙盘
 *
 * 场景：Controller（控制面）→ Prefill 服务器 P0 → [GPU 直连 / CPU 中转] 两条
 *       片内路径 → 源端 RNIC（MR 注册 + QP 建立）→ NS-3 leaf 交换机
 *       → 目标端 RNIC（接收队列）→ Decode 服务器 D1（本地 DRAM / GPU HBM）
 *
 * 数据口径：结构比例、时延、排队为教学示意；标注【实测】的数字来自 E1 实验
 *          （E1-RNIC-smoke-20261211 / E1-CONTROLLER-M0-20261214 的运行记录）。
 *
 * 接入方式与 04 页一致：index.html 内的 #rdma5-view 容器 + window.__RDMA5__。
 * ========================================================================== */
(function () {
  'use strict';
  if (!window.THREE) return;
  var T = window.THREE;
  var root = document.getElementById('rdma5-view');
  if (!root) return;

  /* ============================================================
   * 0. 阶段剧本
   * ============================================================ */
  var STAGES = [
    {
      id: 'rule', n: '01', name: 'Controller 选点', sub: 'CONTROL PLANE', focus: 'overview',
      title: '控制面下发规则：谁做 Prefill，谁做 Decode',
      desc: 'Controller 读取集群状态（各实例等待/运行队列、CPU 块池空闲容量、机架位置），为这条请求选定 <b>P0 做 Prefill</b>、<b>D1 做 Decode</b>，并记录路由决策。控制面只下发<b>决策</b>，不搬运数据。',
      res: '<b>产出：</b>请求绑定 P0 / D1，KV 传输的 src→dst 由此确定。',
      tag: '当前实现：就近试探（本机→同机架→远端），尚无在线代价比较',
      real: false
    },
    {
      id: 'compute', n: '02', name: 'Prefill 计算 · KV 落 HBM', sub: 'GPU / HBM', focus: 'prefill',
      title: 'Prefill 在 GPU 上算出 KV，逐层写进 HBM',
      desc: 'P0 的 GPU 处理 512 个输入 token，按 Transformer 层逐层产出 KV。每层一份 KV 先落在 <b>GPU HBM</b>，尺寸约 <b>2 MiB</b>；32 层就是 32 份，后续每份对应<b>一条独立的 RDMA WRITE Flow</b>。',
      res: '<b>产出：</b>HBM 中 32 份 KV。它们此刻还在 GPU 显存里，尚未离开本机。',
      tag: '实测：单请求 = 32 层 → 32 条 WRITE Flow',
      real: true
    },
    {
      id: 'paths', n: '03', name: '两条片内路线', sub: 'GPU / CPU PATH', focus: 'prefill',
      title: 'KV 出显存的两条路：GPU 直连 与 CPU 中转',
      desc: '高亮的两条线是 KV 从 GPU 到网卡的两种走法。<b>GPU 直连</b>让网卡直接读显存（GPUDirect RDMA 式，零拷贝）；<b>CPU 中转</b>先把 KV 拷到 host DRAM 的 bounce buffer，再由 CPU 侧发起 DMA。两条路都到同一张网卡，差别在<b>多一次拷贝</b>与<b>占用的资源</b>。',
      res: '<b>要点：</b>路径选择决定“谁付这次拷贝”，也决定源端排队占用哪套 DMA 资源。',
      tag: '示意：当前仿真把两种走法都记为源端发送 Flow',
      real: false,
      cmp: [
        { k: 'GPU 直连', cls: 'gpu', t: '零拷贝 · 少一次 HBM→DRAM 往返 · 占用 GPU/NIC 直通通道' },
        { k: 'CPU 中转', cls: 'cpu', t: '多一次拷贝 · 占用 host DRAM 带宽与 CPU 侧 DMA · 兼容性最好' }
      ]
    },
    {
      id: 'mrqp', n: '04', name: 'MR 注册 · QP 建立', sub: 'RNIC SETUP', focus: 'nic',
      title: '到网卡先注册内存，再建队列对',
      desc: '<b>MR</b>：把 KV 缓冲区注册给 RNIC，换回 <b>rkey + 地址区间</b>，对端才允许直接写。<b>QP</b>：一对端点的队列对要依次走过 <b>RESET → INIT → RTR → RTS</b>，并完成 <b>REQ/REP/RTU</b> 三次握手。',
      res: '<b>关键：</b>MR 与 QP 是<b>按服务器 / 按通信关系建一次</b>，后续 32 条 Flow 全部复用，不是每块 KV 重来一遍。',
      tag: '实测：准备成本约 2.5 ms，可被 Prefill 后续计算掩盖',
      real: true
    },
    {
      id: 'net', n: '05', name: '进入 NS-3 网络', sub: 'LEAF-SPINE', focus: 'link',
      title: '32 条 Flow 进网络，向 D1 的网卡转发',
      desc: '每条 WRITE 以独立 Flow 进入 NS-3 网络（tag 形如 <code>-10001…</code>），经 leaf 交换机转发到 D1 的网卡。<b>FCT 只统计进入网络之后的时间</b>，不含源端 DMA 排队——所以“慢”有时慢在网卡里，而不是链路上。',
      res: '<b>产出：</b>逐条 Flow 的 FCT / 完成时间，可回填到请求时间线。',
      tag: '实测：32 条 WRITE，逐条 FCT 可查',
      real: true
    },
    {
      id: 'rx', n: '06', name: '目标网卡接收队列', sub: 'RX QUEUE', focus: 'nicd',
      title: '到了 D1 的网卡，还要排队等接收资源',
      desc: '网络传输结束不等于数据可用。D1 的 RNIC 有固定的接收处理能力，数据先落 <b>RX 处理队列</b>，处理完才发出逐层 <b>Ready</b>。单源时队列很短；一旦多源同时写同一目标，排队会显著变长。',
      res: '<b>实测（双源汇聚）：</b>第二条仅晚 8 ns 完成传输，却等了 <b>264,136 ns</b> 才开始接收。',
      tag: '实测：fanin 32 条排队 · 最长 264,136 ns',
      real: true
    },
    {
      id: 'land', n: '07', name: '落到 Decode 本地', sub: 'DRAM / HBM', focus: 'decode',
      title: '数据落进 D1 的 DRAM 块，目录才允许读',
      desc: '接收完成后 KV 写入 D1 的 CPU 块池（BlockPool 分配的块），目录记录从 <b>RESERVED → PUBLISH</b>，该层才<b>可被读取 / 可进前缀索引</b>。顺序不能颠倒：先 WRITE 完成、再发布，最后才 Ready。',
      res: '<b>不变量：</b>WRITE 完成 → Directory PUBLISH → 可读 / 可索引。',
      tag: '实测：32 条 RESERVED 逐条对应 32 条 WRITE 并最终 PUBLISH',
      real: true
    },
    {
      id: 'done', n: '08', name: 'Decode 继续生成', sub: 'READ BACK', focus: 'decode',
      title: 'Decode 按层读回 KV，继续出 token',
      desc: 'D1 逐层读取 KV 推进生成：命中本地就直接算，落在远端就再走一次 <b>RDMA READ</b>（32 层 32 条 READ 数据流）。至此一条请求的“计算 → 搬运 → 计算”闭环走完。',
      res: '<b>实测（E1 五请求集成组）：</b>请求延迟 36,697,078 ns · TTFT 25,140,917 ns。',
      tag: '实测：E1 集成实验 integrated 组',
      real: true
    }
  ];

  var VIEWS = {
    overview: { p: [3, 15.5, 50], t: [3, 5.4, 0] },
    prefill: { p: [-23.5, 10.5, 17.5], t: [-18, 2.6, 0] },
    nic: { p: [-9.2, 7.2, 11.5], t: [-11.5, 3.2, 1.6] },
    // D1 的网卡在机身内侧（机箱绕 y 转 180°），世界坐标约 (11.1, 2.4, -1.2)
    nicd: { p: [2.6, 8.6, 15.5], t: [11.6, 2.7, -0.4] },
    link: { p: [0, 13, 30], t: [0, 8.0, 1.2] },
    decode: { p: [23.5, 10.5, 17.5], t: [18, 2.6, 0] },
    // 网卡剖面（独立场景，单位与整机无关）
    lab: { p: [1.0, 12.6, 17.2], t: [0, 0.9, 0] },
    labA: { p: [-2.0, 10.4, 13.6], t: [-2.2, 0.9, -1.4] },
    labB: { p: [-3.0, 10.0, 15.0], t: [-3.2, 0.8, 1.6] },
    labC: { p: [2.0, 10.0, 15.0], t: [2.8, 0.8, 1.6] }
  };

  var CLR = {
    gpu: 0x53e3c4, cpu: 0xf0b46a, net: 0x5f9fe8, ctrl: 0xa38bf2, kv: 0x91e4ff,
    metal: 0x2b3d47, dark: 0x0c161d, board: 0x14313a, gold: 0x8a7b4a
  };

  /* ============================================================
   * 1. 运行时状态
   * ============================================================ */
  var renderer, scene, camera, controls, clock;
  var raf = 0, ready = false, active = false;
  var W = 1, H = 1;
  var state = { stage: 0, t: 0, playing: false, time: 0, speed: 1, dur: 7.2 };
  var cam = { tween: null };
  var labels = [];
  var labLabels = [];
  var gfx = {};
  var servers = {};
  var pickables = [];
  var worldObjs = [];   // 进网卡剖面时临时隐藏的整机场景对象
  var detail = { on: false, phase: 0, t0: 0, group: null, parts: null };

  /* ============================================================
   * 2. 通用构建工具
   * ============================================================ */
  function mat(color, opts) {
    opts = opts || {};
    var m = new T.MeshStandardMaterial({
      color: color,
      metalness: opts.metalness === undefined ? 0.12 : opts.metalness,
      roughness: opts.roughness === undefined ? 0.78 : opts.roughness,
      emissive: opts.emissive === undefined ? 0x000000 : opts.emissive,
      emissiveIntensity: opts.ei === undefined ? 1 : opts.ei,
      transparent: !!opts.opacity,
      opacity: opts.opacity === undefined ? 1 : opts.opacity,
      side: opts.side || T.FrontSide
    });
    return m;
  }

  function box(w, h, d, material, x, y, z) {
    var g = new T.Mesh(new T.BoxGeometry(w, h, d), material);
    g.position.set(x || 0, y || 0, z || 0);
    return g;
  }

  function edges(w, h, d, color, opacity) {
    var geo = new T.EdgesGeometry(new T.BoxGeometry(w, h, d));
    var l = new T.LineSegments(geo, new T.LineBasicMaterial({
      color: color, transparent: true, opacity: opacity === undefined ? 0.5 : opacity
    }));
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
    grd.addColorStop(0.28, 'rgba(255,255,255,.55)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, s, s);
    _glowTex = new T.CanvasTexture(c);
    return _glowTex;
  }

  function glow(color, size, opacity) {
    var sp = new T.Sprite(new T.SpriteMaterial({
      map: glowTex(), color: color, transparent: true,
      opacity: opacity === undefined ? 0.75 : opacity,
      blending: T.AdditiveBlending, depthWrite: false
    }));
    sp.scale.set(size, size, 1);
    return sp;
  }

  function tube(points, color, radius, opacity) {
    var curve = new T.CatmullRomCurve3(points.map(function (p) {
      return new T.Vector3(p[0], p[1], p[2]);
    }), false, 'catmullrom', 0.35);
    var mesh = new T.Mesh(
      new T.TubeGeometry(curve, 90, radius || 0.07, 7, false),
      new T.MeshBasicMaterial({
        color: color, transparent: true, opacity: opacity === undefined ? 0.42 : opacity,
        blending: T.AdditiveBlending, depthWrite: false
      })
    );
    return { curve: curve, mesh: mesh };
  }

  function bead(color, size) {
    var g = new T.Group();
    var core = new T.Mesh(new T.SphereGeometry(size || 0.15, 12, 10),
      new T.MeshBasicMaterial({ color: 0xffffff }));
    core.material.color.setHex(color);
    g.add(core);
    var h = glow(color, (size || 0.15) * 9, 0.85);
    g.add(h);
    g.visible = false;
    return g;
  }

  /* ============================================================
   * 3. 世界
   * ============================================================ */
  function buildWorld() {
    scene = new T.Scene();
    scene.background = new T.Color(0x050a0f);
    scene.fog = new T.FogExp2(0x04080c, 0.0024);

    camera = new T.PerspectiveCamera(42, W / H, 0.4, 700);
    camera.position.set(VIEWS.overview.p[0], VIEWS.overview.p[1], VIEWS.overview.p[2]);

    renderer = new T.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(W, H, false);
    // 与站内 03 页一致：线性输出 + 无 tonemap，颜色按作者值直出，避免整体被提亮泛白
    if ('outputEncoding' in renderer && T.LinearEncoding != null) renderer.outputEncoding = T.LinearEncoding;
    renderer.toneMapping = T.NoToneMapping;
    root.querySelector('#r5-canvas').appendChild(renderer.domElement);

    clock = new T.Clock();

    // 光
    scene.add(new T.HemisphereLight(0x9fc3d4, 0x060c11, 0.58));
    var d1 = new T.DirectionalLight(0xffffff, 1.15);
    d1.position.set(26, 40, 30);
    scene.add(d1);
    var d2 = new T.DirectionalLight(0x8fc0d8, 0.5);
    d2.position.set(-30, 18, -22);
    scene.add(d2);
    var d3 = new T.DirectionalLight(0x53e3c4, 0.16);
    d3.position.set(0, -12, 10);
    scene.add(d3);

    // 地面
    var floor = new T.Mesh(
      new T.PlaneGeometry(220, 150),
      mat(0x03070a, { metalness: 0.0, roughness: 1 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.02;
    scene.add(floor);

    var grid = new T.GridHelper(200, 50, 0x25556a, 0x14313c);
    grid.material.transparent = true;
    grid.material.opacity = 0.2;
    grid.position.y = 0.01;
    scene.add(grid);

    // 分区光晕（两台机器脚下）
    [[-18, 0x53e3c4], [18, 0x5f9fe8]].forEach(function (it) {
      var ring = new T.Mesh(
        new T.RingGeometry(5.4, 6.9, 64),
        new T.MeshBasicMaterial({
          color: it[1], transparent: true, opacity: 0.10,
          side: T.DoubleSide, blending: T.AdditiveBlending, depthWrite: false
        })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(it[0], 0.02, 0);
      ring.name = 'ring' + (it[0] > 0 ? 'd' : 'p');
      scene.add(ring);
      gfx[ring.name] = ring;
    });
  }

  /* ------------------------------------------------------------
   * 3.1 一台服务器（内部结构）
   * ---------------------------------------------------------- */
  var SW = 17, SH = 4.4, SD = 9.6;   // 机箱尺寸

  function buildServer(name, role, px, rotY) {
    var g = new T.Group();
    g.position.set(px, 0, 0);
    g.rotation.y = rotY || 0;
    scene.add(g);

    var o = { group: g, name: name, role: role, hbm: [], dimms: [], rq: [], kv: [], qp: [] };

    // ---- 底座（工作台）----
    var plinth = box(SW + 2.2, 0.5, SD + 2.0, mat(0x0d1a21, { metalness: 0.3, roughness: 0.85 }), 0, -0.25, 0);
    g.add(plinth);
    g.add(edges(SW + 2.2, 0.5, SD + 2.0, 0x2c5b6b, 0.4).translateY(-0.25));

    // ---- 机箱骨架（只留边缘与立柱，内部不被"玻璃墙"糊住）----
    var ed = edges(SW, SH, SD, 0x7fb0c2, 0.42);
    ed.position.y = SH / 2;
    g.add(ed);
    o.edges = ed;

    // 顶盖边缘 + 顶部脊线
    g.add(edges(SW, 0.08, SD, 0x6ea9bd, 0.45).translateY(SH));
    g.add(box(SW - 0.2, 0.1, 0.16, mat(0x3d6472, { metalness: 0.7, roughness: 0.4 }), 0, SH, 0));

    // 四角立柱
    [[-1, -1], [-1, 1], [1, -1], [1, 1]].forEach(function (s) {
      g.add(box(0.22, SH, 0.22, mat(0x5d8492, { metalness: 0.85, roughness: 0.3 }),
        s[0] * (SW / 2 - 0.12), SH / 2, s[1] * (SD / 2 - 0.12)));
    });

    // 前后面板横梁（不做面，只做框）
    [-1, 1].forEach(function (sz) {
      g.add(box(SW, 0.16, 0.16, mat(0x3b6270, { metalness: 0.7, roughness: 0.4 }), 0, 0.35, sz * SD / 2));
      g.add(box(SW, 0.16, 0.16, mat(0x3b6270, { metalness: 0.7, roughness: 0.4 }), 0, SH - 0.1, sz * SD / 2));
    });

    // ---- 底板 / 主板 ----
    g.add(box(SW - 0.3, 0.18, SD - 0.3, mat(0x14252d, { metalness: 0.5, roughness: 0.7 }), 0, 0.1, 0));
    var mb = box(SW - 1.0, 0.12, SD - 1.2, mat(0x102a33, { metalness: 0.35, roughness: 0.78 }), 0, 0.26, 0);
    g.add(mb);
    // 主板走线纹理（细线）
    for (var t = 0; t < 7; t++) {
      var trace = box(SW - 2.0, 0.02, 0.06, mat(0x2a6b74, { emissive: 0x14454e, ei: 0.7 }), 0, 0.33, -3.6 + t * 1.2);
      g.add(trace);
    }

    // ---- GPU 模块 ×2（x 左侧：-6.1 ~ -0.7）----
    var gpuMat = mat(0x1a3b37, { metalness: 0.1, roughness: 0.85 });
    var dieMat = mat(0x2f7164, { metalness: 0.2, roughness: 0.35, emissive: 0x2fbfa4, ei: 0.55 });
    var hbmMat = mat(0x2b4753, { metalness: 0.15, roughness: 0.6, emissive: 0x0d3340, ei: 0.35 });
    o.dieMat = dieMat;
    o.hbmMat = hbmMat;

    [-2.55, 0.55].forEach(function (gz, gi) {
      var gx = -3.45;
      // 卡体 + 散热框
      var pcb = box(5.4, 0.16, 2.35, gpuMat, gx, 0.42, gz);
      g.add(pcb);
      g.add(edges(5.4, 0.16, 2.35, 0x3d6b78, 0.4).translateX(gx).translateY(0.42).translateZ(gz));
      // die
      var die = box(1.7, 0.28, 1.55, dieMat, gx, 0.62, gz);
      g.add(die);
      g.add(edges(1.7, 0.28, 1.55, 0x9df0dc, 0.7).translateX(gx).translateY(0.62).translateZ(gz));
      g.add(edges(5.4, 0.16, 2.35, 0x4f8b8a, 0.55).translateX(gx).translateY(0.42).translateZ(gz));
      o['die' + gi] = die;
      g.add(glow(CLR.gpu, 3.4, 0.0).translateX(gx).translateY(0.75).translateZ(gz));
      o['dieGlow' + gi] = g.children[g.children.length - 1];
      // HBM 堆栈 ×6
      [-1.0, 1.0].forEach(function (dz) {
        [-1.55, 0, 1.55].forEach(function (dx) {
          var h = box(0.72, 0.34, 0.72, hbmMat, gx + dx, 0.64, gz + dz);
          h.userData.hbm = true;
          g.add(h);
          o.hbm.push(h);
          g.add(box(0.74, 0.05, 0.74, mat(0x8d7a45, { metalness: 0.4, roughness: 0.45, emissive: 0x2a2208, ei: 0.2 }),
            gx + dx, 0.83, gz + dz));
        });
      });
      // 卡上供电/接口细节
      g.add(box(0.7, 0.2, 0.9, mat(0x0e2630, { metalness: 0.4 }), gx + 2.9, 0.45, gz));
    });

    // ---- CPU ×2（x 中部）----
    var cpuMat = mat(0x25434e, { metalness: 0.2, roughness: 0.6 });
    var sinkMat = mat(0x8ba3ad, { metalness: 0.35, roughness: 0.5, emissive: 0x0a2e2b, ei: 0.2 });
    [-2.35, 1.15].forEach(function (cz) {
      g.add(box(2.9, 0.14, 2.9, cpuMat, 1.75, 0.36, cz));
      g.add(box(0.2, 0.18, 2.9, mat(0x1a333c, { metalness: 0.5 }), 3.15, 0.36, cz));
      var hs = box(2.6, 1.05, 2.6, sinkMat, 1.75, 0.95, cz);
      g.add(hs);
      // 散热片
      for (var f = 0; f < 5; f++) {
        g.add(box(2.5, 0.9, 0.1, mat(0xa8c2cc, { metalness: 0.35, roughness: 0.5 }), 1.75, 0.95, cz - 1.0 + f * 0.5));
      }
      o['cpu' + (cz < 0 ? 0 : 1)] = hs;
    });

    // ---- DRAM（x 右中，8 条竖插）----
    var dimmMat = mat(0x1d3c47, { metalness: 0.1, roughness: 0.7, emissive: 0x0e3f4a, ei: 0.5 });
    o.dimmMat = dimmMat;
    for (var i = 0; i < 8; i++) {
      var dz2 = -3.5 + i * 1.0;
      var d = box(0.16, 2.0, 0.86, dimmMat, 5.35, 1.28, dz2);
      g.add(d);
      o.dimms.push(d);
      // 内存颗粒
      g.add(box(0.2, 0.55, 0.6, mat(0x121f26, { metalness: 0.3, roughness: 0.8 }), 5.35, 1.35, dz2));
      // 顶部状态灯条（DRAM 活跃度）
      g.add(box(0.19, 0.07, 0.8, mat(0x14454f, { emissive: 0x53e3c4, ei: 0.55 }), 5.35, 2.31, dz2));
    }
    // DRAM 插槽
    g.add(box(0.7, 0.2, 7.6, mat(0x152730, { metalness: 0.4 }), 5.35, 0.36, 0));

    // ---- PCIe 交换芯片（中部靠后）----
    g.add(box(1.5, 0.5, 1.5, mat(0x2a5461, { metalness: 0.8, roughness: 0.3, emissive: 0x1a5665, ei: 0.65 }), 2.4, 0.62, 3.35));
    g.add(box(1.7, 0.1, 1.7, mat(0x152730, {}), 2.4, 0.34, 3.35));

    // ---- NIC（x 最右：竖直卡 + 两个 QSFP）----
    var nicMat = mat(0x2a6273, { metalness: 0.2, roughness: 0.45, emissive: 0x1a8fa5, ei: 0.5 });
    o.nicMat = nicMat;
    var nicCard = box(0.2, 2.5, 3.8, nicMat, 6.9, 1.55, 1.2);
    g.add(nicCard);
    g.add(edges(0.2, 2.5, 3.8, 0x7fe0f0, 0.7).translateX(6.9).translateY(1.55).translateZ(1.2));
    o.nic = nicCard;
    var nicGuard = box(0.6, 2.7, 4.0, mat(0x18323c, { metalness: 0.6, opacity: 0.2 }), 6.65, 1.55, 1.2);
    g.add(nicGuard);
    // QSFP 光笼
    [-0.85, 1.15].forEach(function (qz, qi) {
      var cage = box(0.55, 0.52, 0.86, mat(0x4a6f7c, { metalness: 0.95, roughness: 0.25 }), 7.25, 2.35, 1.2 + qz);
      g.add(cage);
      o['qsfp' + qi] = cage;
      cage.userData.nicPart = true;
    });
    // 可点开剖面图的网卡构件
    nicCard.userData.nicPart = true;
    nicGuard.userData.nicPart = true;
    o.nicHit = [nicCard, nicGuard, o.qsfp0, o.qsfp1];
    // 网卡 LED
    g.add(glow(CLR.net, 1.6, 0.0).translateX(7.5).translateY(1.1).translateZ(1.2));
    o.nicGlow = g.children[g.children.length - 1];

    // ---- 风扇（x 最左）----
    [-2.4, 2.4].forEach(function (fz) {
      var fan = new T.Mesh(new T.CylinderGeometry(0.92, 0.92, 0.24, 20, 1, true),
        mat(0x16303a, { metalness: 0.6, roughness: 0.55, side: T.DoubleSide }));
      fan.rotation.z = Math.PI / 2;
      fan.position.set(-7.8, 2.9, fz);
      g.add(fan);
      for (var b = 0; b < 5; b++) {
        var blade = box(0.82, 0.05, 0.24, mat(0x24444f, { metalness: 0.6 }), -7.8, 2.9, fz);
        blade.rotation.x = b * Math.PI / 5;
        blade.position.x = -7.95;
        g.add(blade);
      }
    });

    // ---- 电源 ----
    g.add(box(2.4, 0.9, 2.4, mat(0x1c333d, { metalness: 0.55, roughness: 0.6 }), -6.6, 0.72, 3.5));

    // ---- 内部补光 ----
    var pl = new T.PointLight(0xdff5f2, 0.95, 10, 2);
    pl.position.set(-1, 3.9, 0);
    g.add(pl);
    var pl2 = new T.PointLight(0xcfe6ff, 0.8, 9, 2);
    pl2.position.set(6, 3.4, 1);
    g.add(pl2);
    var pl3 = new T.PointLight(0xffffff, 0.55, 9, 2);
    pl3.position.set(2, 5.6, 3.5);
    g.add(pl3);

    /* ---------- 片内两条路线 ---------- */
    var R = {};
    // GPU 直连：die → 上绕 → PCIe → NIC
    R.direct = tube([
      [-3.45, 0.78, -2.55], [-2.2, 1.85, -1.9], [0.6, 2.55, 0.9],
      [3.6, 2.6, 2.6], [6.1, 2.45, 1.5], [7.2, 2.35, 1.15]
    ], CLR.gpu, 0.13, 0.95);
    g.add(R.direct.mesh);
    // CPU 中转：die → CPU → DRAM → PCIe → NIC（贴地走）
    R.bounce = tube([
      [-3.45, 0.6, -2.55], [-0.9, 0.58, -1.9], [1.75, 0.62, -1.5],
      [4.0, 0.7, 0.2], [5.35, 1.2, 1.4], [6.2, 1.1, 1.2], [7.15, 1.5, 1.15]
    ], CLR.cpu, 0.12, 0.95);
    g.add(R.bounce.mesh);
    // 落到本地（decode 用）：NIC → DRAM → GPU
    R.land = tube([
      [7.1, 1.6, 1.15], [6.0, 1.25, 1.0], [5.35, 1.35, 0.2],
      [2.2, 0.95, -1.4], [-3.45, 0.85, -2.0]
    ], CLR.kv, 0.13, 0.95);
    g.add(R.land.mesh);
    o.R = R;

    o.beads = { direct: [], bounce: [], land: [] };
    Object.keys(o.beads).forEach(function (k) {
      for (var n = 0; n < 5; n++) {
        var bd = bead(k === 'bounce' ? CLR.cpu : (k === 'land' ? CLR.kv : CLR.gpu), 0.19);
        bd.userData.off = n / 5;
        g.add(bd);
        o.beads[k].push(bd);
      }
    });

    /* ---------- RNIC 设置面板（MR / QP）---------- */
    var hud = new T.Group();
    hud.position.set(3.2, 4.85, 6.9);
    g.add(hud);
    // 底座
    var hudBase = box(6.0, 0.09, 2.9, mat(0x0e2029, { metalness: 0.5 }), 0, 0, 0);
    hud.add(hudBase);
    hud.add(edges(6.0, 0.09, 2.9, 0x3f6b7a, 0.5));

    // MR 卡
    var mrCard = box(2.3, 0.08, 1.5, mat(0x123039, { metalness: 0.5, emissive: 0x0b3b34, ei: 0.0 }), -1.5, 0.09, 0);
    hud.add(mrCard);
    hud.add(edges(2.3, 0.08, 1.5, 0x53e3c4, 0.55).translateX(-1.5).translateY(0.14));
    o.mrCard = mrCard;
    o.mrGlow = glow(CLR.gpu, 3.2, 0.0);
    o.mrGlow.position.set(-1.5, 0.35, 0);
    hud.add(o.mrGlow);

    // QP 四态
    for (var q = 0; q < 4; q++) {
      var qb = box(0.42, 0.42, 0.42, mat(0x18333d, { metalness: 0.5, emissive: 0x123f39, ei: 0.0 }),
        1.1 + q * 0.95, 0.28, 0);
      hud.add(qb);
      o.qp.push(qb);
    }
    o.hud = hud;

    /* ---------- KV 层块（Prefill 的 HBM / Decode 的 DRAM）---------- */
    var kvGroup = new T.Group();
    kvGroup.position.set(0, 0, 0);
    g.add(kvGroup);
    o.kvGroup = kvGroup;
    for (var k = 0; k < 8; k++) {
      var kvb = box(0.4, 0.26, 0.4, mat(0x16323c, { metalness: 0.2, emissive: CLR.kv, ei: 0.35 }), 0, 0, 0);
      kvb.visible = false;
      kvGroup.add(kvb);
      o.kv.push(kvb);
    }

    /* ---------- 接收队列槽位 ---------- */
    var rqGroup = new T.Group();
    g.add(rqGroup);
    for (var rq = 0; rq < 6; rq++) {
      var slot = box(0.44, 0.3, 0.5, mat(0x122a33, { metalness: 0.4, emissive: 0x0d3a44, ei: 0.0 }),
        6.35, 0.62 + Math.floor(rq / 3) * 0.4, -1.1 + (rq % 3) * 0.7);
      rqGroup.add(slot);
      o.rq.push(slot);
    }
    o.rqGroup = rqGroup;

    /* ---------- 锚点 ---------- */
    o.anchors = {
      gpu: function () { return wp(g, new T.Vector3(-3.45, 1.2, -2.55)); },
      hbm: function () { return wp(g, new T.Vector3(-3.45, 1.0, 0.55)); },
      cpu: function () { return wp(g, new T.Vector3(1.75, 1.6, -2.35)); },
      dimm: function () { return wp(g, new T.Vector3(5.35, 2.5, 0)); },
      pcie: function () { return wp(g, new T.Vector3(2.4, 0.9, 3.35)); },
      nic: function () { return wp(g, new T.Vector3(7.0, 2.4, 1.2)); },
      qsfp: function () { return wp(g, new T.Vector3(7.5, 2.35, 1.15)); },
      rq: function () { return wp(g, new T.Vector3(6.3, 0.9, -0.1)); },
      hud: function () { return wp(g, new T.Vector3(3.2, 5.3, 6.9)); },
      top: function () { return wp(g, new T.Vector3(0, SH + 1.2, 0)); }
    };
    // ---- CAD 后处理：实体压暗 + 关键件补轮廓线（拆解图观感）----
    var seen = [];
    g.traverse(function (ch) {
      if (!ch.isMesh) return;
      ch.userData.focus = ch.userData.nicPart
        ? (role === 'P' ? 'nic' : 'nicd')
        : (role === 'P' ? 'prefill' : 'decode');
      pickables.push(ch);
      if (ch.material && ch.material.color && seen.indexOf(ch.material) < 0) {
        seen.push(ch.material);
        ch.material.color.multiplyScalar(0.62);
      }
      if (!ch.geometry.boundingBox) ch.geometry.computeBoundingBox();
      var sz = ch.geometry.boundingBox.getSize(new T.Vector3());
      if (sz.x * sz.y * sz.z < 0.5) return;   // 小零件不加线，避免噪点
      var ln = new T.LineSegments(
        new T.EdgesGeometry(ch.geometry),
        new T.LineBasicMaterial({ color: 0x8fd0e0, transparent: true, opacity: 0.3 })
      );
      ch.add(ln);
    });

    return o;
  }

  function wp(group, local) {
    var v = local.clone();
    group.updateMatrixWorld(true);
    return group.localToWorld(v);
  }

  /* ------------------------------------------------------------
   * 3.2 Controller 与交换机
   * ---------------------------------------------------------- */
  function buildController() {
    var g = new T.Group();
    g.position.set(0, 14.4, -5.5);
    scene.add(g);

    g.add(box(6.6, 2.8, 4.4, mat(0x14262f, { metalness: 0.7, roughness: 0.35 }), 0, 0, 0));
    g.add(edges(6.6, 2.8, 4.4, 0xb79bf0, 0.55));
    // 面板灯
    for (var i = 0; i < 5; i++) {
      var led = box(0.3, 0.14, 0.05, mat(0x1b3340, { emissive: 0xa38bf2, ei: 1.4 }), -2.2 + i * 1.1, 0.7, 2.22);
      g.add(led);
    }
    g.add(box(5.8, 0.5, 3.6, mat(0x0f1d24, { metalness: 0.5 }), 0, -1.15, 0));
    var gh = glow(CLR.ctrl, 7, 0.22);
    gh.position.set(0, -0.4, 2.6);
    g.add(gh);
    gfx.ctrlGlow = gh;
    gfx.ctrlGroup = g;

    // 控制链路（虚线感：细管 + 流动珠子）
    var a = new T.Vector3(0, 13.9, -3.3);
    var b = new T.Vector3(-23, 6.6, -1.0);
    var c = new T.Vector3(23, 6.6, -1.0);
    gfx.ctrlToP = tube([[a.x, a.y, a.z], [-12, 11.4, -3.4], [-20, 8.4, -2.0], [b.x, b.y, b.z]], CLR.ctrl, 0.055, 0.55);
    gfx.ctrlToD = tube([[a.x, a.y, a.z], [12, 11.4, -3.4], [20, 8.4, -2.0], [c.x, c.y, c.z]], CLR.ctrl, 0.05, 0.34);
    scene.add(gfx.ctrlToP.mesh, gfx.ctrlToD.mesh);

    gfx.ctrlBeads = [];
    ['ctrlToP', 'ctrlToD'].forEach(function (k) {
      for (var n = 0; n < 3; n++) {
        var bd = bead(CLR.ctrl, 0.16);
        bd.userData.off = n / 3;
        bd.userData.curve = gfx[k].curve;
        scene.add(bd);
        gfx.ctrlBeads.push(bd);
      }
    });
  }

  function buildSwitch() {
    var g = new T.Group();
    g.position.set(0, 9.3, 1.2);
    scene.add(g);
    g.add(box(5.2, 1.5, 3.4, mat(0x1e3a44, { metalness: 0.75, roughness: 0.3 }), 0, 0, 0));
    g.add(edges(5.2, 1.5, 3.4, 0x76b0e0, 0.55));
    // 端口灯
    gfx.switchPorts = [];
    for (var r = 0; r < 2; r++) {
      for (var i = 0; i < 8; i++) {
        var p = box(0.3, 0.12, 0.12, mat(0x12242c, { emissive: CLR.net, ei: 0.0 }),
          -2.1 + i * 0.6, 0.35 - r * 0.42, 1.72);
        g.add(p);
        gfx.switchPorts.push(p);
      }
    }
    gfx.switchGlow = glow(CLR.net, 6, 0.2);
    gfx.switchGlow.position.set(0, 0.4, 1.9);
    g.add(gfx.switchGlow);
    gfx.switch = g;
  }

  /* ------------------------------------------------------------
   * 3.3 跨节点网络链路
   * ---------------------------------------------------------- */
  function buildNetwork() {
    var p = servers.p.anchors.qsfp();
    var d = servers.d.anchors.qsfp();
    gfx.netP = tube([
      [p.x, p.y, p.z], [p.x + 3.6, 6.4, 1.6], [-2.5, 9.3, 1.2],
      [2.5, 9.3, 1.2], [d.x - 3.6, 6.4, 1.6], [d.x, d.y, d.z]
    ], CLR.net, 0.12, 0.9);
    scene.add(gfx.netP.mesh);

    // 上行/下行两根线 + 蓝色数据流
    gfx.netBeads = [];
    for (var n = 0; n < 9; n++) {
      var bd = bead(CLR.net, 0.22);
      bd.userData.off = n / 9;
      scene.add(bd);
      gfx.netBeads.push(bd);
    }
    // 握手回传珠（REP/RTU 方向）
    gfx.ackBeads = [];
    for (var m = 0; m < 3; m++) {
      var ab = bead(CLR.ctrl, 0.14);
      ab.userData.off = m / 3;
      scene.add(ab);
      gfx.ackBeads.push(ab);
    }
  }

  /* ------------------------------------------------------------
   * 3.4 网卡剖面（独立小场景，点网卡进入）
   *     回答两个问题：MR / QP 在哪个器件里登记；报文在哪个缓冲区排队
   * ---------------------------------------------------------- */
  function buildNicLab() {
    var g = new T.Group();
    g.visible = false;
    scene.add(g);
    detail.group = g;

    var P = { mrTiles: [], qpTiles: [], sq: [], tx: [], rx: [], rq: [], cq: [], paths: {}, beads: {} };
    detail.parts = P;

    // ---------- 载板 ----------
    g.add(box(18, 0.22, 8.4, mat(0x10262e, { metalness: 0.3, roughness: 0.78 }), 0, 0.3, 0));
    g.add(edges(18, 0.22, 8.4, 0x4a7b8a, 0.55).translateY(0.3));
    for (var i = 0; i < 6; i++) {
      g.add(box(16.4, 0.02, 0.05, mat(0x1d4a55, { emissive: 0x0d3038, ei: 0.55 }), 0, 0.42, -3.3 + i * 1.32));
    }

    function body(w, h, d, m, x, y, z, ec) {
      var b = box(w, h, d, m, x, y, z);
      g.add(b);
      g.add(edges(w, h, d, ec || 0x6fa3b2, 0.45).translateX(x).translateY(y).translateZ(z));
      return b;
    }
    function slotGrid(x, z, cols, rows, gap, onColor) {
      var out = [];
      for (var r = 0; r < rows; r++) {
        for (var c = 0; c < cols; c++) {
          var s = box(0.44, 0.16, 0.44,
            mat(0x17323c, { metalness: 0.25, emissive: onColor, ei: 0 }),
            x + (c - (cols - 1) / 2) * gap, 0.66, z + (r - (rows - 1) / 2) * gap);
          g.add(s);
          out.push(s);
        }
      }
      return out;
    }
    function guide(key, pts, color, r, op) {
      var t = tube(pts, color, r, op);
      g.add(t.mesh);
      P.paths[key] = t;
      return t;
    }

    /* ===== 后排（z = -2.1）：控制 / 元数据链 ===== */
    // 金手指
    body(0.9, 0.16, 6.2, mat(0x8a7b4a, { metalness: 0.5, roughness: 0.42, emissive: 0x3a3113, ei: 0.3 }),
      -8.2, 0.46, 0, 0xc9b478);
    for (var f = 0; f < 15; f++) {
      g.add(box(0.95, 0.2, 0.2, mat(0xa89454, { metalness: 0.6, roughness: 0.35 }), -8.2, 0.5, -2.9 + f * 0.4));
    }

    // PCIe 接口控制器
    body(1.7, 0.5, 2.4, mat(0x24454f, { metalness: 0.4, roughness: 0.55, emissive: 0x123e49, ei: 0.14 }),
      -6.4, 0.72, -2.1, 0x7cc4d4);

    // MR 表
    body(2.0, 0.55, 2.7, mat(0x1a3d38, { metalness: 0.25, roughness: 0.6, emissive: 0x0e3730, ei: 0.14 }),
      -4.1, 0.75, -2.1, 0x6fe0c8);
    for (var m = 0; m < 4; m++) {
      var mt = box(0.32, 0.07, 2.1, mat(0x122a33, { metalness: 0.3, emissive: CLR.gpu, ei: 0 }),
        -4.75 + m * 0.44, 1.06, -2.1);
      g.add(mt);
      P.mrTiles.push(mt);
    }

    // QP 上下文
    body(2.0, 0.55, 2.7, mat(0x1e3350, { metalness: 0.3, roughness: 0.58, emissive: 0x152a4e, ei: 0.16 }),
      -1.9, 0.75, -2.1, 0x9db8f0);
    for (var q = 0; q < 4; q++) {
      var qt = box(0.32, 0.07, 2.1, mat(0x122a33, { metalness: 0.3, emissive: CLR.ctrl, ei: 0 }),
        -2.55 + q * 0.44, 1.06, -2.1);
      g.add(qt);
      P.qpTiles.push(qt);
    }

    // 传输引擎
    var eng = body(2.9, 0.78, 3.0, mat(0x27564d, { metalness: 0.2, roughness: 0.5, emissive: 0x1d6f60, ei: 0.22 }),
      1.05, 0.88, -2.1, 0x9df0dc);
    P.engMat = eng.material;
    for (var e2 = 0; e2 < 5; e2++) {
      g.add(box(2.6, 0.03, 0.06, mat(0x5f9e94, { emissive: 0x2f8f7c, ei: 0.35 }), 1.05, 1.28, -3.1 + e2 * 0.5));
    }

    // MAC / PHY
    body(1.5, 0.5, 2.4, mat(0x24525f, { metalness: 0.35, roughness: 0.5, emissive: 0x136273, ei: 0.16 }),
      3.7, 0.72, -2.1, 0x8fe0f0);

    // 两个 QSFP 端口
    [-3.0, -1.2].forEach(function (cz) {
      body(1.25, 0.7, 1.0, mat(0x3f6472, { metalness: 0.45, roughness: 0.42, emissive: 0x0e3540, ei: 0.18 }), 5.2, 0.82, cz, 0x9fd8e8);
      g.add(box(0.35, 0.4, 0.55, mat(0x0d1a20, { metalness: 0.4 }), 5.75, 0.82, cz));
    });

    /* ===== 前排（z = 2.3）：队列与缓冲 ===== */
    body(2.5, 0.2, 2.5, mat(0x1a3b37, { metalness: 0.3, roughness: 0.6 }), -6.6, 0.5, 2.3, 0x6b9aa2);
    P.sq = slotGrid(-6.6, 2.3, 4, 2, 0.56, CLR.cpu);

    body(2.9, 0.2, 2.9, mat(0x1a3b37, { metalness: 0.3, roughness: 0.6 }), -3.4, 0.5, 2.3, 0x6b9aa2);
    P.tx = slotGrid(-3.4, 2.3, 4, 2, 0.64, CLR.cpu);

    body(2.9, 0.2, 2.9, mat(0x1b3348, { metalness: 0.3, roughness: 0.6 }), -0.1, 0.5, 2.3, 0x6b8fa2);
    P.rx = slotGrid(-0.1, 2.3, 4, 2, 0.64, CLR.net);

    body(2.5, 0.2, 2.5, mat(0x1b3348, { metalness: 0.3, roughness: 0.6 }), 3.2, 0.5, 2.3, 0x6b8fa2);
    P.rq = slotGrid(3.2, 2.3, 4, 2, 0.56, 0x9db8f0);

    body(1.8, 0.2, 1.8, mat(0x1b3348, { metalness: 0.3, roughness: 0.6 }), 5.7, 0.5, 2.3, 0x6b8fa2);
    P.cq = slotGrid(5.7, 2.3, 2, 2, 0.58, 0x9db8f0);

    // doorbell 门铃
    body(0.72, 0.34, 0.72, mat(0x3a2f52, { metalness: 0.4, roughness: 0.45, emissive: 0x3a2f7a, ei: 0.45 }),
      -8.2, 0.55, 2.3, 0xb79bf0);
    P.doorbell = g.children[g.children.length - 2];

    /* ===== 连线 ===== */
    guide('pcie2mr', [[-5.55, 0.95, -2.1], [-4.95, 1.0, -2.1]], CLR.ctrl, 0.035, 0.4);
    guide('mr2qp', [[-3.1, 1.05, -2.1], [-2.45, 1.05, -2.1]], CLR.ctrl, 0.035, 0.4);
    guide('qp2eng', [[-0.9, 1.05, -2.1], [-0.25, 1.15, -2.1]], CLR.ctrl, 0.035, 0.4);
    guide('eng2port', [[1.9, 1.15, -2.1], [3.1, 1.05, -2.1], [4.2, 0.95, -2.1], [5.0, 0.9, -2.1]],
      CLR.net, 0.04, 0.45);
    guide('sq2tx', [[-5.3, 0.85, 2.3], [-4.6, 0.9, 2.3], [-4.0, 0.85, 2.3]], CLR.cpu, 0.04, 0.5);
    guide('tx2eng', [[-3.4, 0.95, 1.05], [-2.7, 1.4, -0.1], [-1.4, 1.55, -1.2], [0.3, 1.45, -1.75]],
      CLR.cpu, 0.032, 0.42);
    guide('port2rx', [[5.1, 0.75, -1.2], [4.5, 1.55, 1.0], [2.3, 1.45, 2.15], [0.7, 0.9, 2.1]],
      CLR.net, 0.034, 0.42);
    guide('rx2rq', [[1.3, 0.85, 2.3], [1.9, 0.9, 2.3]], CLR.net, 0.04, 0.5);
    guide('rq2cq', [[4.45, 0.85, 2.3], [4.85, 0.9, 2.3]], 0x9db8f0, 0.035, 0.5);
    guide('dma', [[3.2, 0.85, 1.05], [1.0, 1.1, 0.0], [-2.8, 1.15, -1.1], [-6.4, 0.85, -1.6]],
      0x8fa9b4, 0.035, 0.22);

    /* ===== 流动珠 ===== */
    function runner(key, color, size) {
      var b = bead(color, size);
      g.add(b);
      P.beads[key] = b;
      return b;
    }
    runner('mr', CLR.gpu, 0.12);
    runner('qp', CLR.ctrl, 0.12);
    runner('sq', CLR.cpu, 0.11);
    runner('tx', CLR.cpu, 0.12);
    runner('out', CLR.net, 0.11);
    runner('port', CLR.net, 0.12);
    runner('rq', 0x9db8f0, 0.11);
    runner('dma', 0x8fa9b4, 0.1);

    /* ===== 底板分区标注（3D 小字条）===== */
    function strip(text, x, z, w, color) {
      var el = document.createElement('div');
      el.className = 'r5-strip';
      el.textContent = text;
      el.style.color = '#' + color.toString(16).padStart(6, '0');
      root.querySelector('#r5-labels').appendChild(el);
      labLabels.push({
        el: el, off: [0, 0, 0], when: null,
        anchor: function () { return new T.Vector3(x, 0.5, z); },
        strip: true, w: w
      });
    }
    strip('控制 / 元数据链', 0.2, -4.0, 0, 0x7fb0c2);
    strip('队列与缓冲', 0.2, 4.0, 0, 0x7fb0c2);

    // 剖面专属补光（父组隐藏时不参与渲染）
    var l1 = new T.PointLight(0xcfe9ff, 0.9, 40, 2);
    l1.position.set(-4.5, 8.5, 4.5);
    g.add(l1);
    var l2 = new T.PointLight(0xe6fbf5, 0.95, 30, 2);
    l2.position.set(4.5, 7.5, 6.0);
    g.add(l2);
  }

  /* ============================================================
   * 4. 标签层（整机与网卡剖面共用一套 HTML 投影）
   * ============================================================ */
  function addLabel(text, cls, anchorFn, off, when, sub) {
    var el = document.createElement('div');
    el.className = 'r5-label ' + (cls || '');
    el.innerHTML = '<b>' + text + '</b>' + (sub ? '<small>' + sub + '</small>' : '');
    el.setAttribute('data-on', '0');
    root.querySelector('#r5-labels').appendChild(el);
    var lb = {
      el: el, anchor: anchorFn, off: off || [0, 0, 0],
      when: when || null, v: new T.Vector3()
    };
    labels.push(lb);
    return lb;
  }

  function buildLabels() {
    var P = servers.p.anchors, D = servers.d.anchors;

    addLabel('P0 · PREFILL', 'is-teal', P.top, [0, 1.6, 0], [0, 1, 2, 3, 4], 'GPU 算 KV · HBM 里生成');
    addLabel('D1 · DECODE', 'is-blue', D.top, [0, 1.6, 0], [0, 5, 6, 7], '接收 KV · 继续出 token');

    addLabel('GPU die ×2', 'is-dim', P.gpu, [-1.2, 1.4, 0], [1, 2, 3]);
    addLabel('HBM 堆栈 ×12', 'is-dim', P.hbm, [0.2, 2.0, 0], [1, 2], '每层 KV ≈ 2 MiB');
    addLabel('CPU + 散热', 'is-dim', P.cpu, [-0.4, 1.9, 0], [2]);
    addLabel('host DRAM', 'is-dim', P.dimm, [1.4, 1.3, 0], [2]);
    addLabel('PCIe switch', 'is-dim', P.pcie, [1.6, 0.6, 0], [2]);

    addLabel('NIC · MR', 'is-teal', P.hud, [-1.5, 0.9, 0], [3], 'rkey + 地址区间');
    addLabel('QP: RESET→INIT→RTR→RTS', 'is-purple', P.hud, [2.0, 1.4, 0], [3], 'REQ / REP / RTU 三次握手');

    addLabel('RDMA WRITE ×32', 'is-blue', function () {
      var p = servers.p.anchors.qsfp(), d = servers.d.anchors.qsfp();
      return new T.Vector3((p.x + d.x) / 2, 5.0, 3.4);
    }, [0, 0, 0], [4, 5], 'flow tag -10001… 逐层一条');

    addLabel('NS-3 leaf switch', 'is-blue', function () {
      return new T.Vector3(0, 10.6, 4.2);
    }, [0, 0, 0], [4], 'FCT 只计网络时间');

    addLabel('RX 处理队列', 'is-teal', D.rq, [0, 1.5, 0], [5], '处理完才发逐层 Ready');
    addLabel('Directory: RESERVED → PUBLISH', 'is-teal', D.dimm, [-0.6, 1.9, 0], [6], '未发布不可读');
    addLabel('KV 落 DRAM 块', 'is-teal', D.dimm, [2.6, 0.6, 0], [6, 7], 'BlockPool 实际扣量');

    addLabel('Controller', 'is-purple', function () {
      return new T.Vector3(0, 17.1, -5.5);
    }, [0, 0, 0], [0], '选 Prefill / Decode · 下发规则');
  }

  /* ============================================================
   * 4.1 网卡剖面的部件标签
   * ============================================================ */
  function addLabLabel(text, cls, pos, off, phases, sub) {
    var el = document.createElement('div');
    el.className = 'r5-label ' + (cls || '');
    el.innerHTML = '<b>' + text + '</b>' + (sub ? '<small>' + sub + '</small>' : '');
    el.setAttribute('data-on', '0');
    root.querySelector('#r5-labels').appendChild(el);
    labLabels.push({
      el: el, off: off || [0, 0, 0], when: phases || null,
      anchor: function () { return new T.Vector3(pos[0], pos[1], pos[2]); }
    });
  }

  function buildLabLabels() {
    addLabLabel('PCIe 金手指', 'is-dim', [-8.2, 0.95, 0], [-0.4, 1.1, 0], [0], '主机 MMIO / DMA 入口');
    addLabLabel('MR 表 · Memory Region Table', 'is-teal', [-4.1, 1.25, -2.1], [-0.4, 1.15, 0], [0, 1],
      'rkey / 起始地址 / 长度 / 权限 —— MR 注册写这里');
    addLabLabel('QP 上下文', 'is-purple', [-1.9, 1.25, -2.1], [-0.2, 1.75, 0], [0, 1],
      'QPS：RESET→INIT→RTR→RTS · 目标 QPN / PSN');
    addLabLabel('传输引擎', 'is-teal', [1.05, 1.45, -2.1], [1.6, 0.8, 0], [1, 2],
      '生成 / 解析 RDMA 包 · PSN 校验 · 请求匹配');
    addLabLabel('MAC + PHY', 'is-blue', [3.7, 1.15, -2.1], [1.1, 0.0, 0], [2, 3], '编码 / CRC / SerDes');
    addLabLabel('QSFP28 ×2 · 100G', 'is-blue', [5.2, 1.35, -3.0], [1.5, 1.1, 0], [2, 3], '出 / 入端口');

    addLabLabel('doorbell', 'is-purple', [-8.2, 1.0, 2.3], [-1.9, 0.0, 0], [2], '主机通知「有新 WQE」');
    addLabLabel('SQ 发送队列', 'is-amber', [-6.6, 1.15, 2.3], [0.2, 1.7, 0], [2], 'WQE 在这里排队等发送');
    addLabLabel('发送缓冲 TX', 'is-amber', [-3.4, 1.15, 2.3], [0.6, 2.2, 0], [2], '待发报文按序暂存 · 发送缓冲区');
    addLabLabel('接收缓冲 RX', 'is-blue', [-0.1, 1.15, 2.3], [0, 1.5, 0], [3], '报文先落这里 · 接收缓冲区');
    addLabLabel('RQ 接收队列', 'is-blue', [3.2, 1.15, 2.3], [0, 1.0, 0], [3], '每条 WRITE 对应一个 RQ WQE');
    addLabLabel('CQ 完成队列', 'is-blue', [5.7, 1.15, 2.3], [1.7, 1.3, 0], [3], 'CQE 通知主机：写完成');
  }

  /* ============================================================
   * 5. 阶段控制
   * ============================================================ */
  function setStage(i, keepPlaying) {
    state.stage = Math.max(0, Math.min(STAGES.length - 1, i));
    state.t = 0;
    if (!keepPlaying) state.playing = false;
    applyStage();
    syncChrome();
    focusTo(STAGES[state.stage].focus, true);
  }

  function setVis(obj, on) { if (obj) obj.visible = !!on; }

  // KV 层块的静态位置：Prefill 摆在 HBM 上方，Decode 摆在 DRAM 顶部
  function layoutKV(srv, where) {
    srv.kv.forEach(function (k, i) {
      if (where === 'hbm') k.position.set(-3.45 + (i < 4 ? -0.6 : 0.6), 1.12, -3.1 + (i % 4) * 0.62);
      else k.position.set(5.35, 2.45, -3.45 + i * 0.95);
    });
  }

  function applyStage() {
    var s = STAGES[state.stage].id;

    // 路线与珠子
    var routesOn = (s === 'paths' || s === 'mrqp');
    setVis(servers.p.R.direct.mesh, routesOn || s === 'compute');
    setVis(servers.p.R.bounce.mesh, s === 'paths' || s === 'mrqp');
    setVis(servers.p.R.land.mesh, false);
    setVis(servers.d.R.land.mesh, s === 'land' || s === 'done');
    setVis(servers.d.R.direct.mesh, false);
    setVis(servers.d.R.bounce.mesh, false);

    servers.p.R.direct.mesh.material.opacity = s === 'compute' ? 0.18 : 0.55;
    servers.p.R.bounce.mesh.material.opacity = 0.5;

    ['direct', 'bounce', 'land'].forEach(function (k) {
      servers.p.beads[k].forEach(function (b) {
        b.visible = (k === 'direct' && (s === 'paths' || s === 'mrqp')) ||
                    (k === 'bounce' && s === 'paths') ||
                    false;
      });
    });
    servers.d.beads.land.forEach(function (b) { b.visible = (s === 'land' || s === 'done'); });
    servers.d.beads.direct.forEach(function (b) { b.visible = false; });
    servers.d.beads.bounce.forEach(function (b) { b.visible = false; });

    // 控制链路
    var ctrlOn = s === 'rule';
    gfx.ctrlToP.mesh.visible = ctrlOn;
    gfx.ctrlToD.mesh.visible = ctrlOn;
    gfx.ctrlBeads.forEach(function (b) { b.visible = ctrlOn; });

    // 网络
    var netOn = (s === 'net' || s === 'rx' || s === 'mrqp');
    gfx.netP.mesh.visible = netOn;
    gfx.netBeads.forEach(function (b) { b.visible = (s === 'net' || s === 'rx'); });
    gfx.ackBeads.forEach(function (b) { b.visible = (s === 'mrqp'); });

    // HUD（MR/QP 面板）
    setVis(servers.p.hud, s === 'mrqp' || s === 'net');
    setVis(servers.d.hud, false);

    // KV 层块
    servers.p.kv.forEach(function (k) { k.visible = (s === 'compute' || s === 'paths'); });
    servers.d.kv.forEach(function (k) { k.visible = (s === 'land' || s === 'done'); });

    // 接收队列
    servers.d.rqGroup.visible = (s === 'rx' || s === 'land' || s === 'done');
    servers.d.rq.forEach(function (r) { r.material.emissiveIntensity = 0; });

    // 地面环：标明当前阶段“主角”是谁
    var pOn = (s === 'rule' || s === 'compute' || s === 'paths' || s === 'mrqp' || s === 'net');
    var dOn = (s === 'rx' || s === 'land' || s === 'done');
    if (gfx.ringp) gfx.ringp.material.opacity = pOn ? 0.16 : 0.06;
    if (gfx.ringd) gfx.ringd.material.opacity = dOn ? 0.16 : 0.06;

    // 标签（进剖面时整机标签全部关掉）
    labels.forEach(function (l) {
      var on = !detail.on && (!l.when || l.when.indexOf(state.stage) >= 0);
      l.el.setAttribute('data-on', on ? '1' : '0');
    });
    syncLabLabels();
  }

  /* ============================================================
   * 6. 每帧动画
   * ============================================================ */
  function animate(dt) {
    var s = STAGES[state.stage].id;
    var tt = state.time;

    // 呼吸基础
    var breath = 0.5 + 0.5 * Math.sin(tt * 2.0);

    // 控制链路珠子
    if (s === 'rule') {
      gfx.ctrlBeads.forEach(function (b) {
        var u = (tt * 0.35 + b.userData.off) % 1;
        b.position.copy(b.userData.curve.getPointAt(u));
      });
      gfx.ctrlGlow.material.opacity = 0.2 + 0.25 * breath;
    }

    // Prefill 计算：die / HBM 脉冲 + KV 逐层出现
    if (s === 'compute') {
      var e = 0.55 + 0.7 * breath;
      servers.p.dieMat.emissiveIntensity = e;
      servers.p.hbmMat.emissiveIntensity = 0.5 + 0.6 * Math.abs(Math.sin(tt * 3.1));
      // 8 个方块代表 32 层，播放时逐层出现（非播放态显示该步终态）
      var fracP = state.playing ? state.t : 1;
      var n = Math.max(1, Math.min(8, Math.round(fracP * 8)));
      servers.p.kv.forEach(function (k, i) {
        k.visible = i < n;
        k.rotation.y = tt * 0.6 + i * 0.7;
        k.scale.setScalar(0.9 + 0.12 * Math.sin(tt * 4 + i));
      });
    } else {
      servers.p.dieMat.emissiveIntensity = (s === 'paths' || s === 'mrqp') ? 0.45 : 0.3;
    }

    // 片内路线珠子
    function flowRoute(srv, key, speed, color) {
      var curve = srv.R[key].curve;
      srv.beads[key].forEach(function (b) {
        if (!b.visible) return;
        var u = (tt * speed + b.userData.off) % 1;
        b.position.copy(curve.getPointAt(u));
        var s2 = 0.9 + 0.5 * Math.sin(tt * 6 + b.userData.off * 6);
        b.scale.setScalar(s2);
      });
    }
    if (s === 'paths') {
      flowRoute(servers.p, 'direct', 0.42, CLR.gpu);
      flowRoute(servers.p, 'bounce', 0.3, CLR.cpu);
    }
    if (s === 'mrqp') flowRoute(servers.p, 'direct', 0.22, CLR.gpu);
    if (s === 'land' || s === 'done') flowRoute(servers.d, 'land', 0.4, CLR.kv);

    // MR / QP 状态推进
    if (s === 'mrqp') {
      var fracQ = state.playing ? state.t : 1;
      var lit = Math.max(1, Math.min(4, Math.ceil(fracQ * 4)));
      servers.p.qp.forEach(function (q, i) {
        q.material.emissiveIntensity = i < lit ? 1.5 : 0.05;
        q.material.color.setHex(i < lit ? 0x2a6d63 : 0x18333d);
      });
      servers.p.mrCard.material.emissiveIntensity = 0.4 + 1.2 * Math.abs(Math.sin(tt * 4));
      servers.p.mrGlow.material.opacity = 0.25 + 0.3 * breath;
      // 握手回传珠
      gfx.ackBeads.forEach(function (b) {
        var u = 1 - ((tt * 0.5 + b.userData.off) % 1);
        b.position.copy(gfx.netP.curve.getPointAt(u));
      });
      gfx.netBeads.forEach(function (b) {
        b.visible = true;
        var u = (tt * 0.16 + b.userData.off) % 1;
        b.position.copy(gfx.netP.curve.getPointAt(u));
      });
    }

    // 网络数据流
    if (s === 'net' || s === 'rx') {
      gfx.netBeads.forEach(function (b) {
        var u = (tt * (s === 'net' ? 0.34 : 0.26) + b.userData.off) % 1;
        b.position.copy(gfx.netP.curve.getPointAt(u));
      });
      gfx.switchPorts.forEach(function (p, i) {
        p.material.emissiveIntensity = 0.25 + 1.4 * Math.max(0, Math.sin(tt * 7 - i * 0.55));
      });
      gfx.switchGlow.material.opacity = 0.2 + 0.25 * breath;
    } else if (s !== 'mrqp') {
      gfx.switchPorts.forEach(function (p) { p.material.emissiveIntensity = 0.06; });
      gfx.switchGlow.material.opacity = 0.12;
    }

    // 接收队列填充
    if (s === 'rx' || s === 'land' || s === 'done') {
      var fracR = state.playing ? state.t : 1;
      var fill = (s === 'rx') ? Math.max(1, Math.min(6, Math.ceil(fracR * 6))) : 6;
      servers.d.rq.forEach(function (r, i) {
        var on = i < fill;
        r.material.emissiveIntensity = on ? (s === 'rx' ? 0.6 + 1.1 * Math.abs(Math.sin(tt * 5 - i)) : 0.9) : 0;
        r.material.color.setHex(on ? 0x1f5f57 : 0x122a33);
      });
      servers.d.nicMat.emissiveIntensity = 0.7 + 0.6 * breath;
      servers.d.nicGlow.material.opacity = 0.25 + 0.3 * breath;
    } else {
      servers.d.nicMat.emissiveIntensity = 0.4;
      servers.d.nicGlow.material.opacity = 0.1;
    }

    // 落地：Decode KV 块依次出现
    if (s === 'land' || s === 'done') {
      var fracD = (s === 'done') ? 1 : (state.playing ? state.t : 1);
      var n2 = Math.max(1, Math.min(8, Math.round(fracD * 8)));
      servers.d.kv.forEach(function (k, i) {
        k.visible = i < n2;
        k.rotation.y = tt * 0.5 + i * 0.8;
      });
      servers.d.dimmMat.emissiveIntensity = 0.5 + 0.5 * Math.abs(Math.sin(tt * 2.4));
    }

    // Decode 收尾：GPU 重新计算
    if (s === 'done') {
      servers.d.dieMat.emissiveIntensity = 0.6 + 0.7 * breath;
    } else {
      servers.d.dieMat.emissiveIntensity = 0.28;
    }

    // Prefill 网卡呼吸
    servers.p.nicMat.emissiveIntensity = (s === 'mrqp' || s === 'net') ? 0.8 + 0.7 * breath : 0.45;
    servers.p.nicGlow.material.opacity = (s === 'mrqp' || s === 'net') ? 0.25 + 0.35 * breath : 0.08;
  }

  /* ============================================================
   * 6.1 网卡剖面动画（四个相位各自循环）
   * ============================================================ */
  function animateLab() {
    var P = detail.parts;
    if (!P) return;
    var tt = state.time;
    var u = ((tt - detail.t0) % 6.8) / 6.8;
    var pulse = 0.55 + 0.95 * Math.abs(Math.sin(tt * 3.4));
    var ph = detail.phase;
    // 流动珠 → 走线 的对应表（名字不同，容易对错）
    var PK = { mr: 'pcie2mr', qp: 'qp2eng', sq: 'sq2tx', tx: 'tx2eng', out: 'eng2port', port: 'port2rx', rq: 'rx2rq', dma: 'dma' };

    function setTiles(list, n, onHex, onEmi) {
      list.forEach(function (b, i) {
        var on = i < n;
        b.material.emissiveIntensity = on ? onEmi * 0.7 : 0;
        b.material.color.setHex(on ? onHex : 0x17323c);
      });
    }
    function travel(key, prog, visible) {
      var b = P.beads[key];
      var path = P.paths[PK[key] || key];
      if (!b || !path) return;
      b.visible = !!visible;
      if (!visible) return;
      b.position.copy(path.curve.getPointAt(Math.max(0, Math.min(0.998, prog))));
    }

    // 复位
    setTiles(P.mrTiles, 0); setTiles(P.qpTiles, 0);
    setTiles(P.sq, 0, CLR.cpu); setTiles(P.tx, 0, CLR.cpu);
    setTiles(P.rx, 0, CLR.net); setTiles(P.rq, 0, 0x9db8f0); setTiles(P.cq, 0, 0x9db8f0);
    Object.keys(P.beads).forEach(function (k) { P.beads[k].visible = false; });
    if (P.engMat) P.engMat.emissiveIntensity = 0.16 + 0.22 * pulse;
    if (P.doorbell) P.doorbell.material.emissiveIntensity = 0.2 + 0.5 * Math.abs(Math.sin(tt * 6));

    if (ph === 0) {
      // MR 注册：往 MR 表写条目
      setTiles(P.mrTiles, Math.min(4, Math.floor(u * 4.2) + 1), 0x2f9a80, 1.0);
      travel('mr', u * 1.5, true);
    } else if (ph === 1) {
      // QP：四态推进 + 握手去回
      setTiles(P.qpTiles, Math.min(4, Math.floor(u * 3.6) + 1), 0x4558b4, 0.85);
      travel('qp', u < 0.5 ? u / 0.5 : 1 - (u - 0.5) / 0.5, true);
      travel('out', u < 0.5 ? u / 0.5 : 1 - (u - 0.5) / 0.5, true);
    } else if (ph === 2) {
      // 发送：SQ 入队 → TX 缓冲 → 出端口
      var nsq = Math.min(8, Math.max(1, Math.floor(u * 9) + 1));
      var ntx = Math.min(8, Math.max(0, Math.floor((u - 0.14) * 9)));
      setTiles(P.sq, nsq, 0xb07c34, 1.3);
      setTiles(P.tx, ntx, 0xc48f3f, 1.3);
      travel('sq', (u * 1.7) % 1, true);
      travel('tx', (u * 0.95) % 1, u > 0.14);
      travel('out', (u * 1.5) % 1, u > 0.22);
    } else {
      // 接收：端口 → RX 缓冲 → RQ → CQ / DMA 回主机
      var nrx = Math.min(8, Math.max(1, Math.floor(u * 8) + 1));
      var nrq = Math.min(8, Math.max(0, Math.floor((u - 0.1) * 8)));
      var ncq = Math.min(4, Math.max(0, Math.floor((u - 0.28) * 6)));
      setTiles(P.rx, nrx, 0x2f7cc0, 1.05);
      setTiles(P.rq, nrq, 0x4f62cc, 1.05);
      setTiles(P.cq, ncq, 0x36a08a, 1.05);
      travel('port', (u * 1.4) % 1, true);
      travel('rq', (u * 1.5) % 1, true);
      travel('dma', (u * 1.1) % 1, u > 0.3);
    }
  }

  /* ============================================================
   * 7. 相机
   * ============================================================ */
  function focusTo(name, soft) {
    var v = VIEWS[name] || VIEWS.overview;
    var p = new T.Vector3(v.p[0], v.p[1], v.p[2]);
    var t = new T.Vector3(v.t[0], v.t[1], v.t[2]);
    cam.tween = {
      p0: camera.position.clone(), t0: controls.target.clone(),
      p1: p, t1: t, k: 0, dur: soft ? 0.9 : 1.2
    };
  }

  function updateCamera(dt) {
    if (!cam.tween) {
      controls.update();
      return;
    }
    var tw = cam.tween;
    tw.k += dt / tw.dur;
    var k = Math.min(1, tw.k);
    var e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    camera.position.lerpVectors(tw.p0, tw.p1, e);
    controls.target.lerpVectors(tw.t0, tw.t1, e);
    controls.update();
    if (k >= 1) cam.tween = null;
  }

  /* ============================================================
   * 8. 标签投影
   * ============================================================ */
  function placeLabels(list, padL, padR) {
    var w = W, h = H;
    var v = new T.Vector3();
    for (var i = 0; i < list.length; i++) {
      var l = list[i];
      if (l.el.getAttribute('data-on') !== '1') continue;
      var p = l.anchor();
      v.set(p.x + l.off[0], p.y + l.off[1], p.z + l.off[2]).project(camera);
      if (v.z > 1) { l.el.style.opacity = '0'; continue; }
      var x = (v.x * 0.5 + 0.5) * w;
      var y = (-v.y * 0.5 + 0.5) * h;
      x = Math.max(padL, Math.min(w - padR, x));
      y = Math.max(96, Math.min(h - 96, y));
      l.el.style.transform = 'translate(-50%,-50%) translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
      l.el.style.opacity = '';
    }
  }

  function updateLabels() {
    if (detail.on) {
      placeLabels(labLabels, 14, 14);
    } else {
      var w = W;
      placeLabels(labels, w > 900 ? 240 : 12, w > 900 ? 120 : 12);
      labLabels.forEach(function (l) { l.el.style.opacity = '0'; });
    }
  }

  /* ============================================================
   * 9. 主循环
   * ============================================================ */
  function loop() {
    raf = requestAnimationFrame(loop);
    if (!active) return;
    var dt = Math.min(clock.getDelta(), 0.06);
    state.time += dt;

    if (state.playing) {
      state.t += (dt / state.dur) * state.speed;
      if (state.t >= 1) {
        if (state.stage < STAGES.length - 1) {
          state.stage += 1;
          state.t = 0;
          applyStage();
          focusTo(STAGES[state.stage].focus, true);
        } else {
          state.t = 1;
          state.playing = false;
          syncPlayBtn();
        }
        syncChrome();
      }
      syncSegs();
    }

    if (detail.on) animateLab();
    else animate(dt);
    updateCamera(dt);
    renderer.render(scene, camera);
    updateLabels();
  }

  /* ============================================================
   * 10. 页面 DOM
   * ============================================================ */
  function chrome() {
    var stepsHtml = STAGES.map(function (s, i) {
      return '<button type="button" class="r5-step" data-step="' + i + '">' +
        '<i>' + s.n + '</i><span>' + s.name + '</span><small>' + s.sub + '</small></button>';
    }).join('');

    root.innerHTML =
      '<div class="r5-canvas" id="r5-canvas"></div>' +
      '<div class="r5-labels" id="r5-labels"></div>' +
      '<div class="r5-head">' +
        '<div class="r5-eyebrow">DUAL-NODE · KV TRANSFER WALKTHROUGH</div>' +
        '<h1>两节点 KV 传输 · 三维逐跳</h1>' +
        '<p>Controller 选定 <b>P0 / D1</b> → Prefill 在 <b>GPU HBM</b> 算出 KV → <b>GPU 直连</b>或<b>CPU 中转</b> → 网卡 <b>MR 注册 / QP 建立</b> → NS-3 网络 → D1 网卡<b>接收队列</b> → 落到 <b>本地 DRAM</b></p>' +
      '</div>' +
      '<div class="r5-tools">' +
        '<button type="button" class="r5-btn" data-view="overview"><i>1</i>总览</button>' +
        '<button type="button" class="r5-btn" data-view="prefill"><i>2</i>Prefill 内部</button>' +
        '<button type="button" class="r5-btn" data-view="nic"><i>3</i>源网卡 MR/QP</button>' +
        '<button type="button" class="r5-btn" data-view="link"><i>4</i>网络</button>' +
        '<button type="button" class="r5-btn" data-view="nicd"><i>5</i>D1 接收网卡</button>' +
        '<button type="button" class="r5-btn" data-view="decode"><i>6</i>Decode 内部</button>' +
        '<button type="button" class="r5-btn r5-btn-lab" id="r5-lab-open"><i>NIC</i>网卡剖面</button>' +
      '</div>' +
      '<div class="r5-legend">' +
        '<div><i style="background:#53e3c4"></i>GPU 直连路径</div>' +
        '<div><i style="background:#f0b46a"></i>CPU 中转路径</div>' +
        '<div><i style="background:#5f9fe8"></i>RDMA / 网络</div>' +
        '<div><i class="dash" style="color:#a38bf2"></i>控制面决策</div>' +
      '</div>' +
      '<div class="r5-steps" id="r5-steps">' + stepsHtml + '</div>' +
      '<div class="r5-kpi">' +
        '<div><span>层数 / Flow</span><b>32 / 32<i>实测</i></b></div>' +
        '<div><span>单层 KV</span><b>2 MiB</b></div>' +
        '<div><span>汇聚排队</span><b>264,136<i>ns</i></b></div>' +
        '<div><span>MR+QP</span><b>2.5<i>ms</i></b></div>' +
        '<div><span>请求延迟</span><b>36.70<i>ms</i></b></div>' +
      '</div>' +
      '<div class="r5-narr" id="r5-narr"></div>' +
      '<div class="r5-bar" id="r5-bar">' +
        '<button type="button" class="r5-play" id="r5-play"><span class="play">▶</span><span class="pause">❚❚</span></button>' +
        '<button type="button" class="r5-skip" id="r5-prev" title="上一步">◀|</button>' +
        '<button type="button" class="r5-skip" id="r5-next" title="下一步">|▶</button>' +
        '<div class="r5-track" id="r5-track">' +
          STAGES.map(function () { return '<div class="r5-seg"><i></i></div>'; }).join('') +
        '</div>' +
        '<div class="r5-speed" id="r5-speed">' +
          '<button type="button" data-sp="0.6">0.6×</button>' +
          '<button type="button" data-sp="1" class="is-active">1×</button>' +
          '<button type="button" data-sp="1.6">1.6×</button>' +
        '</div>' +
        '<button type="button" class="r5-reset" id="r5-reset">重播</button>' +
      '</div>' +
      '<div class="r5-lab" id="r5-lab">' +
        '<div class="r5-lab-top">' +
          '<span class="r5-lab-eyebrow">NIC INTERNALS · RNIC 剖面</span>' +
          '<button type="button" class="r5-lab-back" id="r5-lab-back">← 返回两节点视图</button>' +
        '</div>' +
        '<h2>一块 RNIC 里：MR / QP 在哪登记，报文在哪排队</h2>' +
        '<div class="r5-lab-tabs">' +
          '<button type="button" data-phase="0">① MR 注册表</button>' +
          '<button type="button" data-phase="1">② QP 上下文</button>' +
          '<button type="button" data-phase="2">③ 发送 SQ → TX</button>' +
          '<button type="button" data-phase="3">④ 接收 RX → RQ</button>' +
        '</div>' +
        '<p class="r5-lab-desc" id="r5-lab-desc"></p>' +
      '</div>';

    // 绑定
    root.querySelectorAll('.r5-step').forEach(function (b) {
      b.addEventListener('click', function () { setStage(+b.getAttribute('data-step')); });
    });
    root.querySelectorAll('[data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        root.querySelectorAll('[data-view]').forEach(function (x) { x.classList.remove('is-active'); });
        b.classList.add('is-active');
        focusTo(b.getAttribute('data-view'), true);
      });
    });
    root.querySelector('#r5-play').addEventListener('click', function () {
      if (!state.playing && state.stage === STAGES.length - 1 && state.t >= 0.99) {
        state.stage = 0; state.t = 0; applyStage(); syncChrome();
      }
      state.playing = !state.playing;
      syncPlayBtn();
    });
    root.querySelector('#r5-prev').addEventListener('click', function () { setStage(state.stage - 1); });
    root.querySelector('#r5-next').addEventListener('click', function () { setStage(state.stage + 1); });
    root.querySelector('#r5-reset').addEventListener('click', function () {
      state.stage = 0; state.t = 0; state.playing = false;
      applyStage(); syncChrome(); focusTo('overview', true);
    });
    root.querySelectorAll('#r5-speed button').forEach(function (b) {
      b.addEventListener('click', function () {
        root.querySelectorAll('#r5-speed button').forEach(function (x) { x.classList.remove('is-active'); });
        b.classList.add('is-active');
        state.speed = parseFloat(b.getAttribute('data-sp'));
      });
    });
    root.querySelectorAll('.r5-seg').forEach(function (seg, i) {
      seg.addEventListener('click', function () { setStage(i); });
    });

    // 网卡剖面
    var labOpen = root.querySelector('#r5-lab-open');
    if (labOpen) labOpen.addEventListener('click', openDetail);
    root.querySelector('#r5-lab-back').addEventListener('click', closeDetail);
    root.querySelectorAll('#r5-lab [data-phase]').forEach(function (b) {
      b.addEventListener('click', function () {
        detail.phase = +b.getAttribute('data-phase');
        detail.t0 = state.time;
        syncDetail();
        syncLabLabels();
        focusTo(['labA', 'labA', 'labB', 'labC'][detail.phase] || 'lab', true);
      });
    });

    // 画布尺寸
    W = root.clientWidth || 1200;
    H = root.clientHeight || 760;
  }

  function syncChrome() {
    var s = STAGES[state.stage];
    root.querySelectorAll('.r5-step').forEach(function (b, i) {
      b.classList.toggle('is-active', i === state.stage);
      b.classList.toggle('is-done', i < state.stage);
    });

    var cmp = s.cmp ? '<div class="r5-cmp">' + s.cmp.map(function (c) {
      return '<div class="' + c.cls + '"><div class="k">' + c.k + '</div><div class="t">' + c.t + '</div></div>';
    }).join('') + '</div>' : '';

    root.querySelector('#r5-narr').innerHTML =
      '<div class="r5-narr-top">' +
        '<span class="r5-narr-id">STEP ' + s.n + ' / ' + STAGES.length + ' · ' + s.sub + '</span>' +
        '<span class="r5-tag' + (s.real ? ' is-real' : '') + '">' + s.tag + '</span>' +
      '</div>' +
      '<h2>' + s.title + '</h2>' +
      '<p class="r5-narr-desc">' + s.desc + '</p>' +
      cmp +
      '<p class="r5-narr-res">' + s.res + '</p>';

    syncSegs();
    syncPlayBtn();
    root.querySelectorAll('[data-view]').forEach(function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-view') === s.focus);
    });
  }

  function syncSegs() {
    root.querySelectorAll('.r5-seg').forEach(function (seg, i) {
      var bar = seg.firstElementChild;
      if (i < state.stage) { seg.classList.add('is-done'); bar.style.width = '100%'; }
      else if (i === state.stage) { seg.classList.remove('is-done'); bar.style.width = (state.t * 100).toFixed(1) + '%'; }
      else { seg.classList.remove('is-done'); bar.style.width = '0%'; }
    });
  }

  function syncPlayBtn() {
    var bar = root.querySelector('#r5-bar');
    bar.classList.toggle('is-playing', state.playing);
  }

  /* ============================================================
   * 10.1 网卡剖面：进入 / 退出 / 相位切换
   * ============================================================ */
  var LAB_DESC = [
    '<b>MR 注册</b>不搬数据，只在 <b>MR 表</b>里登记一条：rkey / 起始地址 / 长度 / 权限。之后 32 条 WRITE 全用这个 rkey 直接写对端内存，不再逐块申请。',
    '<b>QP 上下文</b>保存这条通信的状态与目标 QPN / PSN。建链时状态依次走过 <b>RESET → INIT → RTR → RTS</b>，走到 RTS 才允许发 WRITE；握手请求从传输引擎经 MAC 出端口。',
    '主机把 WQE 写进 <b>SQ（发送队列）</b>，doorbell 通知网卡；传输引擎取 WQE、生成 RDMA 包放进 <b>发送缓冲 TX</b>，再由 MAC 串行发出。<b>发送缓冲满了，WQE 就只能在 SQ 里等</b>——源端排队就发生在这里。',
    '报文先落 <b>接收缓冲 RX</b>，传输引擎按 QPN 匹配 <b>RQ（接收队列）</b>的 WQE，DMA 写入主机内存，最后在 <b>CQ（完成队列）</b>放一条 CQE。多源同时写同一目标时 RX 缓冲先满，后来的报文就在端口/缓冲前排队——那 264 μs 就排在这里。'
  ];

  function syncLabLabels() {
    labLabels.forEach(function (l) {
      var on = detail.on && (!l.when || l.when.indexOf(detail.phase) >= 0);
      l.el.setAttribute('data-on', on ? '1' : '0');
    });
  }

  function syncDetail() {
    var box = root.querySelector('#r5-lab');
    if (!box) return;
    box.querySelectorAll('[data-phase]').forEach(function (b) {
      b.classList.toggle('is-active', +b.getAttribute('data-phase') === detail.phase);
    });
    var d = box.querySelector('#r5-lab-desc');
    if (d) d.innerHTML = LAB_DESC[detail.phase] || '';
  }

  function openDetail() {
    if (!ready || !detail.group || detail.on) return;
    detail.on = true;
    detail.phase = 0;
    detail.t0 = state.time;
    state.playing = false;
    syncPlayBtn();
    worldObjs.forEach(function (o) { if (o) o.visible = false; });
    detail.group.visible = true;
    root.classList.add('is-detail');
    var h1 = root.querySelector('.r5-head h1');
    if (h1) h1.textContent = '网卡剖面 · RNIC 内部构成';
    var eb = root.querySelector('.r5-eyebrow');
    if (eb) eb.textContent = 'NIC INTERNALS · EXPLODED VIEW';
    syncDetail();
    syncLabLabels();
    labels.forEach(function (l) { l.el.setAttribute('data-on', '0'); });
    focusTo('lab', true);
  }

  function closeDetail() {
    if (!detail.on) return;
    detail.on = false;
    root.classList.remove('is-detail');
    var h1 = root.querySelector('.r5-head h1');
    if (h1) h1.textContent = '两节点 KV 传输 · 三维逐跳';
    var eb = root.querySelector('.r5-eyebrow');
    if (eb) eb.textContent = 'DUAL-NODE · KV TRANSFER WALKTHROUGH';
    if (detail.group) detail.group.visible = false;
    worldObjs.forEach(function (o) { if (o) o.visible = true; });
    syncLabLabels();
    applyStage();
    focusTo(STAGES[state.stage].focus, true);
  }

  /* ============================================================
   * 11. 初始化 / 对外接口
   * ============================================================ */
  function init() {
    if (ready) return;
    chrome();

    buildWorld();
    servers.p = buildServer('P0', 'P', -18, 0);
    servers.d = buildServer('D1', 'D', 18, Math.PI);
    buildController();
    buildSwitch();
    buildNetwork();
    buildLabels();
    buildNicLab();
    buildLabLabels();
    worldObjs = [servers.p.group, servers.d.group, gfx.ctrlGroup, gfx.switch,
      gfx.netP.mesh].concat(gfx.netBeads, gfx.ackBeads);
    layoutKV(servers.p, 'hbm');
    layoutKV(servers.d, 'dram');

    controls = new T.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 8;
    controls.maxDistance = 120;
    controls.maxPolarAngle = Math.PI * 0.495;
    controls.target.set(VIEWS.overview.t[0], VIEWS.overview.t[1], VIEWS.overview.t[2]);

    // 点击机器 → 聚焦
    var ray = new T.Raycaster();
    var ndc = new T.Vector2();
    var down = { x: 0, y: 0 };
    renderer.domElement.addEventListener('pointerdown', function (e) {
      down.x = e.clientX; down.y = e.clientY;
    });
    renderer.domElement.addEventListener('pointerup', function (e) {
      if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 5) return;
      var r = renderer.domElement.getBoundingClientRect();
      ndc.x = ((e.clientX - r.left) / r.width) * 2 - 1;
      ndc.y = -((e.clientY - r.top) / r.height) * 2 + 1;
      ray.setFromCamera(ndc, camera);
      var hit = ray.intersectObjects(pickables, false);
      if (hit.length) {
        var obj = hit[0].object;
        // 点网卡 → 打开网卡剖面
        if (obj.userData.nicPart) { openDetail(); return; }
        var f = obj.userData.focus;
        if (f) focusTo(f, true);
      }
    });

    // Esc 退出剖面
    document.addEventListener('keydown', function (e) {
      if (!active) return;
      if ((e.key === 'Escape' || e.key === 'Esc') && detail.on) closeDetail();
    });

    // Resize
    function onResize() {
      W = root.clientWidth; H = root.clientHeight;
      if (!W || !H) return;
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
      renderer.setSize(W, H, false);
    }
    window.addEventListener('resize', onResize);
    if (window.ResizeObserver) new ResizeObserver(onResize).observe(root);

    applyStage();
    syncChrome();

    // URL 参数：?stage=3 直接跳到某一步
    try {
      var q = new URLSearchParams(location.search).get('stage');
      if (q) {
        var idx = /^\d+$/.test(q) ? (+q - 1) : STAGES.findIndex(function (s) { return s.id === q; });
        if (idx >= 0 && idx < STAGES.length) {
          state.stage = idx;
          applyStage();
          syncChrome();
          API.snap(STAGES[idx].focus);
        }
      }
    } catch (e) {}

    ready = true;
    clock.getDelta();

    // URL 参数：?lab=1&phase=2 直接进网卡剖面（分享 / 截图用）
    try {
      var sp = new URLSearchParams(location.search);
      if (sp.get('lab') === '1') {
        openDetail();
        var ph = parseInt(sp.get('phase'), 10);
        if (ph >= 0 && ph <= 3) {
          detail.phase = ph;
          detail.t0 = state.time;
          // ?labu=0.8 可把剖面动画定格在某个进度（截图 / 讲解用）
          var lu = parseFloat(sp.get('labu'));
          if (lu >= 0 && lu <= 1) detail.t0 = state.time - lu * 6.8;
          syncDetail();
          syncLabLabels();
          API.snap(['labA', 'labA', 'labB', 'labC'][ph]);
        } else {
          API.snap('lab');
        }
      }
    } catch (e) {}

    if (!raf) loop();
  }

  var API = {
    render: function () {
      root.hidden = false;
      init();
      active = true;
      W = root.clientWidth; H = root.clientHeight;
      if (W && H) {
        camera.aspect = W / H;
        camera.updateProjectionMatrix();
        renderer.setSize(W, H, false);
      }
      clock.getDelta();
      if (!raf) loop();
    },
    hide: function () {
      root.hidden = true;
      active = false;
      state.playing = false;
      if (detail.on) closeDetail();
      if (ready) syncPlayBtn();
    },
    onEnter: function () {
      if (ready && !detail.on) { state.playing = false; focusTo(STAGES[state.stage].focus, false); }
    },
    // 调试/分享用：立即切到某个机位（无过渡）
    snap: function (name) {
      var v = VIEWS[name] || VIEWS.overview;
      cam.tween = null;
      camera.position.set(v.p[0], v.p[1], v.p[2]);
      controls.target.set(v.t[0], v.t[1], v.t[2]);
      controls.update();
    }
  };

  window.__RDMA5__ = API;
})();
