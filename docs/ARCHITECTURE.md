# MRIjs Architecture

MRIjs is designed as a **zero-build, client-side JavaScript physics and visualization suite** whose core numerical modules run identically in web browsers and Node.js (CommonJS) for automated verification and programmatic scripting.

---

## 1. High-Level System Overview

```mermaid
flowchart LR
    subgraph Input["Inputs & Configuration"]
        P["phantoms.js\n(Digital Phantoms & Tissues)"]
        PS["pulseq.js\n(Pulseq .seq Parser)"]
        UI["UI Controls\n(index.html / workshop.html)"]
    end

    subgraph Core["Pure JS Physics & Imaging Core (CPU / WebGPU / Dual Browser+Node)"]
        B["bloch.js\n(BlochSimulator CPU SoA)"]
        BG["bloch-gpu.js\n(BlochSimulatorGPU WebGPU + CPU Fallback)"]
        A["acquisition.js\n(MRIAcquisition)"]
        N["noise.js\n(MRINoise)"]
        R["reconstruction.js\n(MRIReconstruction)"]
    end

    subgraph Widgets["MRIjs Core Widget & Plotting Framework (Reusable Across Apps)"]
        PLOTS["mri-plots.js + Plotly.js\n(AbstractPlotBackend / MRIPlots)"]
        WS_ARCH["workshop/widget-architecture.js\n(AbstractWidgetDescriptor, Interpreter, UI, Registry)"]
        WS_DESC["workshop/widget-descriptors.js\n(Declarative WidgetDescriptor Catalog)"]
        WS_INT["workshop/widget-interpreters.js\n(Concrete Physics Interpreters)"]
    end

    subgraph Apps["Client Applications"]
        THREE["index.html + app.js\n(Three.js InstancedMesh 3D Lab + 2D Studio)"]
        WAPP["workshop.html\n(Interactive MRI Workshop Consumer)"]
        NB["notebooks/\n(Live Paper + Reveal.js Slides)"]
        BM["benchmark.html\n(WebGPU vs CPU & 3D Benchmark Studio)"]
    end

    P --> B
    PS --> B
    UI --> B
    B <--> BG
    B --> THREE
    B --> PLOTS
    BG --> BM

    P --> A
    N --> A
    A --> R
    A --> PLOTS
    R --> PLOTS

    B --> WS_INT
    WS_DESC --> WS_ARCH
    WS_INT --> WS_ARCH
    WS_ARCH --> PLOTS
    WS_ARCH --> WAPP
    B --> NB
```

---

## 2. MRIjs Core Widget Architecture

The **Widget Architecture** and **Declarative Descriptors** are **core, general-purpose components of MRIjs**—designed to power any interactive MRI application, notebook, or educational module via a decoupled 4-layer MVC / Interpreter pattern. The Spanish MRI Workshop (`workshop.html`) is one concrete consumer that instantiates this framework, not its sole purpose.

```mermaid
flowchart LR
    DESC["workshop/widget-descriptors.js\n(WidgetDescriptor × 22)\nControls, Defaults, Views, Playback"]
    UI["workshop/widget-architecture.js\n(AbstractWidgetUI -> HtmlWidgetUI)\nDOM Controls, Playback Loop, State Validation"]
    REG["WidgetInterpreterRegistry\n(widgetRegistry)"]
    INT["workshop/widget-interpreters.js\n(AbstractWidgetInterpreter × 17)\ncompute() -> getFrame() -> handleAction()"]
    CORE["Core Physics\n(bloch.js / Analytical Models)"]
    PLOT["mri-plots.js\n(AbstractPlotBackend -> MRIPlots)\nPlotly.js Rendering"]

    DESC --> UI
    UI -->|"validateState() & dispatch"| INT
    REG -.->|"lookup by engine name"| INT
    INT --> CORE
    INT -->|"{ views, readout, currentTimeMs }"| UI
    UI -->|"plot_seq / plot_signal / plot_image / ..."| PLOT
```

### Module Responsibilities

| File | Key Classes / Exports | Responsibility |
|---|---|---|
| [`workshop/widget-architecture.js`](../workshop/widget-architecture.js) | `AbstractWidgetDescriptor`, `WidgetDescriptor`, `AbstractWidgetInterpreter`, `WidgetInterpreterRegistry` (`widgetRegistry`), `AbstractWidgetUI`, `HtmlWidgetUI` | Enforces abstract contracts (preventing direct instantiation of abstract bases), validates slider/checkbox/select state against descriptor bounds, manages speed-controlled playback (`0.1×`–`2×`), and dispatches view payloads to `AbstractPlotBackend`. |
| [`workshop/widget-descriptors.js`](../workshop/widget-descriptors.js) | `WORKSHOP_DESCRIPTORS` (`Map<id, WidgetDescriptor>`) | Declarative catalog of all **22 workshop widgets** across 5 pedagogical blocks (Larmor & $B_0$, $T_1$/$T_2$/$T_2^*$ relaxation, RF pulses & Bloch stepping, 2D gradients & echoes, Fourier/k-space/SENSE parallel imaging/artifacts). Each spec defines its `engine`, `controls`, `views`, and `playback` config without DOM or physics code. |
| [`workshop/widget-interpreters.js`](../workshop/widget-interpreters.js) | 17 concrete `AbstractWidgetInterpreter` subclasses registered in `widgetRegistry` | Pure computational engines (`isotope-larmor`, `b0-magnets`, `t1-polarization`, `freq-dist-t2star`, `snr-simulator`, `rf-nutation`, `fid-t2`, `bloch-step`, `rf-envelope`, `gradient-2d-matrix`, `seq-echo-isochromats`, `contrast-te-tr`, `fourier-approx`, `kspace-waves`, `kspace-trajectory`, `parallel-sense`, `artifacts-2d`). Each implements `compute(state, descriptor)` and `getFrame(simResult, timeIndex, state)` and runs headlessly in Node.js for automated testing (`tests/workshop.test.js`). |

---

## 3. Architectural Principles & Key Decisions

### Dual-Runtime Modules (No Build Step)
- **Decision**: Core modules (`bloch.js`, `pulseq.js`, `phantoms.js`, `noise.js`, `acquisition.js`, `reconstruction.js`, `mri-plots.js`, and `workshop/*.js`) use UMD/IIFE or `module.exports` / `window` dual exports.
- **Rationale**: Allows opening `index.html`, `workshop.html`, or `notebooks/index.html` directly via `file:///` in classrooms or hospital networks without Node, bundlers, or CORS servers, while still supporting `require()` in Node.js for deterministic unit tests and coverage.

### Separation of Physics and Rendering
- **State ownership**:
  - `app.js` owns interactive UI state (`isochromats`, active scenario/parameters, playback cursor `animationCurrentTimeMs`, Three.js `spinVisuals`).
  - `BlochSimulator` is stateless across runs: `run()` takes a snapshot of isochromats and parameters and returns an immutable result bundle (`signals`, `spinHistory`, `sequenceRF`, `sequenceGrad`, `sequenceADC`).
  - `MRIAcquisition` → `MRINoise` → `MRIReconstruction` forms a pure, composable imaging pipeline with deterministic seeded noise.

### Hardware Acceleration & Performance Characteristics
- **Bloch Solver — WebGPU (`bloch-gpu.js`)**: Executes massively parallel Bloch simulations directly on the GPU via two WGSL compute passes (1 thread per spin with register-resident Rodrigues 3D / exact $z$-rotation + workgroup shared-memory reduction, followed by per-step reduction returning only ~16 KB to CPU). Automatically chunks large ensembles (`8,000,000+` spins) to respect `maxStorageBufferBindingSize`, and falls back seamlessly to CPU `bloch.js` when WebGPU is unavailable or when per-spin history is requested.
- **Bloch Solver — CPU (`bloch.js`)**: Uses a Structure-of-Arrays (SoA) TypedArray layout (`Float64Array` default or `Float32Array` compact mode), precomputes $e^{-\Delta t / T_1}$, $e^{-\Delta t / T_2}$, and $PD(1 - e^{-\Delta t / T_1})$ once per spin, and applies a zero-allocation exact 2D $z$-rotation fast path whenever RF is inactive (mathematically identical to full 3D Rodrigues rotation).
  - **Single-thread CPU**: ~**90–97M isochromat-steps/s** (~11.1 ms for $N=1{,}000 \times 1{,}000$ steps; ~103 ms for $N=10{,}000$).
  - **Multi-thread CPU (`scripts/benchmark_bloch.js` via `worker_threads`)**: Scales linearly across CPU cores, reaching **~971M isochromat-steps/s** and simulating **8,000,000 isochromats × 1,000 steps (8 billion isochromat-steps) in ~8.24 s** on a 24-core CPU.
  - `app.js` automatically adapts `dt` from `0.2 ms` to `0.5 ms` when $N > 90$ to keep dense interactive phantoms responsive.
- **3D WebGL Rendering (`app.js` + Three.js)**: Uses three shared `THREE.InstancedMesh` buffers (spheres, arrow shafts, arrow cones) — **3 draw calls total regardless of isochromat count** — with zero-allocation per-frame matrix updates and $O(1)$ `instanceId` raycasting.

---

## 4. Extension Points

1. **Adding a Phantom**: Register a new entry in `PHANTOM_PRESETS` inside `phantoms.js` implementing `{ label, defaultDensity, build(density) }`.
2. **Adding a Plot Backend**: Subclass `AbstractPlotBackend` in `mri-plots.js` and implement all `plot_*` methods.
3. **Adding a Workshop Widget**: Implement a subclass of `AbstractWidgetInterpreter`, register it via `widgetRegistry.register('my-engine', MyInterpreter)` in `workshop/widget-interpreters.js`, and add its declarative entry to `WORKSHOP_DESCRIPTORS` in `workshop/widget-descriptors.js`.
4. **Adding a Pulseq Preset**: Add a static generator on `PulseqSequence` in `pulseq.js` producing standard `.seq` text.
