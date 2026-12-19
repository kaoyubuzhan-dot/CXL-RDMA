# CXL-RDMA Cluster Deployment Simulator

面向多轮 LLM 推理的存量 RDMA 集群 **CXL 增量部署** 交互式可视化模拟器（纯前端 · 教学示意 · 非实测）。

一个开箱即用的静态单页应用：无需构建、无需后端、无需安装依赖，直接用浏览器打开 `index.html` 即可运行。

## 在线体验

### 👉 https://kaoyubuzhan-dot.github.io/CXL-RDMA/

由 GitHub Pages 从 `main` 分支根目录直接发布，零构建。首次打开若返回 404，说明 Pages 仍在构建中（约 1～3 分钟），稍后刷新即可。

常用直达链接（可直接发给别人）：

| 演示场景 | 链接 |
| --- | --- |
| 首页 · 运行流程 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/ |
| 机架解剖 · 三维 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rack&hwview=threeD |
| KV 生命周期 · 跨机架共享热点 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=lc&lcsc=S3 |
| LLMServingSim 仿真机制 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=serving |
| 两节点传输 · 三维双节点硬件实验室 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5 |
| 同上 · RDMA WRITE：DMA 读取源端 DRAM | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&mode=write&step=4&paused=0 |
| 同上 · RDMA READ：KV 数据从 B 返回 A | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&mode=read&step=8&paused=0 |
| 同上 · 并发竞争（5 条 Flow 争用一块 RNIC） | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&mode=conc&paused=0 |
| 同上 · 进入 Server A 的网卡内部（七大功能区） | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&nic=1 |
| 同上 · 网卡内部 · RDMA WRITE 运行态（DMA 读源内存） | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&nic=1&nicmode=write&nstep=4&nt=0.5&paused=0 |
| 同上 · 网卡内部 · 选中 DMA Engine 看职责卡 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&nic=1&module=dma |

## 当前页面

| 页面 | 内容 |
| --- | --- |
| 01 运行流程 | **主入口**：七阶段生命周期（推理生成 → 信息采集 → 存储决策 → 位置查询 → 数据访问 → 迁移复制 → 淘汰回收），每阶段都有专属动画、数据方块与「动作 / 对象 / 原因 / 结果」说明 |
| 02 集群总览 | 4 机架 Leaf-Spine RDMA 拓扑、CXL 部署形态、平面/立体切换 |
| 03 机架解剖 | 42U 机柜的 2D 物理 / 网络拓扑，以及可旋转缩放的 **Three.js 三维**解剖（透明壳 / 整机 / 剖切 / 拆解 / 仅 CXL，含部件装配树与技术档案） |
| 04 仿真机制 | 二维可点击的请求到指标工作流；区分上游代码能力、可选开关、E1 实验记录待复核和 RICA 研究方案 |
| 05 两节点传输 | **3D 双节点硬件实验室**：左侧 Server A（请求发起端）、右侧 Server B（远端内存节点），中间 RDMA 网络。每台服务器是剖开的三维机箱——GPU / CPU / DRAM / PCIe 交换、抬起的 RNIC 板卡（队列、内存保护、DMA、传输引擎、TX、RX、CQ 芯片）与网络端口；KV 以 3D 数据块沿「DRAM → PCIe → RNIC → 端口 → 网络 → 对端 RNIC → 对端 DRAM」流动，当前工作的器件点亮并由悬浮标签标出「器件名 + 当前动作」。顶部四种模式：**初始化 / RDMA WRITE（8 步）/ RDMA READ（12 步：蓝色请求 A→B，橙色 KV 数据 B→A）/ 并发竞争**（5 条 Flow 争用同一块 RNIC 的 TX / RX：黄色排队等待、紫色正在服务、绿色链路传输，教学参数、非实测）。底部播放条可播放 / 暂停 / 单步 / 重置，时间线任一步可直接点。**点击任一服务器上的 RNIC 进入 3D 网卡内部**：网卡抬起、外壳揭开，呈现七大逻辑功能区 + 网络接口（PCIe 接口 / 控制与队列管理 / 内存保护 / DMA 引擎 / RDMA 传输引擎 / TX 处理 / RX 处理 / 网络接口；逻辑布局，非真实芯片物理版图），点任一模块看「职责 + 当前任务 / 数据来源 / 执行状态」卡，并可切到 RDMA WRITE / READ（各 11 / 12 步）观看模块接力与内部时间线 |

另有三维 KV 生命周期演示，可通过 `?page=lc&lcsc=S3` 打开。

> 所有容量、成本、时延与链路负载均为教学示意数据，非实测；三维模型为通用工程重构，非厂商 CAD。

“仿真机制”页依据 [LLMServingSim 请求生命周期](https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/request-lifecycle.md)、[架构说明](https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/architecture.mdx)、[连续批处理](https://github.com/casys-kaist/LLMServingSim/blob/main/docs/docs/simulator/scheduling/continuous-batching.md)和[集群配置](https://llmservingsim.ai/docs/reference/cluster-config)标注上游机制。`evidence/e1-20261130/` 保存找到的 16 服务器配置及当日静态审计存档；审计指出当时的仿真 rank 到物理端点映射不兼容，后续运行状态仍须核对新版源码和日志。本仓库没有连接 serving/ASTRA-Sim/NS-3 的运行接口。

## URL 参数（便于分享与演示）

| 参数 | 作用 | 示例 |
| --- | --- | --- |
| `page` | 直接打开某页 | `?page=lc` |
| `hwview` | 机架解剖默认视角 | `?page=rack&hwview=threeD` |
| `lcsc` | 生命周期页指定场景 | `?page=lc&lcsc=S3` |
| `cxl` / `units` | 指定 CXL 机架与每机架 MHD 数 | `?cxl=R1,R3&units=2` |
| `stage` | 运行流程页直接跳到某阶段（编号或 id） | `?stage=access` · `?stage=5` |
| `flowsc` | 运行流程页指定场景 | `?stage=decide&flowsc=S3` |
| `mode`（在 `page=rdma5` 下） | 05 页世界场景模式：`write` / `read` / `conc` | `?page=rdma5&mode=write` |
| `step`（配合 `mode=write/read`） | 跳到第几步：WRITE 1–8，READ 1–12 | `?page=rdma5&mode=read&step=8` |
| `t`（配合 `step`） | 把当前步骤定格在 0–1 的某个进度（讲解、截图用） | `?page=rdma5&mode=write&step=4&t=0.55` |
| `view`（在世界场景） | 机位：`overview` / `A` / `B` / `net` | `?page=rdma5&mode=write&view=A` |
| `nic`（在 `page=rdma5` 下） | 直接进入网卡内部视图（`1` 或 `A` / `B`） | `?page=rdma5&nic=1` · `?page=rdma5&nic=B` |
| `nicmode`（配合 `nic`） | 网卡内部模式：`write` / `read`（缺省为内部结构） | `?page=rdma5&nic=1&nicmode=read` |
| `nstep` / `nt`（配合 `nicmode`） | 网卡内部第几步（WRITE 1–11，READ 1–12）与步骤内进度 0–1 | `?page=rdma5&nic=1&nicmode=write&nstep=4&nt=0.5` |
| `module`（配合 `nic`） | 直接选中某个模块并展开职责卡：`pcie` / `qm` / `mp` / `dma` / `te` / `tx` / `rx` / `net` | `?page=rdma5&nic=1&module=dma` |
| `view=straight` / `explode=0`（配合 `nic`） | 合拢外壳的俯视机位 | `?page=rdma5&nic=1&view=straight` |
| `paused=0` | 用链接打开后直接自动播放（缺省停在当前步） | `?page=rdma5&mode=conc&paused=0` |

## 本地运行

直接用浏览器打开 `index.html`，或用任意静态服务器：

```bash
# 任选其一
npx serve .
python -m http.server 8080
```

## 发布到 GitHub Pages（已配置）

站点以 `main` 分支根目录发布（Deploy from a branch → `main` / `/ (root)`），仓库根目录的 `.nojekyll` 关闭 Jekyll 处理，避免下划线开头的资源被忽略。所有资源均为相对路径（`./styles.css`、`./vendor/three.min.js`），因此在 `/CXL-RDMA/` 子路径下可直接加载。

首次配置备忘：

1. 仓库 **Settings → Pages**，Source 选 `Deploy from a branch`。
2. Branch 选 `main`，Folder 选 `/ (root)`，Save。
3. 在 **Actions** 页等 `pages build and deployment` 跑完，再访问上方在线地址。

### 更新站点

```bash
git add -A
git commit -m "更新说明"
git push
```

推送后 Pages 会自动重新构建，约 1～2 分钟生效；若仍是旧页面，按 `Ctrl+F5` 硬刷新或开无痕窗口。

## 技术

原生 HTML/CSS/JavaScript + Three.js（`vendor/` 内置，无 CDN 依赖），几何全部程序化生成，无外部模型与贴图。零构建、零依赖。

05 页（`rdma5.js` / `rdma5.css`）沿用同一套接入方式：独立 view 容器 + `window.__RDMA5__`，由 `app-controller.js` 的白名单与渲染分支挂载；三维标签用 HTML 层做屏空间投影，相机为 OrbitControls + 机位补间。

05 页内部结构（v2 重构）：

- **两组场景对象同处一个 `THREE.Scene`**：`worldGroup`（服务器 / 网络 / 数据流 / 并发 Flow）与 `labGroup`（网卡内部实验台），靠 `visible` 切换，共用一个渲染循环与相机补间（`tweenCam` / `camJump`）。渲染器沿用 `LinearEncoding` + `NoToneMapping`。
- **点亮系统 `HL`**：按 key 注册对象（世界：`A.cpu` / `B.dram` / `net.sw` …；网卡：`pcie` / `qm.sq` / `dma.rd` / `te.op` / `rx.buf` / `lk:pcie-qm` …），每帧把高亮度 `k` 缓动到目标值，再对自发光颜色 / 强度、线框与光斑透明度做插值；文字贴片带 `userData.noHL` 不参与染色。
- **数据流**：`buildWorldPaths` / `addLabPath` 用 `CatmullRomCurve3` 生成路径与发光管，`buildFlows` 为每条路径生成 `block`（KV 数据块）/ `packet`（网络报文）/ `bead`（控制信号珠），`updateFlows` 按「顺序穿过」或「循环流动」计算位置并让路径管同步亮起。
- **剧本状态机**：世界场景 `WRITE_STEPS`（8 步）/ `READ_STEPS`（12 步，`ph: req | data` 区分请求与数据返回两段）、网卡内部 `NIC_WRITE`（11 步）/ `NIC_READ`（12 步，每步带 `side: local | remote`、点亮模块与子件、内部路径与说明）。新增 / 修改一步只需改数据表。
- **并发竞争**：`CONC_CFG` 给出可配置教学参数（TX / RX 单次服务时长、链路时长、Flow 到达间隔），`concStep` 用离散事件推进 5 条 Flow 的 `pending → txwait → tx → net → rxwait → rx → done`，`concLayout` 决定每块是黄色排队、紫色服务中、绿色传输中还是白色完成。
- **HTML 覆盖层**：当前器件用 `.r5-callout`（名字 + 动作）+ SVG 引线（`#r5-leaders`）指向 3D 锚点，标注与模块名标签会自动避让右侧说明面板、底栏以及彼此；网卡视图的模块标签可点。
- **拾取**：`worldPick` 上 `userData.pick` 区分 `nic`（进入网卡内部）与 `srv`（切到 Server A / B 机位）；`labPick` 上 `userData.mod` 选中模块并推近相机、弹出职责卡。
