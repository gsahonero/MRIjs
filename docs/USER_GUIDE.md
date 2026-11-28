# MRIjs User Guide

MRIjs runs entirely client-side in any modern web browser with **no build step or backend server required**. Simply open the entry HTML files directly or serve the repository from any static HTTP server.

---

## 1. Entry Points

| Application | File | Purpose |
|---|---|---|
| **3D Isochromat Simulator & 2D Imaging Lab** | `index.html` | Interactive 3D magnetization vector lab, pulse sequence designer, Pulseq `.seq` runner, and 2D k-space / reconstruction studio |
| **Interactive MRI Workshop** | `workshop.html` | 22 self-contained interactive physics widgets (Larmor precession, $T_1$/$T_2$/$T_2^*$, gradients, k-space, SENSE parallel imaging, etc.) |
| **Live Paper Learning Notebooks** | `notebooks/index.html` | Bilingual (EN/ES) Distill-style computational notebooks with live equations and executable MRIjs code |
| **Interactive Presentation Slides** | `notebooks/slides.html` | Bilingual (EN/ES) Reveal.js slide deck with live embedded simulations |

---

## 2. Using the 3D Isochromat Simulator (`index.html`)

### 2.1. Selecting a Phantom or Editing Isochromats
1. Open `index.html` in Chrome, Edge, Firefox, or Safari (with **WebGL hardware acceleration enabled** for smooth 3D playback on dense phantoms).
2. Choose a built-in **Phantom Preset** (e.g., *Default 1D Line*, *BrainWeb Axial Slice*, *Shepp-Logan*, *3D Sphere*, *2D Circle*, *2D Square*, *Water + Fat*, or *Inhomogeneity Fan*) and adjust its spatial density.
3. **Interactive 3D canvas controls**:
   - **Left-click drag** (or arrow keys): Orbit the 3D camera around the isochromat ensemble.
   - **Scroll**: Zoom in/out.
   - **Right-click** on the grid: Add a new custom spin isochromat.
   - **Click** an existing spin: Inspect or edit its individual $x, y, z$, $T_1$ (ms), $T_2$ (ms), $PD$, and off-resonance $\Delta f$ (Hz).

### 2.2. Configuring the Pulse Sequence
- **Reference Frame**: Switch between **Rotating Frame** ($\omega_0 = 0$, ideal for observing off-resonance and RF nutation) and **Laboratory Frame** (visual base precession $f_0 = 2\text{ Hz}$).
- **Sequence Scenario**:
  - **FID (Free Induction Decay)**: Single RF excitation pulse of arbitrary flip angle $\alpha$, followed by $T_1$/$T_2$ relaxation.
  - **GRE (Gradient Echo)**: RF excitation followed by negative dephasing and positive rephasing readout gradients forming an echo at $t = TE$.
  - **SE (Spin Echo)**: $90^\circ$ excitation around $+x$ and $180^\circ$ refocusing pulse around $+y$ at $TE/2$, refocusing static off-resonance dephasing at $t = TE$.
  - **PULSEQ (`.seq`)**: Load any vendor-neutral Pulseq `.seq` file (v1.2–v1.5) via **File → Import Pulseq (.seq)**, drag-and-drop, or select a built-in Pulseq preset (FID, GRE, SE, Apodized Sinc).
- **Timing Parameters**: Set `Flip Angle` (deg), `TE` (ms), `TR` (ms), and total `Simulation Time` (ms). MRIjs automatically validates and clamps `TE` to prevent physical RF/gradient overlap when `TE` is too close to `TR`.
- **Playback Transport**: Use Play/Pause, playback speed controls, and the time scrubber to inspect instantaneous vector orientations $\vec{M}_i(t)$ synchronized with the RF/gradient sequence diagram and net signal plot ($|M_{xy}|$, $M_z$).

### 2.3. Using the 2D Imaging Studio (Acquisition & Reconstruction)
1. Switch to the **Imaging** tab in `index.html`.
2. Configure:
   - **Matrix Size ($N \times N$)**: Cartesian k-space grid from `8×8` up to `64×64`.
   - **Noise Level (%)**: Complex Gaussian k-space noise injected via `MRINoise`.
   - **Hamming Apodization**: Optional k-space windowing in `MRIReconstruction` to suppress Gibbs ringing artifacts.
3. The studio rasterizes the active isochromats with analytical contrast weighting ($T_1$, $T_2$, $T_2^*$, $PD$, $TE$, $TR$, flip angle), computes the 2D forward DFT to k-space ($\log(1 + |K|)$), injects noise if enabled, and reconstructs the 2D magnitude image via 2D IDFT.

---

## 3. Using the Interactive Workshop & Learning Notebooks

- **Workshop (`workshop.html`)**: Each widget pairs live controls (sliders, toggles, tissue selectors) with synchronized Plotly visualizations (`MRIPlots`) and physical readouts. All 22 widgets run locally without external API calls.
- **Learning Notebooks (`notebooks/index.html`) & Slides (`notebooks/slides.html`)**: Click the **`EN | ES`** toggle in the header to switch language instantaneously. Your preference is saved in `localStorage`.

---

## 4. Offline & Air-Gapped Deployment

To run MRIjs without internet access (e.g., hospital networks or classrooms), download local copies of Three.js, Plotly.js, Chart.js, KaTeX, Reveal.js, and Lucide once:

```bash
npm run vendor:download
# or directly:
node scripts/download_vendor.js
```

This populates `vendor/` so all HTML entry points work completely offline.

---

## 5. Hardware Acceleration Note

- **Bloch Physics (`bloch.js`)** executes on the CPU (single-threaded JavaScript). Hardware acceleration does not affect simulation compute time.
- **3D Visualization (`index.html` / Three.js)** relies on WebGL. With GPU hardware acceleration enabled, 3D playback remains smooth ($\ge 60\text{ FPS}$) up to ~1,750 isochromats; without GPU acceleration (software rasterization), smooth 3D playback is limited to ~25–60 isochromats. If running on a device without GPU acceleration, keep phantom density low or disable continuous 3D playback while adjusting parameters.
