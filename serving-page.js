/* LLMServingSim teaching map. Evidence is deliberately separated from experiment claims. */
(function () {
  'use strict';
  const root = document.getElementById('serving-view');
  const base = 'https://github.com/casys-kaist/LLMServingSim/blob/main/';
  const modules = [
    {id:'input', n:'01', title:'请求输入', sub:'JSONL → Request', group:'输入与到达', kind:'code', role:'读取数据集中的请求记录，形成 Request。到达时间、输入 token 数和目标输出 token 数来自记录；这里没有证据表明存在独立的“请求生成器插件”。', input:'--dataset 指向的 JSONL', output:'Request 与未来到达队列', files:['serving/core/router.py','serving/core/request.py'], flags:['--dataset','--num-reqs'], exp:'当前前端没有导入真实请求数据集的接口。E1 使用何种请求文件待核验。'},
    {id:'queue', n:'02', title:'到达与等待队列', sub:'pending → waiting', group:'输入与到达', kind:'code', role:'Router 暂存尚未到达的请求。仿真时钟到达后，按路由策略交给某实例的 Scheduler waiting 队列。负载由请求到达与实例处理能力共同形成。', input:'Request、arrival_time_ns、当前仿真时间', output:'实例 waiting 队列', files:['serving/core/router.py','serving/__main__.py'], flags:['--request-routing-policy'], exp:'当前前端只演示预设场景，不显示真实 waiting/running 队列长度。'},
    {id:'instances', n:'03', title:'实例与 P/D 角色', sub:'cluster config', group:'路由与调度', kind:'code', role:'集群配置定义 serving 实例与设备资源。P/D 分离时，先将请求送到 prefill 实例，完成后再转给 decode 实例。角色是配置和调度行为，不是服务器固有的硬件类型。', input:'cluster JSON、实例与设备映射', output:'可路由的 Prefill / Decode 实例', files:['serving/core/config_builder.py','serving/core/router.py','configs/cluster/README.md'], local:['cluster16_llama8b_1gpu_per_server_pd8_8.json','server-rank-endpoint-rack-role-map-16.csv','cluster16-configuration-audit.md'], flags:['--cluster-config'], exp:'已核对 2026-11-30 配置存档：16 逻辑服务器、4 机架、每机架 2P+2D。该日审计指出 24 个仿真 NPU ID 与 16 物理端点映射不兼容；不能据此宣称当时端到端运行成功。后续是否修复需核对新版源码/日志。'},
    {id:'router', n:'04', title:'跨实例路由', sub:'Router.route', group:'路由与调度', kind:'code', role:'根据所选策略为已到达请求选择实例。上游默认 LOAD 比较 waiting 与 running；RR、RAND、CUSTOM 也有代码入口。它不负责每步 batch 的 token 预算。', input:'已到达请求、实例队列状态', output:'实例 ID 与 waiting 入队', files:['serving/core/router.py'], flags:['--request-routing-policy'], exp:'当前 E1 实验究竟采用哪个策略，缺少本地配置证据。'},
    {id:'scheduler', n:'05', title:'实例调度器', sub:'running / waiting', group:'路由与调度', kind:'code', role:'每轮先处理 running，再从 waiting 接纳新请求；受序列数、token 预算及 KV 块是否可分配限制。容量不足时可能抢占运行中的请求。', input:'实例队列、时钟、预算、空闲 KV 块', output:'本轮 Batch 或空轮', files:['serving/core/scheduler.py'], flags:['--max-num-seqs','--max-num-batched-tokens'], exp:'当前前端没有读取调度器运行日志，因此无法宣称 E1 的真实 batch 组成。'},
    {id:'batch', n:'06', title:'连续批处理 / 分块', sub:'Batch / chunked prefill', group:'执行计划', kind:'optional', role:'Batch 汇集本轮 Prefill 与 Decode token。分块 Prefill 通过阈值把长提示词分到多个调度轮次；它是可选开关，不能从项目名称推断已启用。', input:'调度选中的请求、token 预算', output:'Batch 的 q_list、k_list 等信息', files:['serving/core/scheduler.py','serving/core/request.py'], flags:['--enable-chunked-prefill','--long-prefill-token-threshold'], exp:'E1 配置未在当前仓库中，chunked prefill 是否打开待核验。'},
    {id:'memory', n:'07', title:'KV Block / Memory', sub:'BlockPool · MemoryModel', group:'执行计划', kind:'code', role:'按池跟踪 KV 块容量、分配与回收，供调度器决定能否执行。上游还包含可选的前缀缓存和分层内存；这些机制与 E1 研究扩展中的远端 KV Directory 不是同一个对象。', input:'请求 token 需求、池容量和块大小', output:'块分配结果、可用容量', files:['serving/core/block_pool.py','serving/core/kv_cache_manager.py','serving/core/memory_model.py'], flags:['--block-size','--npu-memory-utilization','--enable-prefix-caching'], exp:'历史记录称 E1-B3-A 已接入 CPU BlockPool；该改造源码和验证文件不在当前副本，状态待复核。'},
    {id:'pd', n:'08', title:'Prefill → Decode', sub:'计算与请求移交', group:'执行计划', kind:'code', role:'Prefill 处理输入，Decode 逐轮推进生成。P/D 分离时，上游会移交请求并按 KV 大小与链路带宽建模传输成本；这不等于自动产生逐块 RDMA READ/WRITE 事件。', input:'Batch、P/D 实例配置', output:'完成的 prefill 或 decode 步、移交事件', files:['serving/core/router.py','serving/core/scheduler.py'], flags:['--cluster-config'], exp:'历史 E1-B1/B2 记录了逐层 WRITE 和 READ 闭环；它属于项目改造，当前前端无法直接证明每次运行均启用。'},
    {id:'rdma', n:'09', title:'KV RDMA 读写', sub:'项目实验扩展', group:'网络与结果', kind:'extension', role:'研究实验把 KV 量映射为 WRITE / READ 网络事件，并用地址目录关联请求、层和远端位置。此路径不能等同于上游默认的 P/D 传输成本公式，也不能把流量字节数称为真实 KV 张量内容。', input:'KV 大小、P/D 端点、远端地址', output:'RDMA flow / FCT 与目录状态', files:[], flags:[], exp:'历史记录：E1-B1 单请求 32 WRITE；E1-B2 单请求 32 WRITE + 32 READ、双请求各 64。当前副本无源码、配置及日志，均标为记录待复核。'},
    {id:'trace', n:'10', title:'层级轨迹与执行图', sub:'Trace → Chakra .et', group:'网络与结果', kind:'code', role:'Trace Generator 依据模型架构和 profile 数据生成逐层时延行；Graph Generator 转成 Chakra 执行图，供 ASTRA-Sim 消费。文本 trace 仅在保存开关启用时落盘。', input:'Batch、模型架构、profile DB', output:'trace rows、Chakra .et', files:['serving/core/trace_generator.py','serving/core/graph_generator.py'], flags:['--save-trace-text','--keep-inputs'], exp:'E1 的模型、profile 与 trace 保存开关未在此仓库核验。'},
    {id:'backend', n:'11', title:'ASTRA-Sim / NS-3', sub:'计算通信与网络', group:'网络与结果', kind:'external', role:'上游 Python Controller 将 .et 路径送给 ASTRA-Sim，并读取返回的周期数。NS-3 是另一种网络后端；上游文档将详细 NS-3 后端标为 WIP。E1 所述 NS-3 RDMA 事件是项目实验扩展，需用对应源码和 flow 日志确认。', input:'Chakra 图、系统与网络配置；实验扩展的 RDMA flow', output:'batch 周期数；若接通 NS-3，则有 flow/FCT 等网络结果', files:['serving/core/controller.py','serving/__main__.py'], flags:['--network-backend'], exp:'历史记录称 E1 得到 NS-3 FCT；当前副本没有后端配置和日志，无法在此页现场重放。'},
    {id:'metrics', n:'12', title:'指标输出', sub:'CSV / FCT', group:'网络与结果', kind:'code', role:'调度器消费后端周期数，更新请求完成状态与延迟，最终写出请求级 CSV。TTFT、TPOT、latency 是 serving 指标；RDMA flow/FCT 是网络实验输出，应分别标明来源。', input:'完成事件、周期数、请求时间戳；可选网络日志', output:'请求 CSV；实验扩展的 flow/FCT 文件', files:['serving/__main__.py','serving/core/scheduler.py'], flags:['--output'], exp:'前端现有数值全是教学示意；本页面不把它们当成 E1 实测指标。'}
  ];
  const docs = {
    lifecycle:'https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/request-lifecycle.md',
    architecture:'https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/architecture.mdx',
    scheduling:'https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/scheduling/continuous-batching.md',
    config:'https://llmservingsim.ai/docs/reference/cluster-config'
  };
  const scenarios = {
    upstream:{name:'上游机制',note:'展示公开 LLMServingSim 代码路径；仅说明能力存在，不代表本项目已打开所有开关。'},
    e0:{name:'E0 · RDMA 基础实验',note:'历史记录描述 64 逻辑端点的基础通信验证；本前端仓库没有 E0 配置与日志，因此不标记具体机制为当前启用。'},
    e1:{name:'E1 · P/D 实验',note:'已找到 2026-11-30 的 16 服务器 8P+8D 配置存档；当日审计发现仿真 rank 到端点映射问题。B1/B2/B3-A 的后续运行状态来自历史记录，仍需新版源码与日志复核。'},
    rica:{name:'RICA · 研究方案',note:'CXL 增量部署、热点迁移/复制与全局控制器属于研究方案和本前端示意，不是已核实的 LLMServingSim 默认功能。'}
  };
  const labels={code:'上游代码存在',optional:'上游可选机制',extension:'实验扩展待复核',external:'外部仿真边界'};
  function status(m){
    if(scenario==='e1')return m.id==='instances'?'E1 配置已核对':m.id==='rdma'?'E1 记录待复核':'E1 启用待核验';
    if(scenario==='e0')return 'E0 启用待核验';
    if(scenario==='rica' && m.kind==='extension')return '研究扩展';
    return labels[m.kind];
  }
  let chosen='input', scenario='upstream', step=-1, timer=null;
  const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function links(m){
    if(!m.files.length)return '<span class="sp-muted">当前副本无可链接源码；需补充 E1 改造文件</span>';
    return m.files.map(f=>`<a href="${base+encodeURI(f)}" target="_blank" rel="noopener noreferrer">${esc(f)} ↗</a>`).join('');
  }
  function detail(m){const local=m.local?`<dt>配置存档</dt><dd class="sp-links">${m.local.map(f=>`<a href="./evidence/e1-20261130/${encodeURIComponent(f)}" target="_blank" rel="noopener noreferrer">${esc(f)} ↗</a>`).join('')}</dd>`:'';return `<div class="sp-detail-head"><span class="sp-num">${m.n}</span><span class="sp-badge ${m.kind}">${status(m)}</span></div><h2>${esc(m.title)}</h2><p>${esc(m.role)}</p><dl><dt>输入</dt><dd>${esc(m.input)}</dd><dt>输出</dt><dd>${esc(m.output)}</dd><dt>代码</dt><dd class="sp-links">${links(m)}</dd>${local}<dt>配置</dt><dd>${m.flags.length?m.flags.map(esc).join(' · '):'需查项目改造配置'}</dd><dt>本实验</dt><dd>${esc(m.exp)}</dd></dl>`;}
  function draw(){
    root.hidden=false;
    const selected=modules.find(m=>m.id===chosen)||modules[0];
    root.innerHTML=`<div class="sp-shell"><header class="sp-header"><div><div class="sp-eyebrow">07 / LLM SERVING SIMULATOR</div><h1>一次请求如何走完仿真</h1><p>点击模块查看职责、输入输出与源码；播放仅高亮教学路径，不执行真实仿真。</p></div><div class="sp-controls"><label for="sp-scenario">证据视角</label><select id="sp-scenario">${Object.entries(scenarios).map(([k,v])=>`<option value="${k}" ${k===scenario?'selected':''}>${esc(v.name)}</option>`).join('')}</select><div class="sp-transport"><button type="button" id="sp-prev" aria-label="上一步">←</button><button type="button" id="sp-play">${timer?'暂停':'播放路径'}</button><button type="button" id="sp-next" aria-label="下一步">→</button></div></div></header><div class="sp-evidence"><strong>${esc(scenarios[scenario].name)}</strong><span>${esc(scenarios[scenario].note)}</span></div><div class="sp-legend"><span><i class="code"></i>上游代码存在</span><span><i class="optional"></i>需配置启用</span><span><i class="extension"></i>项目扩展待复核</span><span><i class="external"></i>外部仿真边界</span></div><div class="sp-content"><div class="sp-map">${['输入与到达','路由与调度','执行计划','网络与结果'].map(g=>`<section class="sp-lane"><h3>${g}</h3><div class="sp-cards">${modules.filter(m=>m.group===g).map(m=>`<button type="button" class="sp-card ${m.kind} ${chosen===m.id?'is-selected':''} ${step===modules.indexOf(m)?'is-step':''}" data-module="${m.id}" aria-pressed="${chosen===m.id}"><span class="sp-card-no">${m.n}</span><strong>${esc(m.title)}</strong><small>${esc(m.sub)}</small><em>${status(m)}</em></button>`).join('')}</div></section>`).join('')}<div class="sp-flow-note">请求记录 → 到达与路由 → 实例调度 → Batch / KV 内存 → Trace / 图 → 仿真后端 → 指标。RDMA 读写为当前研究实验扩展，需单独验证。</div></div><aside class="sp-detail" id="sp-detail">${detail(selected)}</aside></div><footer class="sp-sources">依据：<a href="${docs.lifecycle}" target="_blank" rel="noopener noreferrer">请求生命周期</a><a href="${docs.architecture}" target="_blank" rel="noopener noreferrer">架构说明</a><a href="${docs.scheduling}" target="_blank" rel="noopener noreferrer">连续批处理</a><a href="${docs.config}" target="_blank" rel="noopener noreferrer">集群配置</a><span>本项目仓库为纯前端演示，未连接 serving / NS-3 数据接口。</span></footer></div>`;
    root.querySelectorAll('[data-module]').forEach(b=>b.addEventListener('click',()=>{chosen=b.dataset.module;draw();}));
    root.querySelector('#sp-scenario').addEventListener('change',e=>{scenario=e.target.value;draw();});
    root.querySelector('#sp-prev').addEventListener('click',()=>advance(-1));
    root.querySelector('#sp-next').addEventListener('click',()=>advance(1));
    root.querySelector('#sp-play').addEventListener('click',()=>{if(timer){pause();draw();return;} if(step>=modules.length-1)step=-1;advance(1);timer=setInterval(()=>{if(step>=modules.length-1){pause();draw();return;}advance(1);},1250);draw();});
  }
  function advance(d){step=(step+d+modules.length)%modules.length;chosen=modules[step].id;draw();root.querySelector('.sp-card.is-step')?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'smooth'});}
  function pause(){if(timer){clearInterval(timer);timer=null;}}
  window.__SERVING_PAGE__={render:draw,hide(){pause();root.hidden=true;}};
})();
