/* ============================================================================
 * serving-page.js — 07 / LLMServingSim 交互式教学沙盘
 * 基于 4 机架 16 服务器（8P + 8D）示例，支持自定义请求数现场生成与单步闭环演示，
 * 并将源码映射与 E0/E1/RICA 实验核对信息完整保留在「源码与核对」抽屉中。
 * ============================================================================ */
(function () {
  'use strict';

  const root = document.getElementById('serving-view');
  const ENGINE = window.__SERVING_ENGINE__;
  const GH_BASE = 'https://github.com/casys-kaist/LLMServingSim/blob/main/';

  // 原有 12 个上游模块与实验核对元数据（完整保留供「源码与核对」Tab 查阅）
  const MODULES = [
    { id: 'input', n: '01', title: '请求输入', sub: 'JSONL → Request', group: '输入与到达', kind: 'code', role: '读取数据集中的请求记录，形成 Request。到达时间、输入 token 数和目标输出 token 数来自记录。', input: '--dataset 指向的 JSONL', output: 'Request 与未来到达队列', files: ['serving/core/router.py', 'serving/core/request.py'], flags: ['--dataset', '--num-reqs'], exp: '本教学沙盘允许输入 --num-reqs 并在前端现场生成等效 Request 列表供实时演示。' },
    { id: 'queue', n: '02', title: '到达与等待队列', sub: 'pending → waiting', group: '输入与到达', kind: 'code', role: 'Router 暂存尚未到达的请求。仿真时钟到达后，按路由策略交给某实例的 Scheduler waiting 队列。', input: 'Request、arrival_time_ns、当前仿真时间', output: '实例 waiting 队列', files: ['serving/core/router.py', 'serving/__main__.py'], flags: ['--request-routing-policy'], exp: '可在上方 4×4 机架矩阵直接观察每台机器的 Wait 队列胶囊变化。' },
    { id: 'instances', n: '03', title: '实例与 P/D 角色', sub: 'cluster config', group: '路由与调度', kind: 'code', role: '集群配置定义 serving 实例与设备资源。P/D 分离时，先将请求送到 prefill 实例，完成后再转给 decode 实例。', input: 'cluster JSON、实例与设备映射', output: '可路由的 Prefill / Decode 实例', files: ['serving/core/config_builder.py', 'serving/core/router.py', 'configs/cluster/README.md'], local: ['cluster16_llama8b_1gpu_per_server_pd8_8.json', 'server-rank-endpoint-rack-role-map-16.csv', 'cluster16-configuration-audit.md'], flags: ['--cluster-config'], exp: '已核对 2026-11-30 配置存档：16 逻辑服务器、4 机架、每机架 2P+2D。当日审计曾指出 24 仿真 NPU ID 与 16 物理端点映射问题，实际运行需核对新版源码。' },
    { id: 'router', n: '04', title: '跨实例路由', sub: 'Router.route', group: '路由与调度', kind: 'code', role: '根据所选策略（LOAD / RR / RAND / CUSTOM）为已到达请求选择实例；不负责单步 batch 的 token 预算。', input: '已到达请求、实例队列状态', output: '实例 ID 与 waiting 入队', files: ['serving/core/router.py'], flags: ['--request-routing-policy'], exp: '沙盘支持在顶部实时切换 LOAD / RR / RAND 观察 8 台 Prefill 的负载均衡差异。' },
    { id: 'scheduler', n: '05', title: '实例调度器', sub: 'running / waiting', group: '路由与调度', kind: 'code', role: '每轮先处理 running，再从 waiting 接纳新请求；受序列数、token 预算及 KV 块是否可分配限制。', input: '实例队列、时钟、预算、空闲 KV 块', output: '本轮 Batch 或空轮', files: ['serving/core/scheduler.py'], flags: ['--max-num-seqs', '--max-num-batched-tokens'], exp: '点击任意服务器即可在「单机透视」中看到该机的 running Batch 与 waiting 队列。' },
    { id: 'batch', n: '06', title: '连续批处理 / 分块', sub: 'Batch / chunked prefill', group: '执行计划', kind: 'optional', role: 'Batch 汇集本轮请求；分块 Prefill 通过阈值把长提示词拆到多个调度轮次，属于可选配置开关。', input: '调度选中的请求、token 预算', output: 'Batch 的 q_list、k_list 等信息', files: ['serving/core/scheduler.py', 'serving/core/request.py'], flags: ['--enable-chunked-prefill', '--long-prefill-token-threshold'], exp: '沙盘顶部提供「分块 Prefill」开关，开启后长 Prompt 会拆成多轮计算。' },
    { id: 'memory', n: '07', title: 'KV Block / Memory', sub: 'BlockPool · MemoryModel', group: '执行计划', kind: 'code', role: '按池跟踪 KV 块容量、分配与回收，供调度器决定能否执行。上游包含可选前缀缓存和分层内存。', input: '请求 token 需求、池容量和块大小', output: '块分配结果、可用容量', files: ['serving/core/block_pool.py', 'serving/core/kv_cache_manager.py', 'serving/core/memory_model.py'], flags: ['--block-size', '--npu-memory-utilization', '--enable-prefix-caching'], exp: '历史记录称 E1-B3-A 接入过 CPU BlockPool；本沙盘用 16 格方块直观演示 HBM 占满后向 MHD(CXL) 或 RDMA 的溢出。' },
    { id: 'pd', n: '08', title: 'Prefill → Decode', sub: '计算与请求移交', group: '执行计划', kind: 'code', role: 'Prefill 处理输入，Decode 逐轮推进生成。P/D 分离时，上游移交请求并按 KV 大小与链路带宽建模传输成本。', input: 'Batch、P/D 实例配置', output: '完成的 prefill/decode 步、移交事件', files: ['serving/core/router.py', 'serving/core/scheduler.py'], flags: ['--cluster-config'], exp: '主画布上的飞线直接展示 P→D 移交：青绿弧线表示走 CXL MHD，蓝弧线表示走 Leaf-Spine RDMA。' },
    { id: 'rdma', n: '09', title: 'KV RDMA 读写', sub: '项目实验扩展', group: '网络与结果', kind: 'extension', role: '研究实验把 KV 量映射为 WRITE / READ 网络事件，并用地址目录关联请求、层和远端位置。', input: 'KV 大小、P/D 端点、远端地址', output: 'RDMA flow / FCT 与目录状态', files: [], flags: [], exp: '历史记录：E1-B1 单请求 32 WRITE；E1-B2 单请求 32 WRITE + 32 READ。当前纯前端仓库无改造源码，仅作教学示意。' },
    { id: 'trace', n: '10', title: '层级轨迹与执行图', sub: 'Trace → Chakra .et', group: '网络与结果', kind: 'code', role: 'Trace Generator 依据模型架构和 profile 数据生成逐层时延行；Graph Generator 转成 Chakra 执行图供 ASTRA-Sim 消费。', input: 'Batch、模型架构、profile DB', output: 'trace rows、Chakra .et', files: ['serving/core/trace_generator.py', 'serving/core/graph_generator.py'], flags: ['--save-trace-text', '--keep-inputs'], exp: '对应下方闭环图中的「Trace & Chakra .et」节点。' },
    { id: 'backend', n: '11', title: 'ASTRA-Sim / NS-3', sub: '计算通信与网络', group: '网络与结果', kind: 'external', role: 'Python Controller 将 .et 送给 ASTRA-Sim，读取返回的周期数，从而推进 Python 侧仿真时钟并进入下一轮循环。', input: 'Chakra 图、系统与网络配置', output: 'batch 周期数（cycles）', files: ['serving/core/controller.py', 'serving/__main__.py'], flags: ['--network-backend'], exp: '主画布下方闭环图重点突出这一步的「耗时回传 → 推动时钟 → 下一轮循环」。' },
    { id: 'metrics', n: '12', title: '指标输出', sub: 'CSV / FCT', group: '网络与结果', kind: 'code', role: '调度器消费后端周期数，更新请求状态与延迟，最终写出请求级 CSV（TTFT、TPOT、latency 等）。', input: '完成事件、周期数、请求时间戳', output: '请求级 CSV 与统计指标', files: ['serving/__main__.py', 'serving/core/scheduler.py'], flags: ['--output'], exp: '顶部 KPI 条与「请求清单」表格实时展示当前推演下的 TTFT / TPOT（教学示意值）。' }
  ];

  const DOCS = {
    lifecycle: 'https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/request-lifecycle.md',
    architecture: 'https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/architecture.mdx',
    scheduling: 'https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/scheduling/continuous-batching.md',
    config: 'https://llmservingsim.ai/docs/reference/cluster-config'
  };

  const REQ_COLORS = ['#53e3c4', '#5f9fe8', '#e6a056', '#a38bf2', '#91e4ff', '#e3cf7d', '#6ee7b7', '#f472b6'];

  const state = {
    presetId: 'case1',
    config: Object.assign({}, ENGINE.PRESETS.case1.config),
    simResult: null,
    tick: 0,
    playing: false,
    speedMs: 1100,
    timer: null,
    selectedServerId: 0,
    selectedReqId: 'R01',
    rightTab: 'live', // 'live' | 'node' | 'code'
    selectedModuleId: 'scheduler',
    evidenceScenario: 'upstream', // 'upstream' | 'e0' | 'e1' | 'rica'
    showDatasetModal: false
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function reqColor(reqId) {
    const n = parseInt(String(reqId).replace(/\D/g, ''), 10) || 1;
    return REQ_COLORS[(n - 1) % REQ_COLORS.length];
  }

  function runSimulation(resetTick) {
    pause();
    state.simResult = ENGINE.simulate(state.config);
    if (resetTick !== false) state.tick = 0;
    else state.tick = Math.min(state.tick, state.simResult.snapshots.length - 1);
    const snap = currentSnap();
    if (snap && snap.requests.length) {
      if (!snap.requests.some(r => r.id === state.selectedReqId)) {
        state.selectedReqId = snap.requests[0].id;
      }
    }
    if (snap && state.tick > 0) {
      state.selectedServerId = snap.focusServerId;
    }
  }

  function currentSnap() {
    if (!state.simResult) runSimulation(true);
    const snaps = state.simResult.snapshots;
    return snaps[Math.max(0, Math.min(state.tick, snaps.length - 1))];
  }

  function pause() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    state.playing = false;
  }

  function stepBy(delta) {
    const maxTick = state.simResult.snapshots.length - 1;
    const next = Math.max(0, Math.min(maxTick, state.tick + delta));
    if (next === state.tick) return false;
    state.tick = next;
    const snap = currentSnap();
    if (snap && delta > 0) state.selectedServerId = snap.focusServerId;
    render();
    return true;
  }

  function togglePlay() {
    if (state.playing) {
      pause();
      render();
      return;
    }
    const maxTick = state.simResult.snapshots.length - 1;
    if (state.tick >= maxTick) state.tick = 0;
    state.playing = true;
    render();
    state.timer = setInterval(() => {
      const moved = stepBy(1);
      if (!moved) {
        pause();
        render();
      }
    }, state.speedMs);
  }

  function applyPreset(presetId) {
    const p = ENGINE.PRESETS[presetId];
    if (!p) return;
    state.presetId = presetId;
    state.config = Object.assign({}, p.config);
    runSimulation(true);
    render();
  }

  // ---------------- 渲染顶部控制与现场生成器 ----------------
  function renderTopBar(snap) {
    const cfg = state.config;
    const maxTick = state.simResult.snapshots.length - 1;
    const kpi = snap.kpi;

    const presetsHtml = Object.values(ENGINE.PRESETS).map(p => `
      <button type="button" class="sp-preset-btn ${state.presetId === p.id ? 'is-active' : ''}" data-preset="${p.id}" title="${esc(p.desc)}">
        <strong>${esc(p.name)}</strong>
        <span>${esc(p.tag)}</span>
      </button>
    `).join('');

    return `
      <header class="sp-top">
        <div class="sp-top-row1">
          <div class="sp-title-block">
            <div class="sp-eyebrow">07 / LLM SERVING SIMULATOR · 4 RACKS × 16 SERVERS (8P + 8D)</div>
            <h1>大模型推理集群运转沙盘</h1>
          </div>
          <div class="sp-presets" role="group" aria-label="教学预设剧本">${presetsHtml}</div>
          <div class="sp-kpis">
            <div class="sp-kpi"><span>仿真时钟</span><b>${snap.simTimeMs.toFixed(1)} ms</b></div>
            <div class="sp-kpi"><span>完成请求</span><b>${kpi.doneReqs} / ${kpi.totalReqs}</b></div>
            <div class="sp-kpi"><span>平均 TTFT</span><b>${kpi.avgTtftMs ? kpi.avgTtftMs + ' ms' : '—'}</b></div>
            <div class="sp-kpi"><span>平均 TPOT</span><b>${kpi.avgTpotMs ? kpi.avgTpotMs + ' ms' : '—'}</b></div>
            <div class="sp-kpi"><span>移交 CXL/RDMA</span><b><i class="c-cxl">${kpi.cxlHandoffs}</i> / <i class="c-rdma">${kpi.rdmaHandoffs}</i></b></div>
          </div>
        </div>

        <div class="sp-top-row2">
          <div class="sp-gen-bar">
            <span class="sp-gen-badge">⚡ 现场请求生成器</span>
            <label class="sp-field">
              <span>请求数</span>
              <input id="sp-num-reqs" type="number" min="1" max="64" value="${cfg.numReqs}" />
            </label>
            <label class="sp-field">
              <span>到达节奏</span>
              <select id="sp-arrival">
                <option value="burst" ${cfg.arrivalPattern === 'burst' ? 'selected' : ''}>突发齐发 (Burst)</option>
                <option value="steady" ${cfg.arrivalPattern === 'steady' ? 'selected' : ''}>错峰均匀 (Steady)</option>
                <option value="wave" ${cfg.arrivalPattern === 'wave' ? 'selected' : ''}>多波脉冲 (Wave)</option>
              </select>
            </label>
            <label class="sp-field">
              <span>上下文长度</span>
              <select id="sp-length">
                <option value="short" ${cfg.lengthProfile === 'short' ? 'selected' : ''}>短对话</option>
                <option value="mixed" ${cfg.lengthProfile === 'mixed' ? 'selected' : ''}>长短混合</option>
                <option value="long" ${cfg.lengthProfile === 'long' ? 'selected' : ''}>超长 (易溢出)</option>
              </select>
            </label>
            <label class="sp-field">
              <span>路由策略</span>
              <select id="sp-routing">
                <option value="LOAD" ${cfg.routingPolicy === 'LOAD' ? 'selected' : ''}>LOAD (最少负载)</option>
                <option value="RR" ${cfg.routingPolicy === 'RR' ? 'selected' : ''}>RR (轮询)</option>
                <option value="RAND" ${cfg.routingPolicy === 'RAND' ? 'selected' : ''}>RAND (随机)</option>
              </select>
            </label>
            <label class="sp-toggle" title="Rack 1 和 Rack 3 启用共享 CXL 内存池 (MHD-1 / MHD-3)">
              <input id="sp-cxl-toggle" type="checkbox" ${cfg.cxlEnabled ? 'checked' : ''} />
              <span>R1/R3 启用 CXL(MHD)</span>
            </label>
            <label class="sp-toggle" title="超长 Prompt 拆成多轮分块预填充">
              <input id="sp-chunk-toggle" type="checkbox" ${cfg.chunkedPrefill ? 'checked' : ''} />
              <span>分块 Prefill</span>
            </label>
            <button type="button" class="sp-btn-primary" id="sp-generate">生成并推演</button>
            <button type="button" class="sp-btn-ghost" id="sp-show-reqs">📋 请求清单 (${kpi.totalReqs})</button>
          </div>

          <div class="sp-transport">
            <button type="button" id="sp-prev" title="上一轮" ${state.tick <= 0 ? 'disabled' : ''}>◀|</button>
            <button type="button" id="sp-play" class="is-play">${state.playing ? '❚❚ 暂停' : '▶ 自动播放'}</button>
            <button type="button" id="sp-next" title="下一轮" ${state.tick >= maxTick ? 'disabled' : ''}>|▶ 下一轮</button>
            <div class="sp-slider-wrap">
              <input id="sp-slider" type="range" min="0" max="${maxTick}" value="${state.tick}" />
              <span>第 <b>${state.tick}</b> / ${maxTick} 轮</span>
            </div>
            <button type="button" id="sp-speed" title="切换播放速度">${state.speedMs === 1100 ? '1x' : state.speedMs === 600 ? '2x' : '4x'}</button>
            <button type="button" id="sp-reset" title="回到第 0 轮">重置</button>
          </div>
        </div>
      </header>
    `;
  }

  // ---------------- 渲染服务器小卡片 ----------------
  function renderServerCard(srv, snap) {
    const isSel = state.selectedServerId === srv.id;
    const isFocus = snap.focusServerId === srv.id && snap.tick > 0;
    const stateLabel = srv.state === 'prefill' ? 'Prefill 计算中'
      : srv.state === 'decode' ? 'Decode 生成中'
      : '空闲等待';
    const pct = Math.min(100, Math.round((srv.hbmUsed / srv.hbmCap) * 100));
    const mhdOverflow = srv.kvAlloc.filter(b => b.tier === 'mhd').length;
    const rdmaOverflow = srv.kvAlloc.filter(b => b.tier === 'rdma').length;

    const renderChips = (arr, maxShow, cls) => {
      if (!arr.length) return `<span class="sp-empty-q">空</span>`;
      const shown = arr.slice(0, maxShow).map(rid =>
        `<span class="sp-req-pill ${cls}" style="--rc:${reqColor(rid)}">${rid}</span>`
      ).join('');
      const extra = arr.length > maxShow ? `<span class="sp-req-more">+${arr.length - maxShow}</span>` : '';
      return shown + extra;
    };

    return `
      <button type="button"
        class="sp-srv role-${srv.role} state-${srv.state} ${srv.cxlActive ? 'has-cxl' : ''} ${isSel ? 'is-selected' : ''} ${isFocus ? 'is-focus' : ''}"
        data-srv="${srv.id}"
        id="sp-srv-${srv.id}">
        <div class="sp-srv-head">
          <span class="sp-srv-id">S${srv.id} · ${srv.slot}</span>
          <span class="sp-role-tag ${srv.role}">${srv.role === 'prefill' ? 'P · 预填充' : 'D · 解码'}</span>
          ${srv.cxlActive ? `<span class="sp-cxl-dot" title="直连 ${srv.mhdId} 共享 CXL 池">CXL</span>` : ''}
        </div>
        <div class="sp-srv-state">${stateLabel}${srv.computeMs > 0 ? ` <em>${(srv.computeMs + srv.commMs).toFixed(1)}ms</em>` : ''}</div>
        <div class="sp-srv-queues">
          <div class="sp-q-row"><span>Wait(${srv.waiting.length})</span><div>${renderChips(srv.waiting, 2, 'wait')}</div></div>
          <div class="sp-q-row"><span>Run(${srv.running.length})</span><div>${renderChips(srv.running, 3, 'run')}</div></div>
        </div>
        <div class="sp-srv-kv">
          <div class="sp-kv-meta">
            <span>HBM ${srv.hbmUsed}/${srv.hbmCap}</span>
            ${mhdOverflow ? `<b class="c-cxl">+MHD:${mhdOverflow}</b>` : ''}
            ${rdmaOverflow ? `<b class="c-rdma">+RDMA:${rdmaOverflow}</b>` : ''}
          </div>
          <div class="sp-kv-bar"><i style="width:${pct}%"></i></div>
        </div>
      </button>
    `;
  }

  // ---------------- 渲染 4×4 机架沙盘 + Python↔ASTRA-Sim 闭环 ----------------
  function renderMainStage(snap) {
    const focusSrv = snap.servers[state.selectedServerId] || snap.servers[0];
    const rdmaClass = snap.rdmaLoadPct >= 65 ? 'load-high' : snap.rdmaLoadPct >= 30 ? 'load-mid' : 'load-low';

    const racksHtml = [0, 1, 2, 3].map(rackIdx => {
      const rackServers = snap.servers.filter(s => s.rack === rackIdx);
      const mhdId = rackIdx === 0 ? 'MHD-1' : rackIdx === 2 ? 'MHD-3' : null;
      const mhdInfo = mhdId ? snap.mhds[mhdId] : null;
      const mhdPct = mhdInfo ? Math.min(100, Math.round((mhdInfo.usedBlocks / mhdInfo.capBlocks) * 100)) : 0;

      return `
        <section class="sp-rack ${mhdInfo && mhdInfo.enabled ? 'is-cxl-rack' : ''}" id="sp-rack-${rackIdx}">
          <div class="sp-rack-head">
            <strong>Rack ${rackIdx + 1}</strong>
            <span>${mhdInfo && mhdInfo.enabled ? `含 ${mhdId} (CXL 增量)` : '纯 RDMA 机架'}</span>
          </div>
          <div class="sp-rack-grid">
            ${rackServers.map(s => renderServerCard(s, snap)).join('')}
          </div>
          ${mhdId ? `
            <div class="sp-mhd-bar ${mhdInfo.enabled ? 'is-on' : 'is-off'} ${mhdInfo.active ? 'is-active' : ''}" id="sp-mhd-${mhdId}">
              <div class="sp-mhd-info">
                <strong>${mhdId} 共享 CXL 内存池</strong>
                <span>${mhdInfo.enabled ? `已用 ${mhdInfo.usedBlocks} / ${mhdInfo.capBlocks} 块` : '当前已关闭（仅走 RDMA）'}</span>
              </div>
              <div class="sp-mhd-track"><i style="width:${mhdInfo.enabled ? mhdPct : 0}%"></i></div>
            </div>
          ` : `
            <div class="sp-mhd-bar is-none">
              <div class="sp-mhd-info"><strong>无 CXL 设备</strong><span>跨机 / P→D 移交全部走 Leaf-Spine RDMA</span></div>
            </div>
          `}
        </section>
      `;
    }).join('');

    const handoffs = snap.events.filter(e => e.type === 'handoff');
    const routes = snap.events.filter(e => e.type === 'route');

    return `
      <div class="sp-stage-col">
        <div class="sp-cluster-wrap" id="sp-cluster-wrap">
          <div class="sp-fabric-bar ${rdmaClass}" id="sp-fabric-bar">
            <div class="sp-fabric-left">
              <span class="sp-fabric-dot"></span>
              <strong>Leaf-Spine RDMA 交换网</strong>
              <small>连接 Rack 1 ~ Rack 4 共 16 台服务器 · 累计 RDMA 流量 ${snap.totalRdmaMB} MB · CXL 池内流量 ${snap.totalCxlMB} MB</small>
            </div>
            <div class="sp-fabric-right">
              <span>本轮 RDMA 拥塞度</span>
              <b>${snap.rdmaLoadPct}%</b>
            </div>
          </div>

          <div class="sp-racks-4">${racksHtml}</div>
          <svg class="sp-arcs-svg" id="sp-arcs-svg" aria-hidden="true"></svg>

          <div class="sp-cluster-legend">
            <span><i class="lg-route"></i>本轮新到达分派 (${routes.length})</span>
            <span><i class="lg-cxl"></i>CXL 共享池 P→D 移交 (${handoffs.filter(h => h.via === 'cxl').length})</span>
            <span><i class="lg-rdma"></i>Leaf-Spine RDMA P→D 移交 (${handoffs.filter(h => h.via === 'rdma').length})</span>
            <span class="sp-lg-tip">点击任意服务器 S0~S15 可在右侧查看它的队列与 KV 块格子</span>
          </div>
        </div>

        <section class="sp-loop-panel" aria-label="Python 调度与 ASTRA-Sim 闭环原理">
          <div class="sp-loop-head">
            <div>
              <span class="sp-loop-kicker">CO-SIMULATION LOOP · 软硬件闭环运转机制</span>
              <h3>当前聚焦：S${focusSrv.id} (${focusSrv.rackName}-${focusSrv.slot} · ${focusSrv.role === 'prefill' ? 'Prefill' : 'Decode'}) — 第 ${snap.tick} 轮推演</h3>
            </div>
            <span class="sp-loop-formula">本轮时钟步进：<b>+${snap.iterDurationMs.toFixed(2)} ms</b> = 计算 ${snap.computeMs.toFixed(2)} ms + 通信/移交 ${snap.commMs.toFixed(2)} ms</span>
          </div>

          <div class="sp-loop-diagram">
            <div class="sp-loop-layer sw">
              <div class="sp-layer-tag">上层 · Python 推理引擎（类 vLLM）</div>
              <div class="sp-loop-nodes">
                <button type="button" class="sp-lnode ${routes.length ? 'is-lit' : ''}" data-mod="router">
                  <em>① 路由接单</em>
                  <strong>Router (${state.config.routingPolicy})</strong>
                  <small>${routes.length ? `本轮新派发 ${routes.length} 个请求` : '暂无新到达请求'}</small>
                </button>
                <span class="sp-arrow">→</span>
                <button type="button" class="sp-lnode ${focusSrv.state !== 'idle' ? 'is-lit' : ''}" data-mod="scheduler">
                  <em>② 调度组批</em>
                  <strong>Scheduler</strong>
                  <small>${esc(focusSrv.lastBatchInfo)}</small>
                </button>
                <span class="sp-arrow">↔</span>
                <button type="button" class="sp-lnode ${focusSrv.hbmUsed > 0 ? 'is-lit' : ''}" data-mod="memory">
                  <em>③ 显存账本</em>
                  <strong>KV BlockPool</strong>
                  <small>HBM ${focusSrv.hbmUsed}/${focusSrv.hbmCap} 块${focusSrv.cxlActive ? ' · 连 MHD' : ''}</small>
                </button>
                <span class="sp-arrow">→</span>
                <button type="button" class="sp-lnode ${snap.tick > 0 && snap.computeMs > 0 ? 'is-lit' : ''}" data-mod="trace">
                  <em>④ 生成执行图</em>
                  <strong>Trace → .et</strong>
                  <small>查 Profile 生成算子耗时图</small>
                </button>
              </div>
            </div>

            <div class="sp-loop-bridge">
              <div class="sp-bridge-down">↓ 下发本轮任务图（Chakra .et）给底层</div>
              <div class="sp-bridge-up">↑ <b>回传耗时 +${snap.iterDurationMs.toFixed(2)} ms</b> → 推进全局时钟至 ${snap.simTimeMs.toFixed(1)} ms → 回到 ② 开启下一轮</div>
            </div>

            <div class="sp-loop-layer hw">
              <div class="sp-layer-tag">下层 · C++ 硬件与网络仿真底座</div>
              <div class="sp-loop-nodes">
                <button type="button" class="sp-lnode hw-node ${snap.tick > 0 ? 'is-lit' : ''}" data-mod="backend">
                  <em>⑤ 硬件/网络仿真引擎</em>
                  <strong>ASTRA-Sim / NS-3</strong>
                  <small>算出：算子计算 ${snap.computeMs.toFixed(2)} ms + ${handoffs.length ? `P→D 移交 ${snap.commMs.toFixed(2)} ms` : `通信 ${snap.commMs.toFixed(2)} ms`}</small>
                </button>
                <span class="sp-arrow">→</span>
                <button type="button" class="sp-lnode hw-node ${snap.kpi.doneReqs > 0 ? 'is-lit' : ''}" data-mod="metrics">
                  <em>⑥ 更新状态与指标</em>
                  <strong>Request CSV / FCT</strong>
                  <small>已完成 ${snap.kpi.doneReqs}/${snap.kpi.totalReqs} 请求 · TTFT=${snap.kpi.avgTtftMs || '—'}ms</small>
                </button>
              </div>
            </div>
          </div>
        </section>
      </div>
    `;
  }

  // ---------------- 在集群面板上绘制实时飞线 SVG ----------------
  function drawClusterArcs(snap) {
    const wrap = document.getElementById('sp-cluster-wrap');
    const svg = document.getElementById('sp-arcs-svg');
    if (!wrap || !svg) return;

    const wr = wrap.getBoundingClientRect();
    if (!wr.width || !wr.height) return;
    svg.setAttribute('viewBox', `0 0 ${wr.width} ${wr.height}`);
    svg.setAttribute('width', wr.width);
    svg.setAttribute('height', wr.height);

    const centerOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left - wr.left + r.width / 2, y: r.top - wr.top + r.height / 2, top: r.top - wr.top };
    };

    const fabricEl = document.getElementById('sp-fabric-bar');
    const fabricPt = centerOf(fabricEl);
    let paths = '';

    // 1) 新到达分派动画线（从顶部交换网入口指到目标 Prefill）
    const routes = snap.events.filter(e => e.type === 'route');
    routes.forEach((ev, idx) => {
      const target = centerOf(document.getElementById(`sp-srv-${ev.toServer}`));
      if (!target || !fabricPt) return;
      const sx = target.x + ((idx % 3) - 1) * 18;
      const sy = fabricEl.getBoundingClientRect().bottom - wr.top;
      const mx = (sx + target.x) / 2;
      const my = (sy + target.top) / 2;
      paths += `<path class="sp-arc-route" d="M ${sx} ${sy} Q ${mx} ${my} ${target.x} ${target.top + 8}" />`;
    });

    // 2) P → D KV 移交连线（走 MHD CXL 池 vs 走 Leaf-Spine RDMA）
    const handoffs = snap.events.filter(e => e.type === 'handoff');
    handoffs.forEach((ev, idx) => {
      const fromPt = centerOf(document.getElementById(`sp-srv-${ev.fromServer}`));
      const toPt = centerOf(document.getElementById(`sp-srv-${ev.toServer}`));
      if (!fromPt || !toPt) return;

      if (ev.via === 'cxl' && ev.mhdId) {
        const mhdPt = centerOf(document.getElementById(`sp-mhd-${ev.mhdId}`));
        if (mhdPt) {
          paths += `<path class="sp-arc-cxl" d="M ${fromPt.x} ${fromPt.y} Q ${mhdPt.x} ${mhdPt.y + 8} ${toPt.x} ${toPt.y}" />`;
          paths += `<text class="sp-arc-label cxl" x="${mhdPt.x}" y="${mhdPt.y - 6}">${ev.reqId} · CXL ${ev.sizeMB}MB</text>`;
        }
      } else if (fabricPt) {
        const spineY = fabricEl.getBoundingClientRect().bottom - wr.top + 4;
        const midX = (fromPt.x + toPt.x) / 2;
        const bump = (idx % 3) * 10;
        paths += `<path class="sp-arc-rdma" d="M ${fromPt.x} ${fromPt.y} C ${fromPt.x} ${spineY + bump}, ${toPt.x} ${spineY + bump}, ${toPt.x} ${toPt.y}" />`;
        paths += `<text class="sp-arc-label rdma" x="${midX}" y="${spineY + 14 + bump}">${ev.reqId} · RDMA ${ev.sizeMB}MB</text>`;
      }
    });

    svg.innerHTML = paths;
  }

  // ---------------- 右侧栏 3 个 Tab ----------------
  function renderRightPanel(snap) {
    const tabs = `
      <div class="sp-rtabs">
        <button type="button" class="${state.rightTab === 'live' ? 'is-on' : ''}" data-rtab="live">本轮实况</button>
        <button type="button" class="${state.rightTab === 'node' ? 'is-on' : ''}" data-rtab="node">单机透视</button>
        <button type="button" class="${state.rightTab === 'code' ? 'is-on' : ''}" data-rtab="code">源码与核对</button>
      </div>
    `;

    let body = '';
    if (state.rightTab === 'live') {
      body = renderLiveTab(snap);
    } else if (state.rightTab === 'node') {
      body = renderNodeTab(snap);
    } else {
      body = renderCodeTab();
    }

    return `<aside class="sp-inspector">${tabs}<div class="sp-rbody">${body}</div></aside>`;
  }

  function renderLiveTab(snap) {
    const reqs = snap.requests;
    const selReq = reqs.find(r => r.id === state.selectedReqId) || reqs[0];
    const totalMs = Math.max(0.01, snap.iterDurationMs);
    const compPct = snap.tick > 0 ? Math.round((snap.computeMs / totalMs) * 100) : 0;
    const commPct = snap.tick > 0 ? 100 - compPct : 0;

    const reqPills = reqs.slice(0, 32).map(r => `
      <button type="button" class="sp-req-select ${selReq && selReq.id === r.id ? 'is-on' : ''} st-${r.status}" data-req="${r.id}">
        <i style="background:${reqColor(r.id)}"></i>
        <span>${r.id}</span>
        <small>${r.status === 'done' ? '✓' : r.status === 'pending' ? '待' : r.status === 'decoding' ? `${r.genDone}/${r.targetGen}` : 'P'}</small>
      </button>
    `).join('');

    const statusMap = {
      pending: '尚未到达',
      waiting_p: '在 Prefill 队列排队',
      prefilling: '正在 Prefill 计算首字',
      waiting_d: 'KV 已移交，等待 Decode',
      decoding: '正在 Decode 逐字生成',
      done: '全部生成完毕'
    };

    const reqDetail = selReq ? `
      <div class="sp-req-trace">
        <div class="sp-req-trace-head">
          <strong style="color:${reqColor(selReq.id)}">${selReq.id}</strong>
          <span>${statusMap[selReq.status] || selReq.status}</span>
        </div>
        <div class="sp-req-meta">
          <span>到达: <b>${selReq.arrivalMs}ms</b></span>
          <span>输入: <b>${selReq.promptTokens} tok</b></span>
          <span>生成: <b>${selReq.genDone}/${selReq.targetGen} 步</b></span>
          <span>KV: <b>${selReq.kvMB}MB (${selReq.kvBlocks}块)</b></span>
          <span>P节点: <b>${selReq.pServer !== null ? 'S' + selReq.pServer : '—'}</b></span>
          <span>D节点: <b>${selReq.dServer !== null ? 'S' + selReq.dServer : '—'}</b></span>
          <span>TTFT: <b>${selReq.ttftMs !== null ? selReq.ttftMs + 'ms' : '—'}</b></span>
          <span>移交: <b>${selReq.handoffVia ? (selReq.handoffVia === 'cxl' ? selReq.handoffMhd + ' CXL' : 'RDMA') : '—'}</b></span>
        </div>
        <ul class="sp-timeline-list">
          ${selReq.timeline.length
            ? selReq.timeline.map(t => `<li><span>t=${t.simTimeMs}ms</span><p>${esc(t.msg)}</p></li>`).join('')
            : '<li class="is-muted"><span>等待到达</span><p>该请求将在 t=' + selReq.arrivalMs + 'ms 时进入系统</p></li>'}
        </ul>
      </div>
    ` : '';

    return `
      <div class="sp-sec">
        <div class="sp-sec-h"><span>第 ${snap.tick} 轮发生了什么</span><b>t = ${snap.simTimeMs.toFixed(1)} ms</b></div>
        <div class="sp-narrative">${esc(snap.narrative)}</div>
        ${snap.tick > 0 ? `
          <div class="sp-cost-split">
            <div class="sp-cost-labels">
              <span>算子计算: ${snap.computeMs.toFixed(2)}ms</span>
              <span>通信/KV移交: ${snap.commMs.toFixed(2)}ms</span>
            </div>
            <div class="sp-cost-bar">
              <i class="b-comp" style="width:${compPct}%"></i>
              <i class="b-comm" style="width:${commPct}%"></i>
            </div>
          </div>
        ` : ''}
      </div>

      <div class="sp-sec">
        <div class="sp-sec-h"><span>单请求生命线追踪</span><b>点击查看轨迹${reqs.length > 32 ? ' (显示前32个)' : ''}</b></div>
        <div class="sp-req-grid">${reqPills}</div>
        ${reqDetail}
      </div>
    `;
  }

  function renderNodeTab(snap) {
    const srv = snap.servers[state.selectedServerId] || snap.servers[0];
    const cells = [];
    for (let i = 0; i < srv.hbmCap; i++) {
      const b = srv.kvAlloc[i];
      if (b) {
        cells.push(`<div class="sp-cell is-used tier-${b.tier}" style="--rc:${reqColor(b.reqId)}" title="${b.reqId} (${b.tier.toUpperCase()})"><span>${b.reqId}</span><small>${b.tier === 'hbm' ? 'HBM' : b.tier === 'mhd' ? 'MHD' : 'RDMA'}</small></div>`);
      } else {
        cells.push(`<div class="sp-cell is-free"><span>空闲</span></div>`);
      }
    }
    const spillBlocks = srv.kvAlloc.slice(srv.hbmCap);

    return `
      <div class="sp-sec">
        <div class="sp-sec-h"><span>S${srv.id} · ${srv.rackName}-${srv.slot}</span><b>${srv.role === 'prefill' ? 'Prefill 节点' : 'Decode 节点'}</b></div>
        <div class="sp-node-summary">
          <div><span>当前状态</span><strong>${esc(srv.lastBatchInfo)}</strong></div>
          <div><span>CXL 直连</span><strong>${srv.cxlActive ? srv.mhdId + ' (已启用)' : '无 / 纯 RDMA'}</strong></div>
          <div><span>waiting 队列</span><strong>${srv.waiting.length ? srv.waiting.join(', ') : '空'}</strong></div>
          <div><span>running 队列</span><strong>${srv.running.length ? srv.running.join(', ') : '空'}</strong></div>
        </div>
      </div>

      <div class="sp-sec">
        <div class="sp-sec-h"><span>KV BlockPool 显存块分布</span><b>${srv.hbmUsed} / ${srv.hbmCap} HBM 块</b></div>
        <div class="sp-block-grid">${cells.join('')}</div>
        ${spillBlocks.length ? `
          <div class="sp-spill-box">
            <strong>溢出卸载区（共 ${spillBlocks.length} 块）</strong>
            <div class="sp-spill-list">
              ${spillBlocks.map(b => `<span class="sp-spill-tag tier-${b.tier}">${b.reqId} → ${b.tier === 'mhd' ? srv.mhdId : 'RDMA 远端'}</span>`).join('')}
            </div>
          </div>
        ` : '<div class="sp-spill-none">当前本地 HBM 容量充足，未触发 KV 溢出卸载。</div>'}
      </div>
    `;
  }

  function renderCodeTab() {
    const scenarios = {
      upstream: { name: '上游机制', note: '展示公开 LLMServingSim 代码路径；前端沙盘用轻量化离散事件引擎对应演示这些模块职责。' },
      e0: { name: 'E0 · RDMA 基础实验', note: '历史记录描述 64 逻辑端点的基础通信验证；本前端仓库没有 E0 配置与日志，因此不标记具体机制为当前启用。' },
      e1: { name: 'E1 · P/D 实验 (16服 8P+8D)', note: '已核对 2026-11-30 的 16 服务器 8P+8D 配置存档；当日审计发现 24 仿真 rank 到 16 端点映射兼容问题，实际运行以新版源码与日志为准。' },
      rica: { name: 'RICA · CXL 增量研究方案', note: 'Rack 1/3 增量部署 MHD CXL 池、热点迁移/复制属于研究方案和本前端教学示意，并非 LLMServingSim 上游默认内置功能。' }
    };
    const m = MODULES.find(x => x.id === state.selectedModuleId) || MODULES[0];
    const linksHtml = m.files.length
      ? m.files.map(f => `<a href="${GH_BASE + encodeURI(f)}" target="_blank" rel="noopener noreferrer">${esc(f)} ↗</a>`).join('')
      : '<span class="sp-muted">研究扩展模块，当前纯前端仓库无改造源码</span>';
    const localHtml = m.local
      ? `<dt>本地存档</dt><dd class="sp-links">${m.local.map(f => `<a href="./evidence/e1-20261130/${encodeURIComponent(f)}" target="_blank" rel="noopener noreferrer">${esc(f)} ↗</a>`).join('')}</dd>`
      : '';

    return `
      <div class="sp-sec">
        <div class="sp-sec-h"><span>实验证据视角</span><b>源码边界核对</b></div>
        <select id="sp-ev-select" class="sp-ev-select">
          ${Object.entries(scenarios).map(([k, v]) => `<option value="${k}" ${k === state.evidenceScenario ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}
        </select>
        <div class="sp-ev-note">${esc(scenarios[state.evidenceScenario].note)}</div>
      </div>

      <div class="sp-sec">
        <div class="sp-sec-h"><span>12 个上游模块速查</span><b>点击切换</b></div>
        <div class="sp-mod-chips">
          ${MODULES.map(x => `<button type="button" class="sp-mod-chip ${x.id === m.id ? 'is-on' : ''}" data-mod="${x.id}">${x.n} ${esc(x.title)}</button>`).join('')}
        </div>
        <div class="sp-mod-detail">
          <h4>${m.n} · ${esc(m.title)} <small>${esc(m.sub)}</small></h4>
          <p>${esc(m.role)}</p>
          <dl>
            <dt>输入</dt><dd>${esc(m.input)}</dd>
            <dt>输出</dt><dd>${esc(m.output)}</dd>
            <dt>源码</dt><dd class="sp-links">${linksHtml}</dd>
            ${localHtml}
            <dt>参数</dt><dd>${m.flags.length ? m.flags.map(esc).join(' · ') : '项目扩展参数'}</dd>
            <dt>说明</dt><dd>${esc(m.exp)}</dd>
          </dl>
        </div>
      </div>

      <div class="sp-code-footer">
        <span>官方参考：</span>
        <a href="${DOCS.lifecycle}" target="_blank" rel="noopener noreferrer">请求生命周期 ↗</a>
        <a href="${DOCS.architecture}" target="_blank" rel="noopener noreferrer">架构文档 ↗</a>
        <a href="${DOCS.scheduling}" target="_blank" rel="noopener noreferrer">连续批处理 ↗</a>
        <a href="${DOCS.config}" target="_blank" rel="noopener noreferrer">Cluster Config ↗</a>
      </div>
    `;
  }

  // ---------------- 请求清单弹窗（JSONL 预览） ----------------
  function renderDatasetModal(snap) {
    if (!state.showDatasetModal) return '';
    return `
      <div class="sp-modal-backdrop" id="sp-modal-close">
        <div class="sp-modal" onclick="event.stopPropagation()">
          <div class="sp-modal-head">
            <div>
              <strong>现场生成的请求数据集（等效 --dataset JSONL · 共 ${snap.requests.length} 条）</strong>
              <small>实时展示每个请求在当前 Tick (${snap.simTimeMs.toFixed(1)} ms) 的执行状态</small>
            </div>
            <button type="button" id="sp-modal-x">✕</button>
          </div>
          <div class="sp-modal-table-wrap">
            <table class="sp-req-table">
              <thead>
                <tr><th>ID</th><th>到达(ms)</th><th>Prompt</th><th>目标生成</th><th>KV大小</th><th>P→D 节点</th><th>移交路径</th><th>TTFT</th><th>状态</th></tr>
              </thead>
              <tbody>
                ${snap.requests.map(r => `
                  <tr class="${r.id === state.selectedReqId ? 'is-on' : ''}" data-pick-req="${r.id}">
                    <td><b style="color:${reqColor(r.id)}">${r.id}</b></td>
                    <td>${r.arrivalMs}</td>
                    <td>${r.promptTokens}</td>
                    <td>${r.genDone}/${r.targetGen}</td>
                    <td>${r.kvMB} MB</td>
                    <td>${r.pServer !== null ? 'S' + r.pServer : '—'} → ${r.dServer !== null ? 'S' + r.dServer : '—'}</td>
                    <td>${r.handoffVia ? (r.handoffVia === 'cxl' ? r.handoffMhd + ' CXL' : 'RDMA') : '—'}</td>
                    <td>${r.ttftMs !== null ? r.ttftMs + ' ms' : '—'}</td>
                    <td>${r.status}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  // ---------------- 主渲染与事件绑定 ----------------
  function render() {
    if (!root) return;
    root.hidden = false;
    const snap = currentSnap();

    root.innerHTML = `
      <div class="sp-shell">
        ${renderTopBar(snap)}
        <div class="sp-workspace">
          ${renderMainStage(snap)}
          ${renderRightPanel(snap)}
        </div>
        <div class="sp-disclaimer">⚠ 本页为基于 4 机架 16 服务器配置的教学用轻量离散事件沙盘（前端实时推演，非后端 ASTRA-Sim / NS-3 实测数据）。</div>
      </div>
      ${renderDatasetModal(snap)}
    `;

    bindEvents();
    requestAnimationFrame(() => drawClusterArcs(snap));
  }

  function bindEvents() {
    // 预设剧本
    root.querySelectorAll('[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
    });

    // 自定义生成
    const applyCustomAndRun = () => {
      const nEl = root.querySelector('#sp-num-reqs');
      const val = Math.max(1, Math.min(64, parseInt(nEl.value, 10) || 1));
      nEl.value = val;
      state.presetId = 'custom';
      state.config = {
        numReqs: val,
        arrivalPattern: root.querySelector('#sp-arrival').value,
        lengthProfile: root.querySelector('#sp-length').value,
        routingPolicy: root.querySelector('#sp-routing').value,
        cxlEnabled: root.querySelector('#sp-cxl-toggle').checked,
        chunkedPrefill: root.querySelector('#sp-chunk-toggle').checked,
        seed: Math.floor(Date.now() % 100000)
      };
      runSimulation(true);
      render();
    };

    root.querySelector('#sp-generate').addEventListener('click', applyCustomAndRun);
    // 开关类控件改动即刻用同一批随机种子对比重算，方便做 A/B 对照
    ['#sp-routing', '#sp-cxl-toggle', '#sp-chunk-toggle'].forEach(sel => {
      root.querySelector(sel).addEventListener('change', () => {
        state.config.routingPolicy = root.querySelector('#sp-routing').value;
        state.config.cxlEnabled = root.querySelector('#sp-cxl-toggle').checked;
        state.config.chunkedPrefill = root.querySelector('#sp-chunk-toggle').checked;
        runSimulation(true);
        render();
      });
    });

    // 播放控制
    root.querySelector('#sp-prev').addEventListener('click', () => { pause(); stepBy(-1); });
    root.querySelector('#sp-next').addEventListener('click', () => { pause(); stepBy(1); });
    root.querySelector('#sp-play').addEventListener('click', togglePlay);
    root.querySelector('#sp-reset').addEventListener('click', () => { pause(); state.tick = 0; render(); });
    root.querySelector('#sp-speed').addEventListener('click', () => {
      state.speedMs = state.speedMs === 1100 ? 600 : state.speedMs === 600 ? 300 : 1100;
      if (state.playing) { pause(); togglePlay(); }
      else render();
    });
    root.querySelector('#sp-slider').addEventListener('input', e => {
      pause();
      state.tick = parseInt(e.target.value, 10) || 0;
      render();
    });

    // 请求清单弹窗
    root.querySelector('#sp-show-reqs').addEventListener('click', () => {
      state.showDatasetModal = true;
      render();
    });
    const mClose = root.querySelector('#sp-modal-close');
    const mX = root.querySelector('#sp-modal-x');
    if (mClose) mClose.addEventListener('click', () => { state.showDatasetModal = false; render(); });
    if (mX) mX.addEventListener('click', () => { state.showDatasetModal = false; render(); });
    root.querySelectorAll('[data-pick-req]').forEach(tr => {
      tr.addEventListener('click', () => {
        state.selectedReqId = tr.dataset.pickReq;
        state.rightTab = 'live';
        state.showDatasetModal = false;
        render();
      });
    });

    // 点击 16 台服务器 -> 切到「单机透视」
    root.querySelectorAll('[data-srv]').forEach(card => {
      card.addEventListener('click', () => {
        state.selectedServerId = parseInt(card.dataset.srv, 10);
        state.rightTab = 'node';
        render();
      });
    });

    // 点击闭环图中的节点 -> 切到「源码与核对」并定位对应模块
    root.querySelectorAll('[data-mod]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.selectedModuleId = btn.dataset.mod;
        state.rightTab = 'code';
        render();
      });
    });

    // 右侧 Tab 切换
    root.querySelectorAll('[data-rtab]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.rightTab = btn.dataset.rtab;
        render();
      });
    });

    // 右侧请求追踪选择
    root.querySelectorAll('[data-req]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.selectedReqId = btn.dataset.req;
        render();
      });
    });

    const evSel = root.querySelector('#sp-ev-select');
    if (evSel) {
      evSel.addEventListener('change', e => {
        state.evidenceScenario = e.target.value;
        render();
      });
    }
  }

  window.addEventListener('resize', () => {
    if (root && !root.hidden && state.simResult) {
      drawClusterArcs(currentSnap());
    }
  });

  window.__SERVING_PAGE__ = {
    render() {
      if (!state.simResult) runSimulation(true);
      render();
    },
    hide() {
      pause();
      if (root) root.hidden = true;
    }
  };
})();
