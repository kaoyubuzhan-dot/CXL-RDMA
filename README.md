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
| 两节点 KV 传输 · 三维逐跳 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5 |
| 同上 · 直接跳到第 5 步（进网络） | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&stage=5 |
| 同上 · 网卡剖面（NIC 内部器件） | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&lab=1 |
| 同上 · 剖面定格到「接收缓冲 RX → RQ」 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&lab=1&phase=3 |
| 同上 · 直接选中「接收缓冲 RX」 | https://kaoyubuzhan-dot.github.io/CXL-RDMA/?page=rdma5&lab=1&phase=3&part=rx |

## 当前页面

| 页面 | 内容 |
| --- | --- |
| 01 运行流程 | **主入口**：七阶段生命周期（推理生成 → 信息采集 → 存储决策 → 位置查询 → 数据访问 → 迁移复制 → 淘汰回收），每阶段都有专属动画、数据方块与「动作 / 对象 / 原因 / 结果」说明 |
| 02 集群总览 | 4 机架 Leaf-Spine RDMA 拓扑、CXL 部署形态、平面/立体切换 |
| 03 机架解剖 | 42U 机柜的 2D 物理 / 网络拓扑，以及可旋转缩放的 **Three.js 三维**解剖（透明壳 / 整机 / 剖切 / 拆解 / 仅 CXL，含部件装配树与技术档案） |
| 04 仿真机制 | 二维可点击的请求到指标工作流；区分上游代码能力、可选开关、E1 实验记录待复核和 RICA 研究方案 |
| 05 两节点传输 | **两台服务器的三维内部解剖 + 逐跳 KV 传输**：Controller 选点 → Prefill 在 GPU HBM 算出 KV → GPU 直连 / CPU 中转两条片内路径 → 网卡 MR 注册与 QP 建立 → NS-3 leaf 交换机 → 目标网卡接收队列 → 落进 Decode 的 DRAM 块。8 步可单步或连播，六个机位（总览 / Prefill / 源网卡 / 网络 / D1 接收网卡 / Decode）；**点任意一块网卡（或点「网卡剖面」）可进入独立的 RNIC 内部剖面**：PCIe 金手指 → MR 表 → QP 上下文 → 传输引擎 → MAC/PHY → QSFP，以及 SQ / 发送缓冲 TX / 接收缓冲 RX / RQ / CQ 的排队过程，四个相位分别演示 MR 注册、QP 四态、发送入队、接收落地。**剖面上每个器件都可点**（体块、器件标签、右侧时序任一步）：点中后器件给出脉动线框 + 说明卡（这是什么部件 / 干什么 / 关键点 / 在当前时序第几步），同时右侧列出该相位的**处理时序**（到达网卡后先做什么、后做什么） |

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
| `stage`（在 `page=rdma5` 下） | 05 页直接跳到某一步（1–8 或步骤 id） | `?page=rdma5&stage=5` · `?page=rdma5&stage=mrqp` |
| `lab`（在 `page=rdma5` 下） | 直接进入网卡剖面 | `?page=rdma5&lab=1` |
| `phase`（配合 `lab=1`） | 剖面相位 0–3：MR 表 / QP 上下文 / 发送 / 接收 | `?page=rdma5&lab=1&phase=3` |
| `labu`（配合 `lab=1`） | 把剖面动画定格在 0–1 的某个进度（讲解、截图用） | `?page=rdma5&lab=1&phase=3&labu=0.8` |
| `part`（配合 `lab=1`） | 直接选中某个器件并展开说明卡 | `?page=rdma5&lab=1&phase=3&part=rx` |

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

网卡剖面是同一场景里的第二组对象（默认 `visible = false`），进入时隐藏整机、显示剖面并把标签切到 `labLabels`，退出时反向恢复；剖面自带两盏点光，随父组隐藏不参与整机渲染。

剖面的器件元信息集中在 `PARTS`（14 个器件：cn / en / tag / what / note / home 相位），处理时序集中在 `FLOWS`（4 个相位各 4–8 步，每步绑定一个器件）。三维器件通过 `tag(key, mesh)` 打 `userData.part`，点击 / 悬停 / 选中高亮都按这个 key 走，包围盒懒计算后用一个单位线框缩放定位，不额外增加渲染对象。
