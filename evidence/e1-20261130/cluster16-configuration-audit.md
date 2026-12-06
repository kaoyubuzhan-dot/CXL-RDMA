# 16-server E1 cluster configuration audit

Date: 2026-11-30  
Scope: configuration generation and static identity-path review only. No Serving, NS-3 workload, compile, process start/stop, or baseline-source change was performed.

## Formal baseline restored

- 16 logical servers and 4 racks, 4 servers per rack.
- 8 Prefill + 8 Decode; each rack has 2 of each.
- Per server: 1 CPU, 1 GPU/physical serving rank, 256 GiB DRAM and 1 RDMA endpoint.
- Aggregate local DRAM: 4 TiB.
- One logical Global Controller, outside the 16 GPU server/endpoint count.
- Leaf-Spine network: 16 host endpoints, 4 leaves and 1 spine. Existing link parameters were retained.

The 64-server/32P+32D candidate files have been moved to `configs/archive-deprecated-64server/`. The old generated 64-server input directories are root-owned and could not be moved by the project account; they remain in place, unchanged, and are explicitly marked legacy in `configs/LEGACY-GENERATED-INPUTS.md`. No experiment results were deleted.

## Corrected active configuration artifacts

- `configs/cluster16_llama8b_1gpu_per_server_pd8_8.json`
- `configs/4rack_16node_single_spine.txt`
- `configs/server-rank-endpoint-rack-role-map-16.csv`
- `configs/hardware-topology-16.json`
- `configs/remote-memory-map-16.json`
- `configs/simulation-rank-endpoint-map-16.csv` (candidate alias table; not yet consumed end-to-end)
- Generated config output: `configs/generated-inputs-16-pd8-8/`

Structural checks passed: 16 node records with one logical CPU and one GPU/physical rank each, 8P/8D, every rack 2P+2D, 16 unique endpoint IDs, 16 memory devices, 4 TiB DRAM, and a 21-node topology with 16 host links + 4 leaf uplinks.

## Configuration generator result

The project generator completed in the existing serving container using the isolated CXL-RDMA source copy:

- `num_nodes = 16`, serving instances = 16, Prefill = 8, Decode = 8.
- ASTRA-Sim total simulated NPU IDs = 24.
- Generated network dimension = `[1, 24]`.
- Generated host DRAM device count = 16; explicit server/endpoint map covers physical IDs 0–15.
- Generated `rdma-rank-endpoint-map` and `rdma-rank-server-map` each contain 16 entries.
- Generated local host DRAM model contains 16 devices.

The 24 virtual NPU IDs, grouped by physical serving instance, are:

| Physical server | Role | Simulated NPU IDs | Physical endpoint |
|---:|---|---|---:|
| 0–1 | Prefill | 0–3 (two IDs per server) | 0–1 |
| 2–3 | Decode | 4–5 | 2–3 |
| 4–5 | Prefill | 6–9 | 4–5 |
| 6–7 | Decode | 10–11 | 6–7 |
| 8–9 | Prefill | 12–15 | 8–9 |
| 10–11 | Decode | 16–17 | 10–11 |
| 12–13 | Prefill | 18–21 | 12–13 |
| 14–15 | Decode | 22–23 | 14–15 |

Each Prefill pair consists of its instance's primary NPU and the extra sender NPU that the config builder adds. Both belong to one physical Prefill server; they are not two physical GPUs. The detailed per-ID candidate map is in `simulation-rank-endpoint-map-16.csv`.

## Blocking Rank-to-Endpoint incompatibility

The 16-server cluster shape is now represented correctly, but the generated P/D configuration is **not yet validated as a runnable 16-endpoint network**:

1. The config builder adds a sender NPU for each Prefill instance (`serving/core/config_builder.py`, lines 687–700), producing 24 simulation IDs.
2. The generated RDMA rank maps have 16 entries because they are generated from the 16 physical memory devices (`config_builder.py`, lines 621–629).
3. The NS-3 memory backend is constructed with `num_npus` and requires rank-map length to equal that count (`astra-sim/astra-sim/network_frontend/ns3/AstraSimNetwork.cc`, lines 143–167 and 570–575). With 24 simulated IDs and 16 map entries, the explicit map dimensions do not match.
4. Generic `sim_send` forwards the virtual rank ID directly to `send_flow` (`AstraSimNetwork.cc`, lines 356–360). `send_flow` uses those IDs as NS-3 node indices (`astra-sim/astra-sim/network_frontend/ns3/entry.h`, lines 125–148). The physical topology has 21 nodes numbered 0–20: host endpoints 0–15, rack leaves 16–19 and spine 20. Thus unconverted virtual IDs 16–20 collide with switch IDs, and IDs 21–23 exceed the topology node range.

The alias map must therefore be applied to all message and RDMA paths that use virtual ranks, not just added to the memory JSON. The completion tracker must still track all 24 simulated NPU IDs. Before any workload experiment, implement or otherwise establish a mapping adapter in the isolated source/config-generation path, regenerate configuration, and verify that every network source/destination resolves to one of the 16 host endpoints and that same-server rank aliases do not create false cross-server RDMA traffic.

## Audit conclusion

**Physical 16-server/4-rack/8P+8D configuration: structurally valid and generated. End-to-end P/D network mapping: blocked pending a 24-simulation-rank to 16-physical-endpoint adapter.** Do not launch the full experiment yet. This finding is a configuration/interface incompatibility, not evidence that the P/D research design itself is invalid.
