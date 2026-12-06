/* ============================================================================
 * serving-sim-engine.js
 * 4 机架 16 台服务器（8P + 8D）教学用轻量离散事件 + 迭代闭环推演引擎
 * 注：用于可视化演示 LLMServingSim 的调度、KV 块分配、P/D 移交与
 *     Python ↔ ASTRA-Sim 时钟闭环机制，所有数值为教学仿真示意，非后端实测。
 * ============================================================================ */
(function (global) {
  'use strict';

  const HBM_CAP_BLOCKS = 12; // 单台服务器可视化教学 KV Block 容量（12 格，4×3 布局，高压下可见向 MHD/RDMA 溢出）
  const MHD_CAP_BLOCKS = 48; // 单个共享 CXL 池（MHD-1 / MHD-3）教学容量

  // 对齐 evidence/e1-20261130/server-rank-endpoint-rack-role-map-16.csv 与 data.js
  const TOPOLOGY_SERVERS = [
    // Rack 1 (rackIdx 0): N1/N2 接入 MHD-1
    { id: 0, rack: 0, rackName: 'Rack 1', slot: 'N1', role: 'prefill', cxlCapable: true, mhdId: 'MHD-1' },
    { id: 1, rack: 0, rackName: 'Rack 1', slot: 'N3', role: 'prefill', cxlCapable: false, mhdId: null },
    { id: 2, rack: 0, rackName: 'Rack 1', slot: 'N2', role: 'decode', cxlCapable: true, mhdId: 'MHD-1' },
    { id: 3, rack: 0, rackName: 'Rack 1', slot: 'N4', role: 'decode', cxlCapable: false, mhdId: null },
    // Rack 2 (rackIdx 1): RDMA-Only
    { id: 4, rack: 1, rackName: 'Rack 2', slot: 'N1', role: 'prefill', cxlCapable: false, mhdId: null },
    { id: 5, rack: 1, rackName: 'Rack 2', slot: 'N3', role: 'prefill', cxlCapable: false, mhdId: null },
    { id: 6, rack: 1, rackName: 'Rack 2', slot: 'N2', role: 'decode', cxlCapable: false, mhdId: null },
    { id: 7, rack: 1, rackName: 'Rack 2', slot: 'N4', role: 'decode', cxlCapable: false, mhdId: null },
    // Rack 3 (rackIdx 2): N1/N2 接入 MHD-3
    { id: 8, rack: 2, rackName: 'Rack 3', slot: 'N1', role: 'prefill', cxlCapable: true, mhdId: 'MHD-3' },
    { id: 9, rack: 2, rackName: 'Rack 3', slot: 'N3', role: 'prefill', cxlCapable: false, mhdId: null },
    { id: 10, rack: 2, rackName: 'Rack 3', slot: 'N2', role: 'decode', cxlCapable: true, mhdId: 'MHD-3' },
    { id: 11, rack: 2, rackName: 'Rack 3', slot: 'N4', role: 'decode', cxlCapable: false, mhdId: null },
    // Rack 4 (rackIdx 3): RDMA-Only
    { id: 12, rack: 3, rackName: 'Rack 4', slot: 'N1', role: 'prefill', cxlCapable: false, mhdId: null },
    { id: 13, rack: 3, rackName: 'Rack 4', slot: 'N3', role: 'prefill', cxlCapable: false, mhdId: null },
    { id: 14, rack: 3, rackName: 'Rack 4', slot: 'N2', role: 'decode', cxlCapable: false, mhdId: null },
    { id: 15, rack: 3, rackName: 'Rack 4', slot: 'N4', role: 'decode', cxlCapable: false, mhdId: null }
  ];

  const PRESETS = {
    case1: {
      id: 'case1',
      name: 'Case 1 · 双请求入门',
      tag: '2 请求 · 看懂闭环',
      desc: '只有 2 个请求错峰到达：完整展示 Prefill 计算 → KV 移交 → Decode 逐字循环及 Continuous Batching 插队拼批。',
      config: { numReqs: 2, arrivalPattern: 'steady', lengthProfile: 'mixed', routingPolicy: 'LOAD', cxlEnabled: true, chunkedPrefill: false, seed: 101 }
    },
    case2: {
      id: 'case2',
      name: 'Case 2 · 24 并发集群调度',
      tag: '24 请求 · 8P+8D 协同',
      desc: '突发涌入 24 个长短混合请求：观察 Router 如何把压力分摊到 4 个机架的 8 台 Prefill，以及跨机架移交产生的 Leaf-Spine RDMA 流量。',
      config: { numReqs: 24, arrivalPattern: 'wave', lengthProfile: 'mixed', routingPolicy: 'LOAD', cxlEnabled: true, chunkedPrefill: true, seed: 202 }
    },
    case3: {
      id: 'case3',
      name: 'Case 3 · 显存高压与 CXL 分流',
      tag: '20 长上下文 · 溢出对比',
      desc: '20 个超长上下文请求同时施压：对比关闭 CXL（纯 RDMA 链路拥塞与显存溢出）与开启 Rack1/3 MHD 共享内存池的分流效果。',
      config: { numReqs: 20, arrivalPattern: 'burst', lengthProfile: 'long', routingPolicy: 'LOAD', cxlEnabled: true, chunkedPrefill: true, seed: 303 }
    }
  };

  // 可复现伪随机数生成器 (Mulberry32)
  function createRng(seed) {
    let a = (seed >>> 0) || 1;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /**
   * 根据用户配置现场生成请求列表（对应 --dataset JSONL 中的 Request 记录）
   */
  function generateRequests(cfg) {
    const n = clamp(parseInt(cfg.numReqs, 10) || 1, 1, 64);
    const rng = createRng(cfg.seed || 42);
    const reqs = [];

    // Case 1 固定成最清晰的 2 请求教学案例
    if (n === 2 && cfg.arrivalPattern === 'steady' && cfg.seed === 101) {
      return [
        {
          id: 'R01', idx: 1, arrivalMs: 0, promptTokens: 512, targetGen: 4,
          prefillChunks: cfg.chunkedPrefill ? 2 : 1, kvBlocks: 4, kvMB: 64
        },
        {
          id: 'R02', idx: 2, arrivalMs: 5.5, promptTokens: 256, targetGen: 3,
          prefillChunks: 1, kvBlocks: 3, kvMB: 48
        }
      ];
    }

    for (let i = 0; i < n; i++) {
      let arrivalMs = 0;
      if (cfg.arrivalPattern === 'burst') {
        arrivalMs = Number((rng() * 1.2).toFixed(1));
      } else if (cfg.arrivalPattern === 'steady') {
        arrivalMs = Number((i * 2.4 + rng() * 0.8).toFixed(1));
      } else {
        // wave: 3 波到达
        const wave = i % 3;
        arrivalMs = Number((wave * 11 + rng() * 3.2).toFixed(1));
      }

      let promptTokens, targetGen, kvBlocks;
      if (cfg.lengthProfile === 'short') {
        promptTokens = [128, 256, 384][Math.floor(rng() * 3)];
        targetGen = 3 + Math.floor(rng() * 3); // 3~5
        kvBlocks = 2 + Math.floor(rng() * 2);  // 2~3
      } else if (cfg.lengthProfile === 'long') {
        promptTokens = [1024, 1536, 2048][Math.floor(rng() * 3)];
        targetGen = 5 + Math.floor(rng() * 4); // 5~8
        kvBlocks = 5 + Math.floor(rng() * 3);  // 5~7 (容易触发 16 块溢出)
      } else {
        const tier = rng();
        if (tier < 0.45) {
          promptTokens = 256;
          targetGen = 3 + Math.floor(rng() * 3);
          kvBlocks = 2;
        } else if (tier < 0.82) {
          promptTokens = 512 + Math.floor(rng() * 2) * 256;
          targetGen = 4 + Math.floor(rng() * 3);
          kvBlocks = 3 + Math.floor(rng() * 2);
        } else {
          promptTokens = 1536;
          targetGen = 6 + Math.floor(rng() * 3);
          kvBlocks = 6;
        }
      }

      const prefillChunks = (cfg.chunkedPrefill && promptTokens >= 1024) ? 2 : 1;
      const kvMB = kvBlocks * 16;

      reqs.push({
        id: 'R' + String(i + 1).padStart(2, '0'),
        idx: i + 1,
        arrivalMs,
        promptTokens,
        targetGen,
        prefillChunks,
        kvBlocks,
        kvMB
      });
    }

    reqs.sort((a, b) => a.arrivalMs - b.arrivalMs || a.idx - b.idx);
    return reqs;
  }

  /**
   * 运行 4 机架 16 服务器离散事件 + 迭代闭环推演，生成每轮快照 snapshots[]
   */
  function simulate(rawConfig) {
    const cfg = Object.assign({
      numReqs: 12,
      arrivalPattern: 'wave',
      lengthProfile: 'mixed',
      routingPolicy: 'LOAD',
      cxlEnabled: true,
      chunkedPrefill: true,
      seed: 202
    }, rawConfig || {});

    const baseReqs = generateRequests(cfg);
    const rng = createRng((cfg.seed || 42) + 999);

    // 初始化请求运行时状态
    const reqMap = {};
    const reqList = baseReqs.map(r => {
      const obj = Object.assign({}, r, {
        status: 'pending', // pending -> waiting_p -> prefilling -> waiting_d -> decoding -> done
        prefillDoneChunks: 0,
        genDone: 0,
        pServer: null,
        dServer: null,
        handoffVia: null, // 'cxl' | 'rdma' | null
        handoffMhd: null,
        ttftMs: null,
        finishMs: null,
        timeline: [] // [{tick, simTimeMs, msg}]
      });
      reqMap[obj.id] = obj;
      return obj;
    });

    // 初始化 16 台服务器状态
    const servers = TOPOLOGY_SERVERS.map(meta => ({
      meta,
      waiting: [],     // reqId[]
      running: [],     // reqId[]
      kvAlloc: [],     // [{ reqId, tier: 'hbm' | 'mhd' | 'rdma' }]
      lastAction: 'idle',
      lastBatchInfo: '空闲',
      computeMs: 0,
      commMs: 0
    }));

    const prefillIds = servers.filter(s => s.meta.role === 'prefill').map(s => s.meta.id);
    const decodeIds = servers.filter(s => s.meta.role === 'decode').map(s => s.meta.id);

    let rrPrefill = 0;
    let rrDecode = 0;
    let simTimeMs = 0;
    let totalRdmaMB = 0;
    let totalCxlMB = 0;
    const snapshots = [];

    function countBlocks(srv, reqId) {
      return srv.kvAlloc.filter(b => b.reqId === reqId).length;
    }

    function hbmUsed(srv) {
      return srv.kvAlloc.filter(b => b.tier === 'hbm').length;
    }

    function mhdUsed(mhdId) {
      let c = 0;
      servers.forEach(s => {
        if (s.meta.mhdId === mhdId && cfg.cxlEnabled) {
          c += s.kvAlloc.filter(b => b.tier === 'mhd').length;
        }
      });
      return c;
    }

    function allocateBlocks(srv, reqId, count) {
      const need = count - countBlocks(srv, reqId);
      for (let i = 0; i < need; i++) {
        if (hbmUsed(srv) < HBM_CAP_BLOCKS) {
          srv.kvAlloc.push({ reqId, tier: 'hbm' });
        } else if (cfg.cxlEnabled && srv.meta.cxlCapable && mhdUsed(srv.meta.mhdId) < MHD_CAP_BLOCKS) {
          srv.kvAlloc.push({ reqId, tier: 'mhd' });
        } else {
          srv.kvAlloc.push({ reqId, tier: 'rdma' });
        }
      }
    }

    function releaseBlocks(srv, reqId) {
      srv.kvAlloc = srv.kvAlloc.filter(b => b.reqId !== reqId);
    }

    function pickPrefillServer() {
      if (cfg.routingPolicy === 'RR') {
        const id = prefillIds[rrPrefill % prefillIds.length];
        rrPrefill++;
        return id;
      }
      if (cfg.routingPolicy === 'RAND') {
        return prefillIds[Math.floor(rng() * prefillIds.length)];
      }
      // LOAD: 比较 waiting + running 总数及当前 KV 负载
      let best = prefillIds[0], bestScore = Infinity;
      for (const id of prefillIds) {
        const s = servers[id];
        const score = (s.waiting.length + s.running.length) * 10 + s.kvAlloc.length * 0.2;
        if (score < bestScore) { bestScore = score; best = id; }
      }
      return best;
    }

    function pickDecodeServer(fromServerId) {
      const fromMeta = servers[fromServerId].meta;
      if (cfg.routingPolicy === 'RR') {
        const id = decodeIds[rrDecode % decodeIds.length];
        rrDecode++;
        return id;
      }
      if (cfg.routingPolicy === 'RAND') {
        return decodeIds[Math.floor(rng() * decodeIds.length)];
      }
      // LOAD: 如果同机架启用了 CXL 且同机架 D 接入同一个 MHD，优先享受 CXL 同机架亲和性（除非过载）
      let best = decodeIds[0], bestScore = Infinity;
      for (const id of decodeIds) {
        const s = servers[id];
        const sameMhd = cfg.cxlEnabled && fromMeta.mhdId && s.meta.mhdId === fromMeta.mhdId;
        const sameRack = s.meta.rack === fromMeta.rack;
        const loadPenalty = (s.waiting.length + s.running.length) * 10 + (s.kvAlloc.length >= HBM_CAP_BLOCKS ? 6 : 0);
        const affinityBonus = sameMhd ? -4.5 : (sameRack ? -1.5 : 0);
        const score = loadPenalty + affinityBonus;
        if (score < bestScore) { bestScore = score; best = id; }
      }
      return best;
    }

    function captureSnapshot(tick, iterMs, computeMs, commMs, events, focusServerId, narrative) {
      const doneReqs = reqList.filter(r => r.status === 'done');
      const prefilledReqs = reqList.filter(r => r.ttftMs !== null);
      const avgTtft = prefilledReqs.length
        ? prefilledReqs.reduce((acc, r) => acc + r.ttftMs, 0) / prefilledReqs.length
        : 0;
      const avgTpot = doneReqs.length
        ? doneReqs.reduce((acc, r) => acc + ((r.finishMs - r.arrivalMs - r.ttftMs) / Math.max(1, r.targetGen)), 0) / doneReqs.length
        : 0;

      const mhd1Blocks = mhdUsed('MHD-1');
      const mhd3Blocks = mhdUsed('MHD-3');
      const rdmaEvents = events.filter(e => e.type === 'handoff' && e.via === 'rdma');
      const cxlEvents = events.filter(e => e.type === 'handoff' && e.via === 'cxl');
      const rdmaLoadPct = clamp(Math.round(rdmaEvents.length * 22 + (commMs > 1.5 ? 18 : 0)), 0, 100);

      snapshots.push({
        tick,
        simTimeMs: Number(simTimeMs.toFixed(1)),
        iterDurationMs: Number(iterMs.toFixed(2)),
        computeMs: Number(computeMs.toFixed(2)),
        commMs: Number(commMs.toFixed(2)),
        events: events.map(e => Object.assign({}, e)),
        focusServerId,
        narrative,
        rdmaLoadPct,
        totalRdmaMB,
        totalCxlMB,
        mhds: {
          'MHD-1': { enabled: cfg.cxlEnabled, usedBlocks: mhd1Blocks, capBlocks: MHD_CAP_BLOCKS, active: cxlEvents.some(e => e.mhdId === 'MHD-1') },
          'MHD-3': { enabled: cfg.cxlEnabled, usedBlocks: mhd3Blocks, capBlocks: MHD_CAP_BLOCKS, active: cxlEvents.some(e => e.mhdId === 'MHD-3') }
        },
        servers: servers.map(s => ({
          id: s.meta.id,
          rack: s.meta.rack,
          rackName: s.meta.rackName,
          slot: s.meta.slot,
          role: s.meta.role,
          cxlActive: cfg.cxlEnabled && s.meta.cxlCapable,
          mhdId: s.meta.mhdId,
          waiting: s.waiting.slice(),
          running: s.running.slice(),
          kvAlloc: s.kvAlloc.map(b => ({ reqId: b.reqId, tier: b.tier })),
          hbmUsed: hbmUsed(s),
          hbmCap: HBM_CAP_BLOCKS,
          state: s.lastAction,
          batchInfo: s.lastBatchInfo,
          computeMs: Number(s.computeMs.toFixed(2)),
          commMs: Number(s.commMs.toFixed(2))
        })),
        requests: reqList.map(r => ({
          id: r.id,
          idx: r.idx,
          arrivalMs: r.arrivalMs,
          promptTokens: r.promptTokens,
          targetGen: r.targetGen,
          kvBlocks: r.kvBlocks,
          kvMB: r.kvMB,
          status: r.status,
          prefillDoneChunks: r.prefillDoneChunks,
          prefillChunks: r.prefillChunks,
          genDone: r.genDone,
          pServer: r.pServer,
          dServer: r.dServer,
          handoffVia: r.handoffVia,
          handoffMhd: r.handoffMhd,
          ttftMs: r.ttftMs !== null ? Number(r.ttftMs.toFixed(1)) : null,
          finishMs: r.finishMs !== null ? Number(r.finishMs.toFixed(1)) : null,
          timeline: r.timeline.slice()
        })),
        kpi: {
          totalReqs: reqList.length,
          arrivedReqs: reqList.filter(r => r.status !== 'pending').length,
          doneReqs: doneReqs.length,
          waitingTotal: servers.reduce((a, s) => a + s.waiting.length, 0),
          runningTotal: servers.reduce((a, s) => a + s.running.length, 0),
          avgTtftMs: Number(avgTtft.toFixed(1)),
          avgTpotMs: Number(avgTpot.toFixed(2)),
          cxlHandoffs: reqList.filter(r => r.handoffVia === 'cxl').length,
          rdmaHandoffs: reqList.filter(r => r.handoffVia === 'rdma').length
        }
      });
    }

    // Tick 0: 初始准备态
    captureSnapshot(
      0, 0, 0, 0, [], 0,
      `仿真准备就绪：共加载 ${reqList.length} 个请求记录（--num-reqs=${reqList.length}），集群为 4 机架 16 台服务器（8 Prefill + 8 Decode）。点击「下一轮」启动仿真时钟。`
    );

    const MAX_TICKS = 140;
    for (let tick = 1; tick <= MAX_TICKS; tick++) {
      const pending = reqList.filter(r => r.status === 'pending');
      const activeExist = reqList.some(r => r.status !== 'pending' && r.status !== 'done');

      if (!pending.length && !activeExist) break;

      const tickEvents = [];

      // 如果当前没有任何排队或运行中的请求，快进仿真时钟到下一批请求到达
      if (!activeExist && pending.length && pending[0].arrivalMs > simTimeMs) {
        simTimeMs = pending[0].arrivalMs;
      }

      // 1) 请求到达 & Router 分发到 Prefill 实例
      let newlyArrived = 0;
      for (const req of reqList) {
        if (req.status === 'pending' && req.arrivalMs <= simTimeMs + 0.001) {
          const pId = pickPrefillServer();
          req.status = 'waiting_p';
          req.pServer = pId;
          req.timeline.push({ tick, simTimeMs: Number(simTimeMs.toFixed(1)), msg: `到达并由 Router(${cfg.routingPolicy}) 派发至 S${pId} (${servers[pId].meta.rackName}-${servers[pId].meta.slot} Prefill)` });
          servers[pId].waiting.push(req.id);
          tickEvents.push({ type: 'route', reqId: req.id, toServer: pId });
          newlyArrived++;
        }
      }

      // 2) Scheduler 组 Batch + BlockPool 分配 + 执行一步计算
      let maxComputeMs = 0;
      let maxCommMs = 0;
      let prefillRunCount = 0;
      let decodeRunCount = 0;
      const finishedPrefills = [];
      const finishedDecodes = [];

      for (const srv of servers) {
        srv.computeMs = 0;
        srv.commMs = 0;
        srv.lastAction = 'idle';
        srv.lastBatchInfo = '空闲';

        if (srv.meta.role === 'prefill') {
          // Prefill 调度：优先继续分块中的 running，否则从 waiting 取最多 2 个请求组成 Batch
          while (srv.running.length < 2 && srv.waiting.length > 0) {
            const rid = srv.waiting.shift();
            const r = reqMap[rid];
            r.status = 'prefilling';
            srv.running.push(rid);
            allocateBlocks(srv, rid, r.kvBlocks);
          }

          if (srv.running.length > 0) {
            srv.lastAction = 'prefill';
            const batchReqs = srv.running.map(id => reqMap[id]);
            const batchTokens = batchReqs.reduce((acc, r) => acc + Math.round(r.promptTokens / r.prefillChunks), 0);
            // 基于 profile 估算 Prefill 步耗时
            srv.computeMs = 1.4 + (batchTokens / 512) * 1.15;
            if (srv.computeMs > maxComputeMs) maxComputeMs = srv.computeMs;
            prefillRunCount += batchReqs.length;
            srv.lastBatchInfo = `Prefill ${batchReqs.map(r => r.id).join('+')} (${batchTokens} tok)`;

            const stillRunning = [];
            for (const r of batchReqs) {
              r.prefillDoneChunks++;
              if (r.prefillDoneChunks >= r.prefillChunks) {
                finishedPrefills.push({ req: r, fromServer: srv.meta.id });
              } else {
                r.timeline.push({ tick, simTimeMs: Number(simTimeMs.toFixed(1)), msg: `在 S${srv.meta.id} 完成 Chunked Prefill (${r.prefillDoneChunks}/${r.prefillChunks})` });
                stillRunning.push(r.id);
              }
            }
            srv.running = stillRunning;
          }
        } else {
          // Decode 调度：Continuous Batching 接纳 waiting_d 请求，最多同批 6 个序列
          while (srv.running.length < 6 && srv.waiting.length > 0) {
            const rid = srv.waiting.shift();
            const r = reqMap[rid];
            r.status = 'decoding';
            srv.running.push(rid);
            allocateBlocks(srv, rid, r.kvBlocks);
          }

          if (srv.running.length > 0) {
            srv.lastAction = 'decode';
            const batchReqs = srv.running.map(id => reqMap[id]);
            // Decode 算力小但受 KV 显存带宽/RDMA 远端块读取影响
            const hasRemoteRdmaKv = srv.kvAlloc.some(b => b.tier === 'rdma');
            const hasCxlMhdKv = srv.kvAlloc.some(b => b.tier === 'mhd');
            srv.computeMs = 0.75 + batchReqs.length * 0.14;
            if (hasRemoteRdmaKv) srv.commMs += 0.65;
            else if (hasCxlMhdKv) srv.commMs += 0.18;

            if (srv.computeMs > maxComputeMs) maxComputeMs = srv.computeMs;
            if (srv.commMs > maxCommMs) maxCommMs = srv.commMs;
            decodeRunCount += batchReqs.length;
            srv.lastBatchInfo = `Decode Batch×${batchReqs.length} (${batchReqs.slice(0, 3).map(r => r.id).join(',')}${batchReqs.length > 3 ? '…' : ''})`;

            const stillRunning = [];
            for (const r of batchReqs) {
              r.genDone++;
              if (r.genDone >= r.targetGen) {
                finishedDecodes.push({ req: r, serverId: srv.meta.id });
              } else {
                stillRunning.push(r.id);
              }
            }
            srv.running = stillRunning;
          }
        }
      }

      // 3) P → D 请求与 KV-Cache 移交（ASTRA-Sim / NS-3 建模网络耗时）
      let rdmaFlowCountThisTick = 0;
      const handoffTemp = [];
      for (const item of finishedPrefills) {
        const dId = pickDecodeServer(item.fromServer);
        const pMeta = servers[item.fromServer].meta;
        const dMeta = servers[dId].meta;
        const viaCxl = cfg.cxlEnabled && pMeta.mhdId && pMeta.mhdId === dMeta.mhdId;
        if (!viaCxl) rdmaFlowCountThisTick++;
        handoffTemp.push({ item, dId, viaCxl, mhdId: viaCxl ? pMeta.mhdId : null });
      }

      for (const h of handoffTemp) {
        const { item, dId, viaCxl, mhdId } = h;
        const req = item.req;
        const xferMs = viaCxl
          ? 0.25 + (req.kvMB / 512) * 0.4
          : 1.15 + (req.kvMB / 128) * 0.65 + Math.max(0, rdmaFlowCountThisTick - 1) * 0.35;

        if (viaCxl) totalCxlMB += req.kvMB;
        else totalRdmaMB += req.kvMB;

        servers[item.fromServer].commMs += xferMs;
        if (xferMs > maxCommMs) maxCommMs = xferMs;

        // 释放 P 侧 KV 块，准备在 D 侧接管
        releaseBlocks(servers[item.fromServer], req.id);
        req.dServer = dId;
        req.status = 'waiting_d';
        req.handoffVia = viaCxl ? 'cxl' : 'rdma';
        req.handoffMhd = mhdId;
        servers[dId].waiting.push(req.id);

        tickEvents.push({
          type: 'handoff',
          reqId: req.id,
          fromServer: item.fromServer,
          toServer: dId,
          via: req.handoffVia,
          mhdId,
          sizeMB: req.kvMB,
          latMs: Number(xferMs.toFixed(2))
        });
      }

      // 4) 本轮 ASTRA-Sim 返回总周期耗时，推进全局时钟
      const iterMs = Math.max(0.5, maxComputeMs + maxCommMs);
      simTimeMs += iterMs;

      // 更新刚完成 Prefill 与刚完成全部 Decode 的请求指标
      for (const h of handoffTemp) {
        const r = h.item.req;
        r.ttftMs = simTimeMs - r.arrivalMs;
        r.timeline.push({
          tick,
          simTimeMs: Number(simTimeMs.toFixed(1)),
          msg: `S${h.item.fromServer} 完成 Prefill，通过 ${h.viaCxl ? `${h.mhdId} (CXL 共享池)` : 'Leaf-Spine RDMA'} 将 ${r.kvMB}MB KV 移交至 S${h.dId} (TTFT=${r.ttftMs.toFixed(1)}ms)`
        });
      }

      for (const f of finishedDecodes) {
        const r = f.req;
        r.status = 'done';
        r.finishMs = simTimeMs;
        releaseBlocks(servers[f.serverId], r.id);
        r.timeline.push({
          tick,
          simTimeMs: Number(simTimeMs.toFixed(1)),
          msg: `在 S${f.serverId} 完成全部 ${r.targetGen} 步 Decode 并释放 KV 块（总耗时 ${(r.finishMs - r.arrivalMs).toFixed(1)}ms）`
        });
        tickEvents.push({ type: 'done', reqId: r.id, serverId: f.serverId });
      }

      // 挑一台本轮最活跃的服务器作为闭环焦点
      let focusServerId = 0;
      let bestBusy = -1;
      for (const s of servers) {
        const score = (s.lastAction !== 'idle' ? 10 : 0) + s.running.length * 2 + s.waiting.length + (s.commMs > 0 ? 1 : 0);
        if (score > bestBusy) { bestBusy = score; focusServerId = s.meta.id; }
      }

      // 生成大白话实况播报
      const parts = [];
      if (newlyArrived > 0) parts.push(`新到达 ${newlyArrived} 个请求并由 Router(${cfg.routingPolicy}) 分发进 waiting 队列`);
      if (prefillRunCount > 0 || decodeRunCount > 0) {
        const act = [];
        if (prefillRunCount > 0) act.push(`${prefillRunCount} 个请求在 Prefill 计算`);
        if (decodeRunCount > 0) act.push(`${decodeRunCount} 个请求在 Decode 同批生成`);
        parts.push(`本轮调度 ${act.join('、')}`);
      }
      if (handoffTemp.length > 0) {
        const cxlN = handoffTemp.filter(h => h.viaCxl).length;
        const rdmaN = handoffTemp.length - cxlN;
        const viaStr = [cxlN ? `${cxlN} 次走 CXL(MHD)` : '', rdmaN ? `${rdmaN} 次走 RDMA 网络` : ''].filter(Boolean).join('，');
        parts.push(`完成 ${handoffTemp.length} 次 P→D KV 移交（${viaStr}）`);
      }
      if (finishedDecodes.length > 0) {
        parts.push(`${finishedDecodes.map(f => f.req.id).join('、')} 全部生成完毕并释放显存`);
      }
      parts.push(`ASTRA-Sim 反馈本轮耗时 +${iterMs.toFixed(2)}ms（计算 ${maxComputeMs.toFixed(2)}ms + 通信 ${maxCommMs.toFixed(2)}ms），时钟推进至 ${simTimeMs.toFixed(1)}ms`);

      captureSnapshot(tick, iterMs, maxComputeMs, maxCommMs, tickEvents, focusServerId, parts.join('；') + '。');
    }

    return {
      config: cfg,
      requests: baseReqs,
      snapshots,
      topology: TOPOLOGY_SERVERS
    };
  }

  global.__SERVING_ENGINE__ = {
    PRESETS,
    TOPOLOGY_SERVERS,
    HBM_CAP_BLOCKS,
    MHD_CAP_BLOCKS,
    generateRequests,
    simulate
  };
})(window);
