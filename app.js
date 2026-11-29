// MRI Isochromat Simulator UI and Graphics Glue

// State variables
let isochromats = [];
let simResults = null;
let animationCurrentTimeMs = 0.0;
let isAnimating = false;
let playbackSpeed = 1.0;
let lastFrameTime = 0.0;
let selectedSpinId = null;
let currentSimTime = 300.0;
let currentSphereRadius = 0.08;
let activePulseqSequence = null;
let activePulseqRawText = '';
let pulseqGradScale = 1.0;

// Interface configuration (persisted in localStorage)
const DEFAULT_INTERFACE_CONFIG = {
    sphereRadius: 0.08,
    arrowScale: 1.0,
    max3dSpins: 2500,
    showAxes: true,
    showGrid: true,
    showAdc: true,
    showMz: true,
    showPlotGrid: true
};
let interfaceConfig = { ...DEFAULT_INTERFACE_CONFIG };
try {
    const savedCfg = localStorage.getItem('mrijs_interface_cfg');
    if (savedCfg) interfaceConfig = { ...DEFAULT_INTERFACE_CONFIG, ...JSON.parse(savedCfg) };
} catch (_) {}
interfaceConfig.max3dSpins = Math.max(100, Math.min(20000, Number(interfaceConfig.max3dSpins || 2500)));
currentSphereRadius = interfaceConfig.sphereRadius;

function saveInterfaceConfig() {
    try { localStorage.setItem('mrijs_interface_cfg', JSON.stringify(interfaceConfig)); } catch (_) {}
}

function isSoASpins(spins) {
    return Boolean(spins && !Array.isArray(spins) && typeof spins.count === 'number');
}

function getSpinCount(spins) {
    return isSoASpins(spins) ? spins.count : (spins ? spins.length : 0);
}

// Three.js variables
let scene, camera, renderer, controls;
let gridHelperRef = null;
let axesGroupRef = null;
let spinVisuals = {}; // Maps spinId -> { index, color, visible }
let displayedSpinIndices = []; // Subsampled spin indices rendered in 3D when count > max3dSpins
let visPosX = new Float32Array(0);
let visPosY = new Float32Array(0);
let visPosZ = new Float32Array(0);
let visPD = new Float32Array(0);
let visVisible = new Uint8Array(0);
let _lastRenderedStepKey = '';

// Shared THREE.InstancedMesh resources (3 draw calls total regardless of isochromat count)
let instancedSpheres = null;
let instancedShafts = null;
let instancedCones = null;
let instancedCapacity = 0;
let sharedSphereGeo = null;
let sharedSphereMat = null;
let sharedShaftGeo = null;
let sharedConeGeo = null;
let sharedArrowMat = null;

// Reusable scratch math objects for zero-allocation per-frame updates
const _instPos = typeof THREE !== 'undefined' ? new THREE.Vector3() : null;
const _instDir = typeof THREE !== 'undefined' ? new THREE.Vector3() : null;
const _instQuat = typeof THREE !== 'undefined' ? new THREE.Quaternion() : null;
const _instScale = typeof THREE !== 'undefined' ? new THREE.Vector3() : null;
const _instMat = typeof THREE !== 'undefined' ? new THREE.Matrix4() : null;
const _instColor = typeof THREE !== 'undefined' ? new THREE.Color() : null;
const _instUp = typeof THREE !== 'undefined' ? new THREE.Vector3(0, 1, 0) : null;
const _zeroMat = typeof THREE !== 'undefined' ? new THREE.Matrix4().makeScale(0, 0, 0) : null;

function ensureInstancedSpinMeshes(requiredCount) {
    if (!scene || typeof THREE === 'undefined') return;

    if (!sharedSphereGeo) {
        sharedSphereGeo = new THREE.SphereGeometry(1.0, 14, 12);
        sharedSphereMat = new THREE.MeshStandardMaterial({
            color: 0xffffff,
            roughness: 0.2,
            metalness: 0.8
        });
        sharedShaftGeo = new THREE.CylinderGeometry(0.032, 0.032, 1.0, 8);
        sharedShaftGeo.translate(0, 0.5, 0); // origin at base, extends along +Y
        sharedConeGeo = new THREE.ConeGeometry(0.11, 0.25, 10);
        sharedConeGeo.translate(0, -0.125, 0); // tip at local origin
        sharedArrowMat = new THREE.MeshStandardMaterial({
            color: 0xffffff,
            roughness: 0.35,
            metalness: 0.35
        });
    }

    const targetCap = Math.max(16, requiredCount);
    if (!instancedSpheres || targetCap > instancedCapacity) {
        if (instancedSpheres) scene.remove(instancedSpheres);
        if (instancedShafts) scene.remove(instancedShafts);
        if (instancedCones) scene.remove(instancedCones);

        instancedCapacity = Math.pow(2, Math.ceil(Math.log2(targetCap)));
        instancedSpheres = new THREE.InstancedMesh(sharedSphereGeo, sharedSphereMat, instancedCapacity);
        instancedShafts = new THREE.InstancedMesh(sharedShaftGeo, sharedArrowMat, instancedCapacity);
        instancedCones = new THREE.InstancedMesh(sharedConeGeo, sharedArrowMat, instancedCapacity);

        instancedSpheres.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        instancedShafts.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        instancedCones.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        instancedSpheres.frustumCulled = false;
        instancedShafts.frustumCulled = false;
        instancedCones.frustumCulled = false;

        scene.add(instancedSpheres);
        scene.add(instancedShafts);
        scene.add(instancedCones);
    }

    instancedSpheres.count = requiredCount;
    instancedShafts.count = requiredCount;
    instancedCones.count = requiredCount;
}

function syncSphereMatrices() {
    const visCount = displayedSpinIndices.length;
    if (!instancedSpheres || visCount === 0) return;
    _instQuat.identity();
    _instScale.set(currentSphereRadius, currentSphereRadius, currentSphereRadius);
    for (let vIdx = 0; vIdx < visCount; vIdx++) {
        if (!visVisible[vIdx]) {
            instancedSpheres.setMatrixAt(vIdx, _zeroMat);
        } else {
            _instPos.set(visPosX[vIdx], visPosY[vIdx], visPosZ[vIdx]);
            _instMat.compose(_instPos, _instQuat, _instScale);
            instancedSpheres.setMatrixAt(vIdx, _instMat);
        }
    }
    instancedSpheres.instanceMatrix.needsUpdate = true;
}

function syncInstancedColorsAndLayout() {
    const count = getSpinCount(isochromats);
    const max3d = Math.max(100, Math.min(20000, Number(interfaceConfig.max3dSpins || 5000)));
    const stride = count > max3d ? Math.ceil(count / max3d) : 1;

    displayedSpinIndices = [];
    for (let i = 0; i < count; i += stride) {
        displayedSpinIndices.push(i);
    }
    const visCount = displayedSpinIndices.length;
    ensureInstancedSpinMeshes(visCount);
    if (!instancedSpheres) return;

    visPosX = new Float32Array(visCount);
    visPosY = new Float32Array(visCount);
    visPosZ = new Float32Array(visCount);
    visPD = new Float32Array(visCount);
    visVisible = new Uint8Array(visCount);
    _lastRenderedStepKey = '';

    spinVisuals = {};
    const soa = isSoASpins(isochromats);
    for (let vIdx = 0; vIdx < visCount; vIdx++) {
        const i = displayedSpinIndices[vIdx];
        let colorStr, visible, sx, sy, sz, pd;
        if (soa) {
            const gId = isochromats.groupIdx ? isochromats.groupIdx[i] : 0;
            const gMeta = isochromats.groupMeta && isochromats.groupMeta[gId];
            colorStr = (gMeta && gMeta.color) || spinPalette[gId % spinPalette.length];
            visible = !gMeta || gMeta.visible !== false;
            sx = isochromats.x[i];
            sy = isochromats.y ? isochromats.y[i] : 0;
            sz = isochromats.z ? isochromats.z[i] : 0;
            pd = isochromats.PD[i];
        } else {
            const spin = isochromats[i];
            colorStr = spin.color || spinPalette[i % spinPalette.length];
            spin.color = colorStr;
            visible = spin.visible !== false;
            spinVisuals[spin.id] = { index: vIdx, color: colorStr, visible };
            sx = spin.x;
            sy = spin.y || 0;
            sz = spin.z || 0;
            pd = spin.PD || 1.0;
        }

        visPosX[vIdx] = sx * 4.5;
        visPosY[vIdx] = sy * 4.5;
        visPosZ[vIdx] = sz * 2.5;
        visPD[vIdx] = pd;
        visVisible[vIdx] = visible ? 1 : 0;

        _instColor.set(colorStr);
        instancedSpheres.setColorAt(vIdx, _instColor);
        instancedShafts.setColorAt(vIdx, _instColor);
        instancedCones.setColorAt(vIdx, _instColor);
    }

    if (visCount > 0) {
        if (instancedSpheres.instanceColor) instancedSpheres.instanceColor.needsUpdate = true;
        if (instancedShafts.instanceColor) instancedShafts.instanceColor.needsUpdate = true;
        if (instancedCones.instanceColor) instancedCones.instanceColor.needsUpdate = true;
        syncSphereMatrices();
    }
}
let baseArrowLength = 1.3;

// MRIPlots (Plotly.js) instance
let mriPlotter = null;
let _lastCursorUpdate = 0;

// Default colors for spins
const spinPalette = [
    '#3b82f6', // blue
    '#10b981', // green
    '#ec4899', // pink
    '#f59e0b', // orange
    '#8b5cf6', // purple
    '#06b6d4', // cyan
    '#ef4444', // red
    '#14b8a6'  // teal
];

// Document Ready
function startMRIjsApp() {
    initThree();
    initChart();
    initDefaultSpins();
    setupEventListeners();
    runSimulation();
    // Dispatch change event to toggle parameters visibility correctly on load
    const scenarioSelect = document.getElementById('scenarioSelect');
    if (scenarioSelect) scenarioSelect.dispatchEvent(new Event('change'));
    
    // Trigger Lucide icons
    if (typeof lucide !== 'undefined') lucide.createIcons();
    
    // Start animation render loop
    requestAnimationFrame(animateLoop);
}

document.addEventListener('DOMContentLoaded', () => {
    if (window.__mrijsVendorReady) {
        window.__mrijsVendorReady.then(startMRIjsApp);
    } else {
        startMRIjsApp();
    }
});

// Initialize Three.js 3D View
function initThree() {
    const container = document.getElementById('threeCanvasContainer');
    const width = container.clientWidth || 600;
    const height = container.clientHeight || 300;

    // Create Scene
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x06080d);

    // Create Camera (vertical Z is up)
    camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 100);
    camera.up.set(0, 0, 1);
    camera.position.set(0, -9, 3.5);

    // Create WebGL Renderer
    renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(renderer.domElement);

    // Orbit Controls
    controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.05;
    controls.minDistance = 3;
    controls.maxDistance = 20;
    // Don't allow rotating under the grid
    controls.maxPolarAngle = Math.PI / 2 + 0.1;

    // Lights
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
    scene.add(ambientLight);

    const dirLight1 = new THREE.DirectionalLight(0xffffff, 0.7);
    dirLight1.position.set(5, -10, 10);
    scene.add(dirLight1);

    const dirLight2 = new THREE.DirectionalLight(0x3b82f6, 0.3);
    dirLight2.position.set(-5, 5, -5);
    scene.add(dirLight2);

    // Draw Placement Axis (X-axis)
    const axisPoints = [new THREE.Vector3(-5.5, 0, 0), new THREE.Vector3(5.5, 0, 0)];
    const axisGeo = new THREE.BufferGeometry().setFromPoints(axisPoints);
    const axisMat = new THREE.LineBasicMaterial({ color: 0x374151, linewidth: 2 });
    const axisLine = new THREE.Line(axisGeo, axisMat);
    scene.add(axisLine);

    // Draw X-axis Ticks
    for (let i = -5; i <= 5; i++) {
        const tickPoints = [new THREE.Vector3(i, -0.15, 0), new THREE.Vector3(i, 0.15, 0)];
        const tickGeo = new THREE.BufferGeometry().setFromPoints(tickPoints);
        const tickMat = new THREE.LineBasicMaterial({ color: 0x4b5563 });
        const tickLine = new THREE.Line(tickGeo, tickMat);
        scene.add(tickLine);
    }

    // Draw grid plane at Z=0 for reference
    const gridHelper = new THREE.GridHelper(11, 11, 0x4b5563, 0x1f2937);
    gridHelper.rotation.x = Math.PI / 2; // Lie flat in XY plane (remember Z is up)
    gridHelper.position.y = 0;
    gridHelper.position.z = -0.01; // slightly below spins
    gridHelper.visible = interfaceConfig.showGrid !== false;
    gridHelperRef = gridHelper;
    scene.add(gridHelper);

    axesGroupRef = new THREE.Group();
    axesGroupRef.visible = interfaceConfig.showAxes !== false;
    scene.add(axesGroupRef);

    // Labeled main magnetic field vector B0 at the side
    createB0Vector();

    // Cartesian coordinate cues (X, Y, Z arrows and labels)
    createCoordinateAxes();

    // Raycasting, pointer handling & keyboard accessibility for 3D Viewport
    container.addEventListener('pointerdown', onCanvasPointerDown);
    container.addEventListener('pointerup', onCanvasPointerUp);
    container.addEventListener('pointermove', onCanvasPointerMove);
    container.addEventListener('contextmenu', onCanvasContextMenu);
    container.addEventListener('keydown', onCanvasKeyDown);
    container.setAttribute('tabindex', '0');
    container.setAttribute('role', 'region');
    container.setAttribute('aria-label', '3D Interactive Isochromat Canvas. Use Left-click drag or Arrow keys to orbit camera. Right-click along the X-axis grid to add a spin. Click an existing spin to edit.');

    // Handle Resize
    window.addEventListener('resize', () => {
        const w = container.clientWidth;
        const h = container.clientHeight;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
    });
}

// Draw B0 Field indicator on the right side
function createB0Vector() {
    const origin = new THREE.Vector3(6.0, 0, -1.0);
    const dir = new THREE.Vector3(0, 0, 1.0);
    const length = 2.0;
    const hex = 0xf59e0b; // Gold
    const target = axesGroupRef || scene;

    const arrow = new THREE.ArrowHelper(dir, origin, length, hex, 0.4, 0.2);
    target.add(arrow);

    // Label B0
    const b0Label = createTextSprite('B0', '#f59e0b', new THREE.Vector3(6.0, 0, 1.3));
    target.add(b0Label);
}

// Draw coordinate axes cues in the bottom-left corner of the viewport
function createCoordinateAxes() {
    const origin = new THREE.Vector3(-6.0, 0, -1.0);
    const target = axesGroupRef || scene;

    // X-Axis (Red)
    const arrowX = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), origin, 1.0, 0xef4444, 0.2, 0.1);
    target.add(arrowX);
    const labelX = createTextSprite('X', '#ef4444', new THREE.Vector3(-4.8, 0, -1.0));
    target.add(labelX);

    // Y-Axis (Green)
    const arrowY = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), origin, 1.0, 0x10b981, 0.2, 0.1);
    target.add(arrowY);
    const labelY = createTextSprite('Y', '#10b981', new THREE.Vector3(-6.0, 1.2, -1.0));
    target.add(labelY);

    // Z-Axis (Blue)
    const arrowZ = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), origin, 1.0, 0x3b82f6, 0.2, 0.1);
    target.add(arrowZ);
    const labelZ = createTextSprite('Z', '#3b82f6', new THREE.Vector3(-6.0, 0, 0.2));
    target.add(labelZ);
}

// Helper to generate text sprites for 3D labeling
function createTextSprite(text, colorStr, position) {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    
    ctx.font = 'bold 36px Outfit, sans-serif';
    ctx.fillStyle = colorStr;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 32, 32);
    
    const texture = new THREE.CanvasTexture(canvas);
    const spriteMat = new THREE.SpriteMaterial({ map: texture, transparent: true });
    const sprite = new THREE.Sprite(spriteMat);
    sprite.position.copy(position);
    sprite.scale.set(0.5, 0.5, 1.0);
    return sprite;
}

// Initialize MRIPlots (Plotly.js) with dark theme matching 3D simulator
function initChart() {
    mriPlotter = new MRIPlots({
        paper_bgcolor: 'rgba(11, 14, 23, 0.0)',
        plot_bgcolor: 'rgba(10, 13, 20, 0.72)',
        fontColor: '#cbd5e1',
        gridColor: 'rgba(148, 163, 184, 0.12)',
        zeroLineColor: 'rgba(148, 163, 184, 0.30)',
        rfColor: '#38bdf8',
        gxColor: '#f59e0b',
        magColor: '#3b82f6',
        mzColor: '#10b981'
    });
}

// Full sequence duration (ms) required to simulate all TRs / phase-encoding lines
function getFullSequenceDurationMs() {
    const scenario = document.getElementById('scenarioSelect')?.value || 'FID';
    const TR = Math.max(10, parseFloat(document.getElementById('trInput')?.value) || 200);
    const matrixSize = parseInt(document.getElementById('acqMatrixSelect')?.value || '32', 10);
    if (scenario === 'GRE' || scenario === 'SE') {
        return matrixSize * TR;
    }
    if (scenario === 'PULSEQ') {
        return activePulseqSequence && activePulseqSequence.totalDuration > 0
            ? Math.ceil(activePulseqSequence.totalDuration * 1000)
            : TR;
    }
    return TR; // FID: 1 TR
}

function syncSimTimeIfAllTrs() {
    const modeEl = document.getElementById('simTimeModeSelect');
    const simInput = document.getElementById('simTimeInput');
    if (!modeEl || !simInput) return;
    if (modeEl.value === 'all') {
        const fullMs = getFullSequenceDurationMs();
        simInput.value = String(fullMs);
        simInput.readOnly = true;
        simInput.style.opacity = '0.75';
    } else {
        simInput.readOnly = false;
        simInput.style.opacity = '1';
    }
}

// Check whether the currently selected sequence supports 2D spatial imaging
function isImagingCapableSequence() {
    const scenario = document.getElementById('scenarioSelect')?.value || 'FID';
    if (scenario === 'GRE' || scenario === 'SE') return true;
    if (scenario === 'FID') return false;
    if (scenario === 'PULSEQ') {
        if (!activePulseqSequence) return false;
        if (typeof activePulseqSequence.getSummary === 'function') {
            return activePulseqSequence.getSummary().numGradients > 0;
        }
        return Array.isArray(activePulseqSequence.blocks) && activePulseqSequence.blocks.some(b => b.gx || b.gy || b.gz);
    }
    return false;
}

function updateImagingTabAvailability() {
    const imagingTab = document.querySelector('.sidebar-tab[data-tab="tabImaging"]');
    if (!imagingTab) return;
    const allowed = isImagingCapableSequence();
    imagingTab.disabled = !allowed;
    imagingTab.title = allowed
        ? '2D k-space Acquisition & Image Reconstruction'
        : 'Imaging requires spatial encoding gradients (select GRE, SE, or a Pulseq sequence with gradients)';

    if (!allowed && imagingTab.classList.contains('active')) {
        const seqTab = document.querySelector('.sidebar-tab[data-tab="tabSequence"]');
        if (seqTab) seqTab.click();
    }
}

// Load a phantom preset from MRI_PHANTOMS (BrainWeb, Sphere, Circle, Square, etc.)
function loadPhantomPreset(presetKey, densityOverride, targetCountOverride) {
    spinVisuals = {};
    isochromats = [];

    const densitySlider = document.getElementById('phantomDensitySlider');
    const densityValEl = document.getElementById('phantomDensityVal');
    const targetInput = document.getElementById('phantomTargetSpinsInput');
    const estEl = document.getElementById('phantomTotalEst');
    const presetMeta = (typeof MRI_PHANTOMS !== 'undefined' && MRI_PHANTOMS.PHANTOM_PRESETS[presetKey]) || null;
    const density = densityOverride !== undefined
        ? densityOverride
        : (presetMeta && presetMeta.defaultDensity ? presetMeta.defaultDensity : (densitySlider ? parseInt(densitySlider.value, 10) : 32));

    if (densitySlider && densityOverride === undefined) {
        densitySlider.value = Math.max(5, Math.min(256, density));
    }
    if (densityValEl && densitySlider) {
        densityValEl.textContent = `${densitySlider.value}`;
    }

    let targetCount = targetCountOverride;
    if (targetCount === undefined && targetInput && targetInput.value.trim() !== '') {
        const parsed = parseInt(targetInput.value, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
            targetCount = Math.min(5000000, parsed);
        }
    }

    const useSoA = typeof MRI_PHANTOMS !== 'undefined' && typeof MRI_PHANTOMS.createPhantomSoA === 'function' && (
        (targetCount !== undefined && targetCount > 0) ||
        density > 64
    );

    let count = 0;
    if (useSoA) {
        const effectiveTarget = targetCount !== undefined && targetCount > 0
            ? targetCount
            : (presetKey === 'sphere' ? Math.round(0.55 * density * density * density) : (presetKey === 'line_default' || presetKey === 'water_fat' || presetKey === 'inhomog_fan' ? density : Math.round(0.6 * density * density)));
        isochromats = MRI_PHANTOMS.createPhantomSoA(presetKey, effectiveTarget);
        count = isochromats.count;
    } else {
        const specs = (typeof MRI_PHANTOMS !== 'undefined')
            ? MRI_PHANTOMS.createPhantom(presetKey, density)
            : [{ x: 0, y: 0, z: 0, T1: 800, T2: 100, PD: 1.0, w: 0, group: 'Default', color: '#3b82f6' }];
        count = specs.length;
        specs.forEach((s, idx) => {
            const spin = Object.assign({
                id: `spin_${idx + 1}_${Date.now().toString(36).slice(-3)}`,
                y: 0,
                z: 0,
                group: 'Custom Spins'
            }, s);
            addSpinState(spin, idx, true);
        });
    }

    if (estEl) {
        estEl.textContent = count >= 1000000 ? `${(count / 1000000).toFixed(2)}M spins` : (count >= 1000 ? `${(count / 1000).toFixed(1)}K spins` : `${count} spins`);
    }

    // Auto-scale arrow length so dense phantoms stay crisp
    baseArrowLength = count > 80 ? 0.52 : (count > 25 ? 0.78 : 1.3);
    syncInstancedColorsAndLayout();

    updateSpinListTable();
    runSimulation();
}

// Populate default spins
function initDefaultSpins() {
    loadPhantomPreset('line_default');
}

// Add a spin to state and sync instanced 3D visuals
function addSpinState(spin, index, deferSync = false) {
    if (spin.y === undefined) spin.y = 0;
    if (spin.z === undefined) spin.z = 0;
    if (!spin.group) spin.group = 'Custom Spins';
    if (spin.visible === undefined) spin.visible = true;
    spin.color = spin.color || spinPalette[index % spinPalette.length];
    isochromats.push(spin);
    if (!deferSync) {
        syncInstancedColorsAndLayout();
    }
}

// Remove spin from scene and list
function removeSpinState(spinId) {
    isochromats = isochromats.filter(iso => iso.id !== spinId);
    syncInstancedColorsAndLayout();
    updateSpinListTable();
    runSimulation();
}

// Set up UI listeners
function setupEventListeners() {
    // Realistic per-sequence default parameters applied when switching scenario
    const SCENARIO_DEFAULTS = {
        FID: { flipAngle: 90, tr: 500, simTime: 500, prepType: 'none' },
        GRE: { flipAngle: 15, te: 15, tr: 50, simTime: 250, prepType: 'steady_state' },
        SE:  { te: 60, tr: 500, simTime: 500, prepType: 'none' }
    };

    // Scenario Combobox
    const scenarioSelect = document.getElementById('scenarioSelect');
    scenarioSelect.addEventListener('change', () => {
        const scenario = scenarioSelect.value;
        const defs = SCENARIO_DEFAULTS[scenario];
        const flipEl = document.getElementById('flipAngleInput');
        const teEl = document.getElementById('teInput');
        const trEl = document.getElementById('trInput');
        const simEl = document.getElementById('simTimeInput');
        const modeEl = document.getElementById('simTimeModeSelect');
        const prepEl = document.getElementById('prepTypeSelect');

        if (defs) {
            if (defs.flipAngle !== undefined && flipEl) flipEl.value = String(defs.flipAngle);
            if (defs.te !== undefined && teEl) teEl.value = String(defs.te);
            if (defs.tr !== undefined && trEl) trEl.value = String(defs.tr);
            if (defs.simTime !== undefined && simEl && (!modeEl || modeEl.value !== 'all')) {
                simEl.value = String(defs.simTime);
            }
            if (defs.prepType !== undefined && prepEl) {
                prepEl.value = defs.prepType;
                updatePreparationControlsUI();
            }
        }
        
        // Toggle input groups
        const teTrRow = document.getElementById('paramTeTrRow');
        const teGroup = document.getElementById('paramTeGroup');
        const trGroup = document.getElementById('paramTrGroup');
        const pulseqCard = document.getElementById('pulseqControlCard');
        
        if (scenario === 'FID') {
            if (pulseqCard) pulseqCard.style.display = 'none';
            document.getElementById('paramFlipGroup').style.display = 'flex';
            if (teGroup) teGroup.style.display = 'none';
            if (trGroup) trGroup.style.display = 'flex';
            if (teTrRow) teTrRow.style.gridTemplateColumns = '1fr';
        } else if (scenario === 'GRE') {
            if (pulseqCard) pulseqCard.style.display = 'none';
            document.getElementById('paramFlipGroup').style.display = 'flex';
            if (teGroup) teGroup.style.display = 'flex';
            if (trGroup) trGroup.style.display = 'flex';
            if (teTrRow) teTrRow.style.gridTemplateColumns = '1fr 1fr';
        } else if (scenario === 'SE') {
            if (pulseqCard) pulseqCard.style.display = 'none';
            document.getElementById('paramFlipGroup').style.display = 'none';
            if (teGroup) teGroup.style.display = 'flex';
            if (trGroup) trGroup.style.display = 'flex';
            if (teTrRow) teTrRow.style.gridTemplateColumns = '1fr 1fr';
        } else if (scenario === 'PULSEQ') {
            if (pulseqCard) pulseqCard.style.display = 'block';
            document.getElementById('paramFlipGroup').style.display = 'none';
            if (teGroup) teGroup.style.display = 'none';
            if (trGroup) trGroup.style.display = 'none';
            if (!activePulseqSequence) {
                const presetVal = document.getElementById('pulseqPresetSelect')?.value || 'FID';
                loadPulseqPreset(presetVal);
                updateImagingTabAvailability();
                return;
            }
        }
        
        updateImagingTabAvailability();
        syncSimTimeIfAllTrs();
        runSimulation();
    });

    // Preparation sequence controls
    const prepTypeSelect = document.getElementById('prepTypeSelect');
    if (prepTypeSelect) {
        prepTypeSelect.addEventListener('change', () => {
            updatePreparationControlsUI();
            runSimulation();
        });
    }
    ['prepDummyTrsInput', 'prepRfSpoilingCheckbox', 'prepTiInput', 'prepTsInput', 'prepT2DurInput'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', () => runSimulation());
        }
    });
    updatePreparationControlsUI();

    // Sim Time Mode (All TRs vs Partial/Custom)
    const simTimeModeSelect = document.getElementById('simTimeModeSelect');
    const simTimeInput = document.getElementById('simTimeInput');
    if (simTimeModeSelect) {
        simTimeModeSelect.addEventListener('change', () => {
            syncSimTimeIfAllTrs();
            runSimulation();
        });
    }
    if (simTimeInput && simTimeModeSelect) {
        simTimeInput.addEventListener('input', () => {
            if (simTimeModeSelect.value === 'all') {
                simTimeModeSelect.value = 'partial';
                syncSimTimeIfAllTrs();
            }
        });
    }

    // Parameter changes (real-time recalculation on input and change events)
    ['simTimeInput', 'frameSelect', 'flipAngleInput', 'teInput', 'trInput'].forEach(id => {
        const element = document.getElementById(id);
        if (element) {
            ['input', 'change'].forEach(evtType => {
                element.addEventListener(evtType, () => {
                    if (id === 'trInput') syncSimTimeIfAllTrs();
                    runSimulation();
                });
            });
        }
    });

    // Sidebar Tabs (Sequence vs Phantoms & Spins vs Imaging)
    document.querySelectorAll('.sidebar-tab').forEach(tab => {
        tab.addEventListener('click', () => {
            if (tab.disabled) return;
            document.querySelectorAll('.sidebar-tab').forEach(t => {
                t.classList.remove('active');
                t.setAttribute('aria-selected', 'false');
            });
            document.querySelectorAll('.sidebar-tab-pane').forEach(p => p.classList.remove('active'));
            tab.classList.add('active');
            tab.setAttribute('aria-selected', 'true');
            const target = document.getElementById(tab.getAttribute('data-tab'));
            if (target) target.classList.add('active');
            if (tab.getAttribute('data-tab') === 'tabImaging') {
                runImagingPipeline();
            }
        });
    });

    // Modular Acquisition -> Noise -> Reconstruction controls
    const acqMatrixSelect = document.getElementById('acqMatrixSelect');
    const acqNoiseSlider = document.getElementById('acqNoiseSlider');
    const acqNoiseVal = document.getElementById('acqNoiseVal');
    const reconApodizeCheck = document.getElementById('reconApodizeCheck');

    const enableAllTrsBtn = document.getElementById('enableAllTrsBtn');
    if (enableAllTrsBtn) {
        enableAllTrsBtn.addEventListener('click', () => {
            const modeEl = document.getElementById('simTimeModeSelect');
            if (modeEl) modeEl.value = 'all';
            syncSimTimeIfAllTrs();
            runSimulation();
        });
    }

    if (acqMatrixSelect) acqMatrixSelect.addEventListener('change', () => {
        if (document.getElementById('simTimeModeSelect')?.value === 'all') {
            syncSimTimeIfAllTrs();
            runSimulation();
        } else {
            runImagingPipeline();
        }
    });
    if (reconApodizeCheck) reconApodizeCheck.addEventListener('change', runImagingPipeline);
    if (acqNoiseSlider) {
        acqNoiseSlider.addEventListener('input', () => {
            if (acqNoiseVal) acqNoiseVal.textContent = `${acqNoiseSlider.value}%`;
            runImagingPipeline();
        });
    }

    // Phantom Preset Loader, Density Slider & Target Isochromat Presets (up to 5M)
    const loadPhantomBtn = document.getElementById('loadPhantomBtn');
    const phantomPresetSelect = document.getElementById('phantomPresetSelect');
    const phantomDensitySlider = document.getElementById('phantomDensitySlider');
    const phantomDensityVal = document.getElementById('phantomDensityVal');
    const phantomTargetSpinsInput = document.getElementById('phantomTargetSpinsInput');

    if (loadPhantomBtn && phantomPresetSelect) {
        loadPhantomBtn.addEventListener('click', () => {
            const d = phantomDensitySlider ? parseInt(phantomDensitySlider.value, 10) : undefined;
            loadPhantomPreset(phantomPresetSelect.value, d);
        });
        phantomPresetSelect.addEventListener('change', () => {
            if (phantomTargetSpinsInput) phantomTargetSpinsInput.value = '';
            loadPhantomPreset(phantomPresetSelect.value);
        });
    }
    if (phantomDensitySlider && phantomPresetSelect) {
        phantomDensitySlider.addEventListener('input', () => {
            if (phantomTargetSpinsInput) phantomTargetSpinsInput.value = '';
            const d = parseInt(phantomDensitySlider.value, 10);
            if (phantomDensityVal) phantomDensityVal.textContent = `${d}`;
        });
        phantomDensitySlider.addEventListener('change', () => {
            const d = parseInt(phantomDensitySlider.value, 10);
            loadPhantomPreset(phantomPresetSelect.value, d);
        });
    }
    document.querySelectorAll('.phantom-count-preset').forEach(btn => {
        btn.addEventListener('click', () => {
            const cnt = parseInt(btn.getAttribute('data-count'), 10);
            if (phantomTargetSpinsInput) phantomTargetSpinsInput.value = String(cnt);
            if (phantomPresetSelect) loadPhantomPreset(phantomPresetSelect.value, undefined, cnt);
        });
    });
    if (phantomTargetSpinsInput && phantomPresetSelect) {
        const applyCustomCount = () => {
            const raw = parseInt(phantomTargetSpinsInput.value, 10);
            if (Number.isFinite(raw) && raw > 0) {
                const clamped = Math.max(1, Math.min(5000000, raw));
                phantomTargetSpinsInput.value = String(clamped);
                loadPhantomPreset(phantomPresetSelect.value, undefined, clamped);
            }
        };
        phantomTargetSpinsInput.addEventListener('change', applyCustomCount);
        phantomTargetSpinsInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                applyCustomCount();
            }
        });
    }

    // Time Scrubber
    const timeScrubber = document.getElementById('timeScrubber');
    if (timeScrubber) {
        timeScrubber.addEventListener('input', () => {
            isAnimating = false;
            const playPauseBtn = document.getElementById('playPauseBtn');
            if (playPauseBtn) {
                playPauseBtn.innerHTML = '<i data-lucide="play" style="width:13px;height:13px;"></i> Animate';
                lucide.createIcons();
            }
            animationCurrentTimeMs = parseFloat(timeScrubber.value) || 0;
            updateSpinVisualsAtTime(animationCurrentTimeMs);
            updateTimeDisplay(animationCurrentTimeMs);
            updatePlotCursor(animationCurrentTimeMs, true);
        });
    }

    // Initialize accessible dropdown menus
    initTopMenus();

    // File -> Import Pulseq (.seq)
    const menuImportPulseq = document.getElementById('menuImportPulseq');
    if (menuImportPulseq) {
        menuImportPulseq.addEventListener('click', (e) => {
            e.preventDefault();
            closeAllMenus();
            const pulseqInput = document.getElementById('pulseqFileInput');
            if (pulseqInput) pulseqInput.click();
        });
    }

    // Pulseq File Input Loader
    const pulseqFileInput = document.getElementById('pulseqFileInput');
    if (pulseqFileInput) {
        pulseqFileInput.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) {
                readAndLoadPulseqFile(file);
            }
            e.target.value = '';
        });
    }

    // Pulseq Drop Zone
    const pulseqDropZone = document.getElementById('pulseqDropZone');
    if (pulseqDropZone) {
        pulseqDropZone.addEventListener('click', () => {
            const pulseqInput = document.getElementById('pulseqFileInput');
            if (pulseqInput) pulseqInput.click();
        });

        pulseqDropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            pulseqDropZone.style.borderColor = '#38bdf8';
            pulseqDropZone.style.background = 'rgba(56, 189, 248, 0.12)';
        });

        pulseqDropZone.addEventListener('dragleave', () => {
            pulseqDropZone.style.borderColor = 'rgba(56, 189, 248, 0.35)';
            pulseqDropZone.style.background = 'rgba(56, 189, 248, 0.04)';
        });

        pulseqDropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            pulseqDropZone.style.borderColor = 'rgba(56, 189, 248, 0.35)';
            pulseqDropZone.style.background = 'rgba(56, 189, 248, 0.04)';
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                readAndLoadPulseqFile(e.dataTransfer.files[0]);
            }
        });
    }

    // Pulseq Preset Selector
    const pulseqPresetSelect = document.getElementById('pulseqPresetSelect');
    if (pulseqPresetSelect) {
        pulseqPresetSelect.addEventListener('change', (e) => {
            loadPulseqPreset(e.target.value);
        });
    }

    // Pulseq Gradient Scale Slider
    const pulseqGradSlider = document.getElementById('pulseqGradScaleSlider');
    const pulseqGradVal = document.getElementById('pulseqGradScaleVal');
    if (pulseqGradSlider && pulseqGradVal) {
        pulseqGradSlider.addEventListener('input', (e) => {
            pulseqGradScale = parseFloat(e.target.value) || 1.0;
            pulseqGradVal.innerText = pulseqGradScale.toFixed(1) + 'x';
            runSimulation();
        });
    }

    const computeBackendSelect = document.getElementById('computeBackendSelect');
    if (computeBackendSelect) {
        computeBackendSelect.addEventListener('change', () => runSimulation());
    }
    const acqModeSelect = document.getElementById('acqModeSelect');
    if (acqModeSelect) {
        acqModeSelect.addEventListener('change', () => runImagingPipeline());
    }

    // Top Dropdown Menu Listeners
    // File -> Save Experiment
    document.getElementById('menuSaveExp').addEventListener('click', (e) => {
        e.preventDefault();
        closeAllMenus();
        saveExperiment();
    });

    // File -> Load Experiment
    document.getElementById('menuLoadExp').addEventListener('click', (e) => {
        e.preventDefault();
        closeAllMenus();
        document.getElementById('experimentFileInput').click();
    });

    // Hidden Input loader
    document.getElementById('experimentFileInput').addEventListener('change', (e) => {
        loadExperiment(e);
    });

    // Settings -> Interface Configuration
    const syncInterfaceDialogUI = () => {
        const sRad = document.getElementById('sphereRadiusSlider');
        const sRadVal = document.getElementById('sphereRadiusVal');
        if (sRad) sRad.value = interfaceConfig.sphereRadius;
        if (sRadVal) sRadVal.innerText = Number(interfaceConfig.sphereRadius).toFixed(2);

        const aScale = document.getElementById('arrowScaleSlider');
        const aScaleVal = document.getElementById('arrowScaleVal');
        if (aScale) aScale.value = interfaceConfig.arrowScale;
        if (aScaleVal) aScaleVal.innerText = Number(interfaceConfig.arrowScale).toFixed(2);

        const m3d = document.getElementById('max3dSpinsInput');
        if (m3d) m3d.value = String(interfaceConfig.max3dSpins);
        const m3dWarn = document.getElementById('max3dWarning');
        if (m3dWarn) m3dWarn.style.display = interfaceConfig.max3dSpins > 5000 ? 'block' : 'none';

        const setChk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };
        setChk('cfgShowAxes', interfaceConfig.showAxes);
        setChk('cfgShowGrid', interfaceConfig.showGrid);
        setChk('cfgShowAdc', interfaceConfig.showAdc);
        setChk('cfgShowMz', interfaceConfig.showMz);
        setChk('cfgShowPlotGrid', interfaceConfig.showPlotGrid);
    };

    document.getElementById('menuInterfaceConfig').addEventListener('click', (e) => {
        e.preventDefault();
        closeAllMenus();
        syncInterfaceDialogUI();
        document.getElementById('interfaceDialog').showModal();
    });

    // Sphere size slider input
    document.getElementById('sphereRadiusSlider').addEventListener('input', (e) => {
        const rad = parseFloat(e.target.value);
        interfaceConfig.sphereRadius = rad;
        document.getElementById('sphereRadiusVal').innerText = rad.toFixed(2);
        saveInterfaceConfig();
        updateSphereRadius(rad);
    });

    const arrowScaleSlider = document.getElementById('arrowScaleSlider');
    if (arrowScaleSlider) {
        arrowScaleSlider.addEventListener('input', (e) => {
            const sc = parseFloat(e.target.value);
            interfaceConfig.arrowScale = sc;
            const valEl = document.getElementById('arrowScaleVal');
            if (valEl) valEl.innerText = sc.toFixed(2);
            saveInterfaceConfig();
            updateSpinVisualsAtTime(animationCurrentTimeMs);
        });
    }

    const applyMax3dSpins = (rawVal) => {
        const clamped = Math.max(100, Math.min(20000, parseInt(rawVal, 10) || 2500));
        interfaceConfig.max3dSpins = clamped;
        const m3dInput = document.getElementById('max3dSpinsInput');
        if (m3dInput) m3dInput.value = String(clamped);
        const m3dWarn = document.getElementById('max3dWarning');
        if (m3dWarn) m3dWarn.style.display = clamped > 5000 ? 'block' : 'none';
        saveInterfaceConfig();
        syncInstancedColorsAndLayout();
        updateSpinVisualsAtTime(animationCurrentTimeMs, true);
    };

    const max3dSpinsInput = document.getElementById('max3dSpinsInput');
    if (max3dSpinsInput) {
        max3dSpinsInput.addEventListener('input', (e) => {
            const raw = parseInt(e.target.value, 10);
            const m3dWarn = document.getElementById('max3dWarning');
            if (m3dWarn) m3dWarn.style.display = (Number.isFinite(raw) && raw > 5000) ? 'block' : 'none';
        });
        max3dSpinsInput.addEventListener('change', (e) => applyMax3dSpins(e.target.value));
    }
    document.querySelectorAll('.max3d-preset').forEach(btn => {
        btn.addEventListener('click', () => {
            applyMax3dSpins(btn.getAttribute('data-count'));
        });
    });

    const bindCfgToggle = (id, key, onChange) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            interfaceConfig[key] = el.checked;
            saveInterfaceConfig();
            onChange(el.checked);
        });
    };
    bindCfgToggle('cfgShowAxes', 'showAxes', (v) => { if (axesGroupRef) axesGroupRef.visible = v; });
    bindCfgToggle('cfgShowGrid', 'showGrid', (v) => { if (gridHelperRef) gridHelperRef.visible = v; });
    bindCfgToggle('cfgShowAdc', 'showAdc', () => updateChartData());
    bindCfgToggle('cfgShowMz', 'showMz', () => updateChartData());
    bindCfgToggle('cfgShowPlotGrid', 'showPlotGrid', () => updateChartData());

    const resetInterfaceCfgBtn = document.getElementById('resetInterfaceCfgBtn');
    if (resetInterfaceCfgBtn) {
        resetInterfaceCfgBtn.addEventListener('click', () => {
            interfaceConfig = { ...DEFAULT_INTERFACE_CONFIG };
            saveInterfaceConfig();
            syncInterfaceDialogUI();
            updateSphereRadius(interfaceConfig.sphereRadius);
            if (axesGroupRef) axesGroupRef.visible = interfaceConfig.showAxes;
            if (gridHelperRef) gridHelperRef.visible = interfaceConfig.showGrid;
            syncInstancedColorsAndLayout();
            updateSpinVisualsAtTime(animationCurrentTimeMs);
            updateChartData();
        });
    }

    // Help -> Quick Guide
    document.getElementById('menuQuickGuide').addEventListener('click', (e) => {
        e.preventDefault();
        closeAllMenus();
        document.getElementById('quickGuideDialog').showModal();
    });

    // Help -> About
    document.getElementById('menuAbout').addEventListener('click', (e) => {
        e.preventDefault();
        closeAllMenus();
        document.getElementById('aboutDialog').showModal();
    });

    // Playback Buttons
    const playPauseBtn = document.getElementById('playPauseBtn');
    playPauseBtn.addEventListener('click', () => {
        isAnimating = !isAnimating;
        if (isAnimating) {
            playPauseBtn.innerHTML = '<i data-lucide="pause"></i> Pause';
            lastFrameTime = performance.now();
        } else {
            playPauseBtn.innerHTML = '<i data-lucide="play"></i> Animate';
        }
        lucide.createIcons();
    });

    const resetBtn = document.getElementById('resetBtn');
    resetBtn.addEventListener('click', () => {
        animationCurrentTimeMs = 0.0;
        isAnimating = false;
        playPauseBtn.innerHTML = '<i data-lucide="play" style="width:13px;height:13px;"></i> Animate';
        lucide.createIcons();
        updateSpinVisualsAtTime(0);
        updateTimeDisplay(0);
        updatePlotCursor(0, true);
    });

    // Speed Control Buttons
    const speedBtns = document.querySelectorAll('.speed-btn');
    const customSpeedGroup = document.getElementById('customSpeedInputGroup');
    const customSpeedInput = document.getElementById('customSpeedInput');

    speedBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            speedBtns.forEach(b => {
                b.classList.remove('active');
                b.style.borderColor = 'var(--border-color)';
            });
            btn.classList.add('active');
            btn.style.borderColor = 'var(--accent-blue)';

            const speedVal = btn.dataset.speed;
            if (speedVal === 'custom') {
                customSpeedGroup.style.display = 'flex';
                let val = parseFloat(customSpeedInput.value) || 1.0;
                val = Math.max(0.01, Math.min(10.0, val));
                playbackSpeed = val;
            } else {
                customSpeedGroup.style.display = 'none';
                playbackSpeed = parseFloat(speedVal);
            }
        });
    });

    if (customSpeedInput) {
        ['input', 'change'].forEach(evtType => {
            customSpeedInput.addEventListener(evtType, () => {
                let val = parseFloat(customSpeedInput.value);
                if (!isNaN(val)) {
                    val = Math.max(0.01, Math.min(10.0, val));
                    playbackSpeed = val;
                }
            });
        });
    }

    // Add Default Spin
    document.getElementById('addDefaultSpinBtn').addEventListener('click', () => {
        // Find empty spot or random spot
        const randX = Math.round((Math.random() * 2.0 - 1.0) * 10.0) / 10.0;
        const newId = 'spin_' + Math.random().toString(36).substr(2, 9);
        const spin = {
            id: newId,
            x: randX,
            T1: 800,
            T2: 100,
            PD: 1.0,
            w: 0
        };
        addSpinState(spin, isochromats.length);
        updateSpinListTable();
        runSimulation();
    });

    // Clear all spins
    document.getElementById('clearSpinsBtn').addEventListener('click', () => {
        isochromats = [];
        spinVisuals = {};
        syncInstancedColorsAndLayout();
        updateSpinListTable();
        runSimulation();
    });

    // Dialog Buttons
    document.getElementById('cancelDialogBtn').addEventListener('click', () => {
        document.getElementById('spinDialog').close();
    });

    document.getElementById('deleteSpinBtn').addEventListener('click', () => {
        if (selectedSpinId) {
            removeSpinState(selectedSpinId);
            document.getElementById('spinDialog').close();
        }
    });

    document.getElementById('spinForm').addEventListener('submit', (e) => {
        e.preventDefault();
        const id = document.getElementById('spinIdInput').value;
        const posX = parseFloat(document.getElementById('spinXInput').value);
        const t1 = parseFloat(document.getElementById('spinT1Input').value);
        const t2 = parseFloat(document.getElementById('spinT2Input').value);
        const pd = parseFloat(document.getElementById('spinPdInput').value);
        const w = parseFloat(document.getElementById('spinWInput').value);

        if (id) {
            // Edit existing
            const spin = isochromats.find(iso => iso.id === id);
            if (spin) {
                spin.x = posX;
                spin.T1 = t1;
                spin.T2 = t2;
                spin.PD = pd;
                spin.w = w;
            }
        } else {
            // Create new
            const newId = 'spin_' + Math.random().toString(36).substr(2, 9);
            const spin = { id: newId, x: posX, T1: t1, T2: t2, PD: pd, w: w };
            addSpinState(spin, isochromats.length);
        }

        updateSpinListTable();
        runSimulation();
        document.getElementById('spinDialog').close();
    });

    // Scroll Zoom listeners for charts (scrolling mouse wheel adjusts simulation time dynamically)
    const handleZoomWheel = (e) => {
        e.preventDefault();
        
        // Step size scales with currentSimTime to feel smooth at both low and high ranges
        let step = Math.round((currentSimTime * 0.1) / 10) * 10;
        step = Math.max(10, step); // min step 10ms
        
        let newSimTime = currentSimTime;
        if (e.deltaY < 0) {
            // Scroll Up -> Zoom In -> Decrease simulation time
            newSimTime = Math.max(20, currentSimTime - step); // clamp min to 20ms
        } else {
            // Scroll Down -> Zoom Out -> Increase simulation time
            newSimTime = Math.min(2000, currentSimTime + step); // clamp max to 2000ms
        }
        
        if (newSimTime !== currentSimTime) {
            document.getElementById('simTimeInput').value = newSimTime;
            // Dispatch input event to trigger recalculation and update the chart axis
            document.getElementById('simTimeInput').dispatchEvent(new Event('input'));
        }
    };

    // Plotly handles interactive zoom natively on #signalPlot and #sequencePlot

    // Viewport controls button listeners (tilt and rotate the 3D plane)
    document.getElementById('btnOrbitLeft').addEventListener('click', (e) => {
        e.stopPropagation();
        rotateCamera(0.2, 0);
    });
    document.getElementById('btnOrbitRight').addEventListener('click', (e) => {
        e.stopPropagation();
        rotateCamera(-0.2, 0);
    });
    document.getElementById('btnOrbitUp').addEventListener('click', (e) => {
        e.stopPropagation();
        rotateCamera(0, -0.15);
    });
    document.getElementById('btnOrbitDown').addEventListener('click', (e) => {
        e.stopPropagation();
        rotateCamera(0, 0.15);
    });

    // Pan View Slider listener (translates view along placement axis)
    const panSlider = document.getElementById('panViewSlider');
    if (panSlider) {
        panSlider.addEventListener('input', (e) => {
            const targetX = parseFloat(e.target.value);
            panCameraToX(targetX);
        });
    }
}

// -------------------------------------------------------------
// 3D Canvas Pointer Tracking & Accessibility Event Handlers
// -------------------------------------------------------------
let pointerDownPos = { x: 0, y: 0 };
let pointerDownTime = 0;
let pointerDownButton = 0;

function onCanvasPointerDown(event) {
    pointerDownPos = { x: event.clientX, y: event.clientY };
    pointerDownTime = performance.now();
    pointerDownButton = event.button;

    const container = document.getElementById('threeCanvasContainer');
    if (container && container.style.cursor === 'grab') {
        container.style.cursor = 'grabbing';
    }
}

function onCanvasPointerUp(event) {
    const container = document.getElementById('threeCanvasContainer');
    if (container && container.style.cursor === 'grabbing') {
        container.style.cursor = 'grab';
    }

    // Measure movement distance to differentiate dragging/orbiting from intentional clicks
    const dist = Math.hypot(event.clientX - pointerDownPos.x, event.clientY - pointerDownPos.y);
    if (dist > 6) {
        // User was orbiting or panning the camera view; do not trigger click actions
        return;
    }

    if (pointerDownButton === 0) {
        // Left-click: strictly for editing existing spins, never creates new spin
        handleCanvasLeftClick(event);
    } else if (pointerDownButton === 2) {
        // Right-click: creates new spin on empty canvas / grid, or edits existing spin
        handleCanvasRightClick(event);
    }
}

function onCanvasContextMenu(event) {
    event.preventDefault(); // Suppress default browser right-click menu over 3D canvas
}

function onCanvasKeyDown(event) {
    switch (event.key) {
        case 'ArrowLeft':
            event.preventDefault();
            rotateCamera(0.15, 0);
            break;
        case 'ArrowRight':
            event.preventDefault();
            rotateCamera(-0.15, 0);
            break;
        case 'ArrowUp':
            event.preventDefault();
            rotateCamera(0, -0.12);
            break;
        case 'ArrowDown':
            event.preventDefault();
            rotateCamera(0, 0.12);
            break;
        case '+':
        case '=':
            event.preventDefault();
            if (camera && controls) {
                camera.position.multiplyScalar(0.92);
                controls.update();
            }
            break;
        case '-':
        case '_':
            event.preventDefault();
            if (camera && controls) {
                camera.position.multiplyScalar(1.08);
                controls.update();
            }
            break;
        case 'Enter':
        case 'Insert':
            event.preventDefault();
            openAddSpinDialog(0.0);
            break;
    }
}

// -------------------------------------------------------------
// Top Navigation Dropdown Menu Accessibility & Auto-Close
// -------------------------------------------------------------
function closeAllMenus() {
    document.querySelectorAll('.menu-item').forEach(item => {
        item.classList.remove('open');
        item.classList.add('closed');
        const trigger = item.querySelector('.menu-trigger');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
        setTimeout(() => item.classList.remove('closed'), 150);
    });
    if (document.activeElement && document.activeElement.closest('.dropdown-content')) {
        document.activeElement.blur();
    }
}

function initTopMenus() {
    const menuItems = document.querySelectorAll('.menu-item');

    menuItems.forEach(item => {
        const trigger = item.querySelector('.menu-trigger');
        if (!trigger) return;

        trigger.setAttribute('tabindex', '0');
        trigger.setAttribute('role', 'button');
        trigger.setAttribute('aria-haspopup', 'true');
        trigger.setAttribute('aria-expanded', 'false');

        const toggleMenu = (e) => {
            e.stopPropagation();
            const isOpen = item.classList.contains('open');
            closeAllMenus();
            if (!isOpen) {
                item.classList.add('open');
                trigger.setAttribute('aria-expanded', 'true');
            }
        };

        trigger.addEventListener('click', toggleMenu);
        trigger.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleMenu(e);
            }
        });
    });

    // Close menus whenever any link inside is clicked
    document.querySelectorAll('.dropdown-content a').forEach(link => {
        link.addEventListener('click', () => {
            closeAllMenus();
        });
    });

    // Close when clicking outside of any menu
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.menu-item')) {
            closeAllMenus();
        }
    });

    // Close on Escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeAllMenus();
        }
    });
}

// Change cursor to reflect actions (editing, placing, or rotating)
function onCanvasPointerMove(event) {
    const container = document.getElementById('threeCanvasContainer');
    if (!renderer || !camera || !container) return;
    
    const rect = renderer.domElement.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(x, y), camera);

    // 1. Check if hovering over an existing spin sphere (InstancedMesh)
    const intersects = instancedSpheres && instancedSpheres.count > 0
        ? raycaster.intersectObject(instancedSpheres)
        : [];

    if (intersects.length > 0) {
        container.style.cursor = 'pointer'; // indicates click to edit
        container.title = 'Left-click to edit or remove this isochromat';
        return;
    }

    // 2. Check if hovering over the spin placement area on the XZ plane (Y = 0)
    const planeY = new THREE.Plane(new THREE.Vector3(0, 1.0, 0), 0);
    const intersection = new THREE.Vector3();
    if (raycaster.ray.intersectPlane(planeY, intersection)) {
        if (Math.abs(intersection.z) < 2.5 && Math.abs(intersection.x) <= 5.5) {
            container.style.cursor = 'crosshair'; // indicates right-click to place
            container.title = 'Right-click to place a new isochromat at this position';
            return;
        }
    }

    container.style.cursor = 'grab'; // default dragging behavior
    container.title = 'Left-click & drag to rotate 3D view';
}

// Left click handler: inspect/edit existing isochromats (never creates spins)
function handleCanvasLeftClick(event) {
    if (!renderer || !camera) return;
    const rect = renderer.domElement.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(x, y), camera);

    const intersects = instancedSpheres && instancedSpheres.count > 0
        ? raycaster.intersectObject(instancedSpheres)
        : [];

    if (intersects.length > 0 && intersects[0].instanceId !== undefined && !isSoASpins(isochromats)) {
        const spinIdx = displayedSpinIndices[intersects[0].instanceId];
        const hitSpin = isochromats[spinIdx];
        if (hitSpin) {
            openEditSpinDialog(hitSpin);
        }
    }
}

// Right click handler: creates new isochromat on empty canvas / grid, or edits existing
function handleCanvasRightClick(event) {
    if (!renderer || !camera) return;
    const rect = renderer.domElement.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(x, y), camera);

    // 1. Raycast against existing spin spheres (InstancedMesh)
    const intersects = instancedSpheres && instancedSpheres.count > 0
        ? raycaster.intersectObject(instancedSpheres)
        : [];

    if (intersects.length > 0 && intersects[0].instanceId !== undefined && !isSoASpins(isochromats)) {
        const spinIdx = displayedSpinIndices[intersects[0].instanceId];
        const hitSpin = isochromats[spinIdx];
        if (hitSpin) {
            openEditSpinDialog(hitSpin);
            return;
        }
    }

    // 2. Project onto XZ vertical plane (Y = 0) to add spin on right-click
    const planeY = new THREE.Plane(new THREE.Vector3(0, 1.0, 0), 0);
    const intersection = new THREE.Vector3();
    if (raycaster.ray.intersectPlane(planeY, intersection)) {
        if (Math.abs(intersection.z) < 2.5 && Math.abs(intersection.x) <= 5.5) {
            const xNorm = Math.max(-1.0, Math.min(1.0, intersection.x / 5.0));
            const roundedX = Math.round(xNorm * 10) / 10;
            openAddSpinDialog(roundedX);
        }
    }
}

// Open modal to add spin
function openAddSpinDialog(posX) {
    selectedSpinId = null;
    document.getElementById('dialogTitle').innerText = 'Add Isochromat';
    document.getElementById('spinIdInput').value = '';
    document.getElementById('spinXInput').value = posX;
    document.getElementById('spinT1Input').value = 600;
    document.getElementById('spinT2Input').value = 80;
    document.getElementById('spinPdInput').value = 1.0;
    document.getElementById('spinWInput').value = 0.0;
    
    document.getElementById('deleteSpinBtn').style.display = 'none';
    const dialog = document.getElementById('spinDialog');
    dialog.showModal();
    setTimeout(() => {
        const input = document.getElementById('spinXInput');
        if (input) {
            input.focus();
            input.select();
        }
    }, 50);
}

// Open modal to edit existing spin
function openEditSpinDialog(spin) {
    selectedSpinId = spin.id;
    document.getElementById('dialogTitle').innerText = 'Edit Isochromat';
    document.getElementById('spinIdInput').value = spin.id;
    document.getElementById('spinXInput').value = spin.x;
    document.getElementById('spinT1Input').value = spin.T1;
    document.getElementById('spinT2Input').value = spin.T2;
    document.getElementById('spinPdInput').value = spin.PD;
    document.getElementById('spinWInput').value = spin.w;

    document.getElementById('deleteSpinBtn').style.display = 'block';
    const dialog = document.getElementById('spinDialog');
    dialog.showModal();
    setTimeout(() => {
        const input = document.getElementById('spinT1Input');
        if (input) {
            input.focus();
            input.select();
        }
    }, 50);
}

// Update grouped spin list in the Phantoms & Spins tab
function updateSpinListTable() {
    const container = document.getElementById('spinGroupsContainer');
    const badge = document.getElementById('spinCountBadge');
    const totalCount = getSpinCount(isochromats);
    if (badge) {
        badge.textContent = totalCount >= 1000000
            ? `${(totalCount / 1000000).toFixed(2)}M`
            : totalCount.toLocaleString();
    }
    if (!container) return;
    container.innerHTML = '';

    if (totalCount === 0) {
        container.innerHTML = '<div style="text-align:center;color:var(--text-muted);font-size:0.76rem;padding:1rem;">No active spins. Load a phantom preset or click "+ Add".</div>';
        return;
    }

    if (isSoASpins(isochromats)) {
        const metaList = isochromats.groupMeta || [];
        metaList.forEach((gm, gId) => {
            const details = document.createElement('details');
            details.className = 'spin-group-card';
            if (metaList.length <= 2) details.open = true;

            const summary = document.createElement('summary');
            summary.className = 'spin-group-summary';
            summary.innerHTML = `
                <span style="display:flex;align-items:center;gap:0.4rem;">
                    <span class="spin-color-dot" style="background-color:${gm.color};"></span>
                    <span>${gm.name}</span>
                    <span class="spin-group-meta">(${gm.count.toLocaleString()})</span>
                </span>
                <span class="spin-group-meta">T1:${gm.T1} T2:${gm.T2}</span>
            `;
            details.appendChild(summary);

            const ctrlRow = document.createElement('div');
            ctrlRow.className = 'spin-group-controls';
            ctrlRow.innerHTML = `
                <label>T1 <input type="number" class="grp-t1" value="${gm.T1}" min="10" step="10"></label>
                <label>T2 <input type="number" class="grp-t2" value="${gm.T2}" min="5" step="5"></label>
                <label style="margin-left:auto;display:flex;align-items:center;gap:3px;cursor:pointer;">
                    <input type="checkbox" class="grp-vis" ${gm.visible !== false ? 'checked' : ''}> 3D
                </label>
            `;
            const t1In = ctrlRow.querySelector('.grp-t1');
            const t2In = ctrlRow.querySelector('.grp-t2');
            const visIn = ctrlRow.querySelector('.grp-vis');

            t1In.addEventListener('change', () => {
                const v = Math.max(1, parseFloat(t1In.value) || gm.T1);
                gm.T1 = v;
                for (let i = 0; i < totalCount; i++) {
                    if (isochromats.groupIdx[i] === gId) isochromats.T1[i] = v;
                }
                runSimulation();
            });
            t2In.addEventListener('change', () => {
                const v = Math.max(1, parseFloat(t2In.value) || gm.T2);
                gm.T2 = v;
                for (let i = 0; i < totalCount; i++) {
                    if (isochromats.groupIdx[i] === gId) isochromats.T2[i] = v;
                }
                runSimulation();
            });
            visIn.addEventListener('change', () => {
                gm.visible = visIn.checked;
                syncInstancedColorsAndLayout();
                updateSpinVisualsAtTime(animationCurrentTimeMs, true);
            });
            details.appendChild(ctrlRow);
            container.appendChild(details);
        });
        if (typeof lucide !== 'undefined') lucide.createIcons();
        return;
    }

    // Group spins by tissue / group name
    const groups = new Map();
    isochromats.forEach(spin => {
        const gName = spin.group || 'Custom Spins';
        if (!groups.has(gName)) groups.set(gName, []);
        groups.get(gName).push(spin);
    });

    groups.forEach((spins, gName) => {
        const first = spins[0];
        const color = (spinVisuals[first.id] && spinVisuals[first.id].color) || first.color || '#3b82f6';
        const details = document.createElement('details');
        details.className = 'spin-group-card';
        if (groups.size <= 2) details.open = true;

        const summary = document.createElement('summary');
        summary.className = 'spin-group-summary';
        summary.innerHTML = `
            <span style="display:flex;align-items:center;gap:0.4rem;">
                <span class="spin-color-dot" style="background-color:${color};"></span>
                <span>${gName}</span>
                <span class="spin-group-meta">(${spins.length})</span>
            </span>
            <span class="spin-group-meta">T1:${first.T1} T2:${first.T2}</span>
        `;
        details.appendChild(summary);

        // Group batch edit controls (T1, T2, Visibility)
        const ctrlRow = document.createElement('div');
        ctrlRow.className = 'spin-group-controls';
        ctrlRow.innerHTML = `
            <label>T1 <input type="number" class="grp-t1" value="${first.T1}" min="10" step="10"></label>
            <label>T2 <input type="number" class="grp-t2" value="${first.T2}" min="5" step="5"></label>
            <label style="margin-left:auto;display:flex;align-items:center;gap:3px;cursor:pointer;">
                <input type="checkbox" class="grp-vis" checked> 3D
            </label>
        `;
        const t1In = ctrlRow.querySelector('.grp-t1');
        const t2In = ctrlRow.querySelector('.grp-t2');
        const visIn = ctrlRow.querySelector('.grp-vis');

        t1In.addEventListener('change', () => {
            const v = Math.max(1, parseFloat(t1In.value) || first.T1);
            spins.forEach(s => { s.T1 = v; });
            runSimulation();
        });
        t2In.addEventListener('change', () => {
            const v = Math.max(1, parseFloat(t2In.value) || first.T2);
            spins.forEach(s => { s.T2 = v; });
            runSimulation();
        });
        visIn.addEventListener('change', () => {
            spins.forEach(s => {
                s.visible = visIn.checked;
                if (spinVisuals[s.id]) spinVisuals[s.id].visible = visIn.checked;
            });
            syncInstancedColorsAndLayout();
            updateSpinVisualsAtTime(animationCurrentTimeMs, true);
        });
        details.appendChild(ctrlRow);

        // Compact table of spins in this group (cap display if large, click to edit)
        const table = document.createElement('table');
        table.className = 'spin-table';
        table.innerHTML = '<thead><tr><th>Pos (x,y)</th><th>T1</th><th>T2</th><th>w</th><th></th></tr></thead><tbody></tbody>';
        const tbody = table.querySelector('tbody');
        spins.slice(0, 12).forEach(spin => {
            const tr = document.createElement('tr');
            tr.style.cursor = 'pointer';
            tr.innerHTML = `
                <td style="font-family:var(--font-mono);">${spin.x.toFixed(1)},${(spin.y || 0).toFixed(1)}</td>
                <td>${spin.T1}</td>
                <td>${spin.T2}</td>
                <td>${spin.w}</td>
                <td style="text-align:right;">
                    <button class="btn btn-danger" style="padding:0.1rem 0.28rem;font-size:0.62rem;" onclick="event.stopPropagation(); removeSpinState('${spin.id}')">×</button>
                </td>
            `;
            tr.addEventListener('click', () => openEditSpinDialog(spin));
            tbody.appendChild(tr);
        });
        if (spins.length > 12) {
            const moreTr = document.createElement('tr');
            moreTr.innerHTML = `<td colspan="5" style="text-align:center;color:var(--text-muted);font-size:0.68rem;">+ ${spins.length - 12} more spins in ${gName}</td>`;
            tbody.appendChild(moreTr);
        }
        details.appendChild(table);
        container.appendChild(details);
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

// Monotonic run counter to prevent out-of-order async GPU completions overwriting newer results
let _simRunSeq = 0;

function updatePreparationControlsUI() {
    const prepType = document.getElementById('prepTypeSelect')?.value || 'none';
    const dummyGrp = document.getElementById('prepDummyGroup');
    const tiGrp = document.getElementById('prepTiGroup');
    const tsGrp = document.getElementById('prepTsGroup');
    const t2Grp = document.getElementById('prepT2Group');
    if (dummyGrp) dummyGrp.style.display = (prepType === 'steady_state' || prepType === 'alpha_half' || prepType === 'linear_ramp') ? 'block' : 'none';
    if (tiGrp) tiGrp.style.display = (prepType === 'inversion_recovery') ? 'flex' : 'none';
    if (tsGrp) tsGrp.style.display = (prepType === 'saturation_recovery') ? 'flex' : 'none';
    if (t2Grp) t2Grp.style.display = (prepType === 't2_prep') ? 'flex' : 'none';
}

function getPreparationConfig() {
    const type = document.getElementById('prepTypeSelect')?.value || 'none';
    return {
        type,
        numDummyTRs: parseInt(document.getElementById('prepDummyTrsInput')?.value || '30', 10),
        rfSpoiling: Boolean(document.getElementById('prepRfSpoilingCheckbox')?.checked),
        tiMs: parseFloat(document.getElementById('prepTiInput')?.value || '500'),
        tsMs: parseFloat(document.getElementById('prepTsInput')?.value || '300'),
        t2PrepDurationMs: parseFloat(document.getElementById('prepT2DurInput')?.value || '60')
    };
}

// Run the Bloch equations simulator
async function runSimulation() {
    const runSeq = ++_simRunSeq;
    const frame = document.getElementById('frameSelect').value;
    const scenario = document.getElementById('scenarioSelect').value;
    const backendMode = document.getElementById('computeBackendSelect')?.value || 'auto';

    // Read parameters
    const flipAngle = parseFloat(document.getElementById('flipAngleInput').value) || 90;
    const TE = parseFloat(document.getElementById('teInput').value) || 60;
    const TR = parseFloat(document.getElementById('trInput').value) || 250;

    // Simulation time is read from global input for all scenarios
    currentSimTime = parseFloat(document.getElementById('simTimeInput').value) || 300;

    // Run simulation with explicit timing validation (no silent TE clamping)
    const spinCount = getSpinCount(isochromats);
    const baseDt = spinCount > 50000 ? 1.0 : (spinCount > 90 ? 0.5 : 0.2);
    const dt = Math.max(baseDt, currentSimTime / 2500);
    const simParams = {
        flipAngle,
        TE,
        TR,
        preDelayMs: 5.0,
        rampTimeMs: 0.8,
        pulseqSequence: scenario === 'PULSEQ' ? activePulseqSequence : null,
        gradScale: pulseqGradScale,
        adaptive: scenario === 'PULSEQ',
        precision: backendMode === 'cpu-f64' ? 'f64' : (backendMode === 'gpu-f32' ? 'f32' : 'f64')
    };

    const prepConfig = getPreparationConfig();
    const prepBadgeEl = document.getElementById('prepStatusBadge');
    let activePrepResult = null;
    if (prepConfig.type !== 'none' && typeof MRIPreparation !== 'undefined') {
        activePrepResult = MRIPreparation.prepare(isochromats, {
            ...prepConfig,
            dtMs: Math.max(dt, 0.5),
            precision: simParams.precision,
            recordTimeline: true
        }, {
            scenario,
            frameType: frame,
            flipAngle,
            TE,
            TR,
            rampTimeMs: simParams.rampTimeMs,
            pulseqSequence: simParams.pulseqSequence,
            gradScale: simParams.gradScale
        });
        simParams.initialMagnetization = activePrepResult.initialMagnetization;
        if (prepConfig.rfSpoiling && (prepConfig.type === 'steady_state' || prepConfig.type === 'alpha_half' || prepConfig.type === 'linear_ramp')) {
            simParams.rfSpoiling = true;
            simParams.rfSpoilTrOffset = activePrepResult.rfSpoilTrOffset || 0;
        }
        if (prepBadgeEl) {
            if (activePrepResult.numDummyTRs > 0) {
                prepBadgeEl.innerText = `${activePrepResult.numDummyTRs} TRs (${Math.round(activePrepResult.prepDurationMs)} ms)`;
            } else {
                prepBadgeEl.innerText = `Prepared (${Math.round(activePrepResult.prepDurationMs)} ms)`;
            }
        }
    } else if (prepBadgeEl) {
        prepBadgeEl.innerText = 'M₀ Equilibrium';
    }

    const simulator = new BlochSimulator(
        isochromats,
        currentSimTime,
        dt,
        frame,
        scenario,
        simParams
    );

    // Explicit timing validation surfaced directly to the UI
    const warningEl = document.getElementById('parameterWarning');
    const warningTextEl = document.getElementById('parameterWarningText');
    if (warningEl && warningTextEl) {
        const validation = simulator.validateSequenceTiming();
        const msgs = [...validation.errors, ...validation.warnings];
        if (msgs.length > 0) {
            warningTextEl.innerText = msgs[0];
            warningEl.style.display = 'flex';
        } else {
            warningEl.style.display = 'none';
        }
    }

    const useGpu = typeof BlochSimulatorGPU !== 'undefined' && (
        backendMode === 'gpu-f32' ||
        (backendMode === 'auto' && spinCount > 5000)
    );

    if (useGpu) {
        const gpuRes = await BlochSimulatorGPU.run(
            isochromats,
            currentSimTime,
            dt,
            frame,
            scenario,
            { ...simParams, precision: 'f32', forceCpu: false }
        );
        if (runSeq !== _simRunSeq) return; // stale async completion
        simResults = gpuRes;
    } else {
        simResults = simulator.run();
    }
    if (activePrepResult) {
        simResults.preparation = activePrepResult;
    }

    // Ensure 3D displayed isochromats always animate according to sequence dynamics,
    // even when full-ensemble spinHistory is omitted (N > 5000 or WebGPU path).
    if ((!simResults.spinHistory || simResults.spinHistory.length === 0) && displayedSpinIndices.length > 0) {
        const visN = displayedSpinIndices.length;
        const soa = isSoASpins(isochromats);
        const subX = new Float32Array(visN);
        const subY = new Float32Array(visN);
        const subZ = new Float32Array(visN);
        const subT1 = new Float32Array(visN);
        const subT2 = new Float32Array(visN);
        const subPD = new Float32Array(visN);
        const subW = new Float32Array(visN);
        for (let k = 0; k < visN; k++) {
            const i = displayedSpinIndices[k];
            if (soa) {
                subX[k] = isochromats.x[i];
                subY[k] = isochromats.y ? isochromats.y[i] : 0;
                subZ[k] = isochromats.z ? isochromats.z[i] : 0;
                subT1[k] = isochromats.T1[i];
                subT2[k] = isochromats.T2[i];
                subPD[k] = isochromats.PD[i];
                subW[k] = isochromats.w[i];
            } else {
                const s = isochromats[i];
                subX[k] = s.x;
                subY[k] = s.y || 0;
                subZ[k] = s.z || 0;
                subT1[k] = s.T1;
                subT2[k] = s.T2;
                subPD[k] = s.PD;
                subW[k] = s.w || 0;
            }
        }
        const dispDt = Math.max(dt, currentSimTime / 240);
        let dispInitMag = undefined;
        if (simParams.initialMagnetization) {
            const dMx = new Float32Array(visN);
            const dMy = new Float32Array(visN);
            const dMz = new Float32Array(visN);
            for (let k = 0; k < visN; k++) {
                const i = displayedSpinIndices[k];
                dMx[k] = simParams.initialMagnetization.Mx[i];
                dMy[k] = simParams.initialMagnetization.My[i];
                dMz[k] = simParams.initialMagnetization.Mz[i];
            }
            dispInitMag = { Mx: dMx, My: dMy, Mz: dMz };
        }
        const dispSim = new BlochSimulator(
            { count: visN, x: subX, y: subY, z: subZ, T1: subT1, T2: subT2, PD: subPD, w: subW, isSoA: true },
            currentSimTime,
            dispDt,
            frame,
            scenario,
            { ...simParams, initialMagnetization: dispInitMag, recordHistory: true, precision: 'f32' }
        );
        const dispRes = dispSim.run();
        simResults.displayHistory = dispRes.spinHistory;
        simResults.displayDt = (dispRes.timeSteps.length > 1)
            ? (dispRes.timeSteps[1] - dispRes.timeSteps[0])
            : dispDt;
    }
    _lastRenderedStepKey = '';

    // Update scrubber range
    const scrubber = document.getElementById('timeScrubber');
    if (scrubber) {
        scrubber.max = currentSimTime;
        scrubber.value = 0;
    }

    // Reset animation state
    animationCurrentTimeMs = 0.0;
    
    // Update MRIPlots representation
    updateChartData();
    updateSpinVisualsAtTime(0);
    updateTimeDisplay(0);
    if (document.getElementById('tabImaging')?.classList.contains('active')) {
        runImagingPipeline();
    }
}

// Run modular 2D pipeline: MRIAcquisition -> MRINoise -> MRIReconstruction -> MRIPlots
function runImagingPipeline() {
    if (!mriPlotter || typeof MRIAcquisition === 'undefined' || typeof MRIReconstruction === 'undefined') return;
    const kEl = document.getElementById('reconKspacePlot');
    const imgEl = document.getElementById('reconImagePlot');
    if (!kEl || !imgEl) return;

    const matrixSize = parseInt(document.getElementById('acqMatrixSelect')?.value || '32', 10);
    const noisePct = parseFloat(document.getElementById('acqNoiseSlider')?.value || '0');
    const apodize = Boolean(document.getElementById('reconApodizeCheck')?.checked);
    const acqMode = document.getElementById('acqModeSelect')?.value || 'analytical';
    const scenario = document.getElementById('scenarioSelect')?.value || 'SE';
    const TE = parseFloat(document.getElementById('teInput')?.value || '60');
    const TR = parseFloat(document.getElementById('trInput')?.value || '200');
    const flipAngle = parseFloat(document.getElementById('flipAngleInput')?.value || '90');

    const warnBox = document.getElementById('imagingSeqWarning');
    const warnText = document.getElementById('imagingSeqWarningText');
    const metaEl = document.getElementById('reconMetaText');

    const requiredFullSeqMs = getFullSequenceDurationMs();
    if (!isImagingCapableSequence() || currentSimTime + 1e-6 < requiredFullSeqMs) {
        const coveredTRs = TR > 0 ? Math.floor(currentSimTime / TR) : 0;
        if (warnBox && warnText) {
            warnText.textContent = `Full sequence simulation required for ${matrixSize}×${matrixSize} imaging: Sim Time (${currentSimTime.toFixed(0)} ms, ${coveredTRs}/${matrixSize} TRs) < ${requiredFullSeqMs.toFixed(0)} ms. Switch to "All TRs (Full Sequence)" to reconstruct a whole image.`;
            warnBox.style.display = 'flex';
        }
        if (metaEl) metaEl.textContent = `Incomplete sequence (${currentSimTime.toFixed(0)} / ${requiredFullSeqMs.toFixed(0)} ms) — image reconstruction disabled`;
        mriPlotter.purge(kEl);
        mriPlotter.purge(imgEl);
        return;
    }

    if (warnBox) warnBox.style.display = 'none';

    const noiseModel = typeof MRINoise !== 'undefined' ? new MRINoise(1337) : null;
    const acq = new MRIAcquisition(noiseModel);
    const recon = new MRIReconstruction();

    const acqOpts = {
        matrixSize,
        scenario,
        TE,
        TR,
        flipAngle,
        noiseLevel: noisePct / 100.0
    };
    const acqRes = acqMode === 'bloch-2d'
        ? acq.acquire2DBloch(isochromats, acqOpts)
        : acq.acquire2D(isochromats, acqOpts);
    const recRes = recon.reconstruct2D(acqRes.kspaceRe, acqRes.kspaceIm, { apodize });

    mriPlotter.plot_kspace(kEl, { z: acqRes.kspaceLogMag }, {
        title: `k-Space (${matrixSize}×${matrixSize}, log|K|)`,
        margin: { l: 34, r: 8, t: 26, b: 28 }
    });
    mriPlotter.plot_image(imgEl, { z: recRes.imageMag }, {
        title: `Reconstructed Image (${scenario}, σ=${noisePct}%)`,
        margin: { l: 34, r: 8, t: 26, b: 28 }
    });
    if (typeof Plotly !== 'undefined' && Plotly.Plots && typeof Plotly.Plots.resize === 'function') {
        Plotly.Plots.resize(kEl);
        Plotly.Plots.resize(imgEl);
    }

    if (metaEl) {
        const engLabel = acqMode === 'bloch-2d' ? 'Bloch 2D' : 'Analytical';
        metaEl.textContent = `${getSpinCount(isochromats).toLocaleString()} spins → ${matrixSize}×${matrixSize} k-space | ${engLabel} | σ=${noisePct}% | ${apodize ? 'Hamming IFFT' : 'IFFT'}`;
    }
}

// Update MRIPlots (Plotly.js) datasets with simulation results
function updateChartData() {
    if (!simResults || !mriPlotter) return;

    const signalEl = document.getElementById('signalPlot');
    const seqEl = document.getElementById('sequencePlot');
    if (!signalEl || !seqEl) return;

    const tMs = [];
    const mag = [];
    const mz = [];
    const rf = [];
    const gx = [];
    const gy = [];
    const gz = [];
    const adcWindows = [];

    const prepData = simResults.preparation;
    const prepTl = (prepData && prepData.timeline && prepData.timeline.signals && prepData.timeline.signals.length > 0)
        ? prepData.timeline
        : null;
    const prepDur = prepTl ? (prepData.prepDurationMs || 0) : 0;

    const gradXArr = simResults.sequenceGradX || simResults.sequenceGrad || [];
    const gradYArr = simResults.sequenceGradY || [];
    const gradZArr = simResults.sequenceGradZ || [];
    const prepGradX = prepTl ? (prepTl.sequenceGradX || []) : [];
    const prepGradY = prepTl ? (prepTl.sequenceGradY || []) : [];
    const prepGradZ = prepTl ? (prepTl.sequenceGradZ || []) : [];

    const hasGy = gradYArr.some(v => Math.abs(v) > 1e-9) || prepGradY.some(v => Math.abs(v) > 1e-9);
    const hasGz = gradZArr.some(v => Math.abs(v) > 1e-9) || prepGradZ.some(v => Math.abs(v) > 1e-9);

    const maxRF = Math.max(
        ...simResults.sequenceRF,
        ...(prepTl ? prepTl.sequenceRF : [0]),
        1.0
    );
    const maxGrad = Math.max(
        ...gradXArr.map(Math.abs),
        ...prepGradX.map(Math.abs),
        ...(hasGy ? gradYArr.map(Math.abs) : [0]),
        ...(hasGy ? prepGradY.map(Math.abs) : [0]),
        ...(hasGz ? gradZArr.map(Math.abs) : [0]),
        ...(hasGz ? prepGradZ.map(Math.abs) : [0]),
        2 * Math.PI * 30.0
    );
    const stride = Math.max(1, Math.floor(simResults.signals.length / 550));

    let inAdc = false;
    let adcStart = 0;
    for (let i = 0; i < simResults.signals.length; i++) {
        const isA = simResults.sequenceADC && simResults.sequenceADC[i] > 0.5;
        if (isA && !inAdc) { inAdc = true; adcStart = simResults.signals[i].t; }
        else if (!isA && inAdc) { inAdc = false; adcWindows.push({ startMs: adcStart, endMs: simResults.signals[i].t }); }
    }
    if (inAdc) adcWindows.push({ startMs: adcStart, endMs: simResults.signals[simResults.signals.length - 1].t });

    if (prepTl && prepDur > 0) {
        const prepStride = Math.max(1, Math.floor(prepTl.signals.length / 450));
        for (let i = 0; i < prepTl.signals.length; i += prepStride) {
            const pt = prepTl.signals[i];
            tMs.push(pt.t - prepDur);
            mag.push(pt.Mxy);
            mz.push(pt.Mz);
            rf.push(prepTl.sequenceRF[i] / maxRF);
            gx.push((prepGradX[i] || 0) / maxGrad);
            gy.push((prepGradY[i] || 0) / maxGrad);
            gz.push((prepGradZ[i] || 0) / maxGrad);
        }
        const pLast = prepTl.signals.length - 1;
        tMs.push(prepTl.signals[pLast].t - prepDur);
        mag.push(prepTl.signals[pLast].Mxy);
        mz.push(prepTl.signals[pLast].Mz);
        rf.push(prepTl.sequenceRF[pLast] / maxRF);
        gx.push((prepGradX[pLast] || 0) / maxGrad);
        gy.push((prepGradY[pLast] || 0) / maxGrad);
        gz.push((prepGradZ[pLast] || 0) / maxGrad);
    }

    for (let i = 0; i < simResults.signals.length; i += stride) {
        const pt = simResults.signals[i];
        tMs.push(pt.t);
        mag.push(pt.Mxy);
        mz.push(pt.Mz);
        rf.push(simResults.sequenceRF[i] / maxRF);
        gx.push((gradXArr[i] || 0) / maxGrad);
        gy.push((gradYArr[i] || 0) / maxGrad);
        gz.push((gradZArr[i] || 0) / maxGrad);
    }

    const finalIdx = simResults.signals.length - 1;
    tMs.push(simResults.signals[finalIdx].t);
    mag.push(simResults.signals[finalIdx].Mxy);
    mz.push(simResults.signals[finalIdx].Mz);
    rf.push(simResults.sequenceRF[finalIdx] / maxRF);
    gx.push((gradXArr[finalIdx] || 0) / maxGrad);
    gy.push((gradYArr[finalIdx] || 0) / maxGrad);
    gz.push((gradZArr[finalIdx] || 0) / maxGrad);

    const xRange = [prepDur > 0 ? -prepDur : 0, currentSimTime];
    const prepWindow = prepDur > 0 ? { startMs: -prepDur, endMs: 0, label: 'Prep' } : null;
    const uiRev = `${document.getElementById('scenarioSelect')?.value || ''}_${prepData?.prepType || 'none'}_${prepDur}_${currentSimTime}_${document.getElementById('trInput')?.value || ''}_${interfaceConfig.showAdc}_${interfaceConfig.showMz}_${interfaceConfig.showPlotGrid}`;

    mriPlotter.plot_signal(signalEl, { tMs, mag, mz: interfaceConfig.showMz !== false ? mz : null }, {
        title: interfaceConfig.showMz !== false ? 'Magnetization Signal (|Mxy|, Mz)' : 'Magnetization Signal (|Mxy|)',
        xLabel: 'Time (ms)',
        yLabel: 'M / M₀',
        xRange,
        prepWindow,
        uirevision: uiRev,
        yRange: [-1.1, 1.1],
        currentTimeMs: animationCurrentTimeMs,
        showGrid: interfaceConfig.showPlotGrid !== false,
        margin: { l: 48, r: 16, t: 26, b: 24 }
    });

    mriPlotter.plot_seq(seqEl, {
        tMs,
        rf,
        gx,
        gy,
        gz,
        adcWindows
    }, {
        title: 'Pulse Sequence (RF |B₁|, Gx, Gy, Gz, ADC)',
        xLabel: 'Time (ms)',
        xRange,
        prepWindow,
        uirevision: uiRev,
        currentTimeMs: animationCurrentTimeMs,
        showAdc: interfaceConfig.showAdc !== false,
        showGrid: interfaceConfig.showPlotGrid !== false,
        margin: { l: 48, r: 16, t: 22, b: 40 }
    });

    // Sync X-axis zoom/pan bidirectionally between Signal and Sequence plots
    if (!signalEl._syncBound) {
        signalEl._syncBound = true;
        let syncing = false;
        const bindSync = (src, dst) => {
            src.on('plotly_relayout', (ev) => {
                if (syncing || !ev) return;
                if (ev['xaxis.range[0]'] !== undefined && ev['xaxis.range[1]'] !== undefined) {
                    syncing = true;
                    Plotly.relayout(dst, { 'xaxis.range': [ev['xaxis.range[0]'], ev['xaxis.range[1]']] })
                        .finally(() => { syncing = false; });
                } else if (ev['xaxis.autorange'] === true) {
                    syncing = true;
                    const pDur = (simResults?.preparation?.timeline && simResults.preparation.prepDurationMs) ? simResults.preparation.prepDurationMs : 0;
                    Plotly.relayout(dst, { 'xaxis.range': [pDur > 0 ? -pDur : 0, currentSimTime], 'xaxis.autorange': false })
                        .finally(() => { syncing = false; });
                }
            });
        };
        bindSync(signalEl, seqEl);
        bindSync(seqEl, signalEl);
    }
}

// Fast vertical time-cursor update using Plotly.relayout
function updatePlotCursor(timeMs, force = false) {
    const now = performance.now();
    if (!force && now - _lastCursorUpdate < 40) return;
    _lastCursorUpdate = now;

    if (typeof Plotly === 'undefined') return;
    const signalEl = document.getElementById('signalPlot');
    const seqEl = document.getElementById('sequencePlot');
    const cursorShape = {
        type: 'line', xref: 'x', yref: 'paper',
        x0: timeMs, x1: timeMs, y0: 0, y1: 1,
        line: { color: '#ec4899', width: 2, dash: 'dot' }
    };
    if (signalEl && signalEl.layout) {
        const sigBase = (signalEl.layout.shapes || []).filter(s => s.type === 'rect');
        Plotly.relayout(signalEl, { shapes: sigBase.concat([cursorShape]) });
    }
    if (seqEl && seqEl.layout) {
        const baseShapes = (seqEl.layout.shapes || []).filter(s => s.type === 'rect');
        Plotly.relayout(seqEl, { shapes: baseShapes.concat([cursorShape]) });
    }
}

// Animates the 3D arrows based on current time step using THREE.InstancedMesh (spheres cached statically)
function updateSpinVisualsAtTime(timeMs, force = false) {
    const visCount = displayedSpinIndices.length;
    if (!instancedShafts || visCount === 0) return;

    const hasDisplayHistory = Boolean(simResults && simResults.displayHistory && simResults.displayHistory.length > 0);
    const hasHistory = Boolean(simResults && simResults.spinHistory && simResults.spinHistory.length > 0);
    let stepStates = null;
    let useDisplayIdx = false;
    let stepIdx = -1;

    if (hasDisplayHistory) {
        const dtStep = simResults.displayDt || 1.0;
        stepIdx = Math.min(
            simResults.displayHistory.length - 1,
            Math.max(0, Math.floor(timeMs / dtStep))
        );
        stepStates = simResults.displayHistory[stepIdx];
        useDisplayIdx = true;
    } else if (hasHistory) {
        const dtStep = (simResults.timeSteps.length > 1)
            ? (simResults.timeSteps[1] - simResults.timeSteps[0])
            : 0.2;
        stepIdx = Math.min(
            simResults.spinHistory.length - 1,
            Math.max(0, Math.floor(timeMs / dtStep))
        );
        stepStates = simResults.spinHistory[stepIdx];
    }

    const arrowScaleMult = Number(interfaceConfig.arrowScale || 1.0);
    const stepKey = `${useDisplayIdx ? 'D' : 'H'}_${stepIdx}_${arrowScaleMult}_${baseArrowLength}`;
    if (!force && stepKey === _lastRenderedStepKey) return;
    _lastRenderedStepKey = stepKey;

    const headLen = 0.25;
    for (let vIdx = 0; vIdx < visCount; vIdx++) {
        if (!visVisible[vIdx]) {
            instancedShafts.setMatrixAt(vIdx, _zeroMat);
            instancedCones.setMatrixAt(vIdx, _zeroMat);
            continue;
        }

        const px = visPosX[vIdx];
        const py = visPosY[vIdx];
        const pz = visPosZ[vIdx];

        const stateKey = useDisplayIdx ? vIdx : displayedSpinIndices[vIdx];
        const M = (stepStates && stepStates[stateKey]) ? stepStates[stateKey] : null;
        const mx = M ? M[0] : 0;
        const my = M ? M[1] : 0;
        const mz = M ? M[2] : visPD[vIdx];
        const totalMag = Math.hypot(mx, my, mz);

        if (totalMag > 1e-6) {
            const invMag = 1.0 / totalMag;
            _instDir.set(mx * invMag, my * invMag, mz * invMag);
            _instQuat.setFromUnitVectors(_instUp, _instDir);

            const arrowLen = totalMag * baseArrowLength * arrowScaleMult;
            const shaftLen = Math.max(0.001, arrowLen - headLen * 0.8);

            // Shaft
            _instPos.set(px, py, pz);
            _instScale.set(1, shaftLen, 1);
            _instMat.compose(_instPos, _instQuat, _instScale);
            instancedShafts.setMatrixAt(vIdx, _instMat);

            // Cone tip positioned at end of arrow
            _instPos.set(
                px + _instDir.x * arrowLen,
                py + _instDir.y * arrowLen,
                pz + _instDir.z * arrowLen
            );
            _instScale.set(1, 1, 1);
            _instMat.compose(_instPos, _instQuat, _instScale);
            instancedCones.setMatrixAt(vIdx, _instMat);
        } else {
            instancedShafts.setMatrixAt(vIdx, _zeroMat);
            instancedCones.setMatrixAt(vIdx, _zeroMat);
        }
    }

    instancedShafts.instanceMatrix.needsUpdate = true;
    instancedCones.instanceMatrix.needsUpdate = true;
}

// Display current time in transport bar & sync scrubber
function updateTimeDisplay(timeMs) {
    const disp = document.getElementById('signalTimeDisplay');
    if (disp) disp.innerText = `t = ${timeMs.toFixed(1)} ms`;
    const scrubber = document.getElementById('timeScrubber');
    if (scrubber) scrubber.value = timeMs.toFixed(1);
}

// Main Playback Loop
function animateLoop(now) {
    requestAnimationFrame(animateLoop);

    // Update Controls (orbit camera physics)
    if (controls) {
        controls.update();
        const panSlider = document.getElementById('panViewSlider');
        if (panSlider) {
            panSlider.value = controls.target.x.toFixed(1);
        }
    }

    if (isAnimating && simResults) {
        const delta = now - lastFrameTime;
        lastFrameTime = now;

        const maxSimTime = currentSimTime;
        animationCurrentTimeMs += delta * playbackSpeed;

        if (animationCurrentTimeMs >= maxSimTime) {
            animationCurrentTimeMs = 0.0;
        }

        updateSpinVisualsAtTime(animationCurrentTimeMs);
        updateTimeDisplay(animationCurrentTimeMs);
        updatePlotCursor(animationCurrentTimeMs);
    } else {
        lastFrameTime = now;
    }

    // Render WebGL
    if (renderer && scene && camera) {
        renderer.render(scene, camera);
    }
}

// Run Physics Tests in the browser
function runPhysicsTests() {
    console.log("Running In-App Physics Verification Tests...");
    
    // Helper to update visual row state
    const setRowState = (rowId, status, message) => {
        const row = document.getElementById(rowId);
        if (!row) return;
        
        let iconHtml = '';
        if (status === 'passing') {
            iconHtml = '<i data-lucide="check-circle" style="width: 14px; height: 14px; color: #10b981;"></i>';
            row.style.color = '#10b981'; // emerald
        } else if (status === 'failing') {
            iconHtml = '<i data-lucide="x-circle" style="width: 14px; height: 14px; color: #ef4444;"></i>';
            row.style.color = '#ef4444'; // red
        } else {
            iconHtml = '<i data-lucide="circle-dashed" style="width: 14px; height: 14px; color: var(--text-muted);"></i>';
            row.style.color = 'var(--text-secondary)';
        }
        
        const titleText = row.innerText.split(':')[0];
        row.innerHTML = `${iconHtml} <span title="${message}">${titleText}: ${message}</span>`;
        lucide.createIcons();
    };

    // 1. FID Test
    try {
        const fidSpins = [{ id: 'test_fid', x: 0, T1: 800, T2: 100, PD: 1.0, w: 0 }];
        const sim = new BlochSimulator(fidSpins, 150, 0.2, 'rotating', 'FID', { flipAngle: 90 });
        const res = sim.run();
        
        const step2 = Math.round(2.0 / 0.2);
        const step102 = Math.round(102.0 / 0.2);
        
        const mxyInit = res.signals[step2].Mxy;
        const mxyDecay = res.signals[step102].Mxy;
        const expectedDecay = Math.exp(-100.0 / 100.0); // e^-1 = 0.3679
        
        const okExcitation = Math.abs(mxyInit - 1.0) < 0.05;
        const okDecay = Math.abs(mxyDecay - expectedDecay) < 0.05;
        
        if (okExcitation && okDecay) {
            setRowState('testFidRow', 'passing', 'PASSED (Excited to 98%+, decay fits e^-t/T2)');
        } else {
            setRowState('testFidRow', 'failing', `FAILED (Mxy init: ${mxyInit.toFixed(2)}, decay: ${mxyDecay.toFixed(2)}, expected decay: ${expectedDecay.toFixed(2)})`);
        }
    } catch (e) {
        setRowState('testFidRow', 'failing', 'ERROR: ' + e.message);
    }

    // 2. GRE Test
    try {
        const greSpins = [
            { id: 'test_gre_1', x: -1.0, T1: 1000, T2: 200, PD: 1.0, w: 0 },
            { id: 'test_gre_2', x: 1.0, T1: 1000, T2: 200, PD: 1.0, w: 0 }
        ];
        const sim = new BlochSimulator(greSpins, 80, 0.2, 'rotating', 'GRE', { TE: 40, TR: 100, flipAngle: 90 });
        const res = sim.run();
        
        const stepDephase = Math.round(11.0 / 0.2); // 11 ms
        const stepEcho = Math.round(40.0 / 0.2);    // TE = 40 ms
        
        const mxyDephase = res.signals[stepDephase].Mxy;
        const mxyEcho = res.signals[stepEcho].Mxy;
        
        const dephasedOk = mxyDephase < 0.20;
        const echoOk = mxyEcho > 0.79 && mxyEcho > mxyDephase;
        
        if (dephasedOk && echoOk) {
            setRowState('testGreRow', 'passing', `PASSED (Dephased to ${mxyDephase.toFixed(2)}, rephased to echo ${mxyEcho.toFixed(2)})`);
        } else {
            setRowState('testGreRow', 'failing', `FAILED (Dephase: ${mxyDephase.toFixed(2)}, Echo: ${mxyEcho.toFixed(2)})`);
        }
    } catch (e) {
        setRowState('testGreRow', 'failing', 'ERROR: ' + e.message);
    }

    // 3. SE Test
    try {
        const seSpins = [
            { id: 'test_se_1', x: 0, T1: 1000, T2: 200, PD: 1.0, w: -25.0 },
            { id: 'test_se_2', x: 0, T1: 1000, T2: 200, PD: 1.0, w: 25.0 }
        ];
        const sim = new BlochSimulator(seSpins, 100, 0.2, 'rotating', 'SE', { TE: 60, TR: 150 });
        const res = sim.run();
        
        const stepDephase = Math.round(12.0 / 0.2); // 12 ms
        const stepEcho = Math.round(60.0 / 0.2);    // TE = 60 ms
        
        const mxyDephase = res.signals[stepDephase].Mxy;
        const mxyEcho = res.signals[stepEcho].Mxy;
        
        const dephasedOk = mxyDephase < 0.25;
        const echoOk = mxyEcho > 0.72 && mxyEcho > mxyDephase;
        
        if (dephasedOk && echoOk) {
            setRowState('testSeRow', 'passing', `PASSED (Dephased to ${mxyDephase.toFixed(2)}, refocused to echo ${mxyEcho.toFixed(2)})`);
        } else {
            setRowState('testSeRow', 'failing', `FAILED (Dephase: ${mxyDephase.toFixed(2)}, Echo: ${mxyEcho.toFixed(2)})`);
        }
    } catch (e) {
        setRowState('testSeRow', 'failing', 'ERROR: ' + e.message);
    }

    // 4. Pulseq Import & Simulation Test
    try {
        if (typeof Pulseq !== 'undefined') {
            const sampleGreText = Pulseq.PulseqSequence.createSampleGRE(90, 40, 100);
            const pSeq = Pulseq.PulseqParser.parse(sampleGreText);
            const pSpins = [
                { id: 'test_p_1', x: -1.0, T1: 1000, T2: 200, PD: 1.0, w: 0 },
                { id: 'test_p_2', x: 1.0, T1: 1000, T2: 200, PD: 1.0, w: 0 }
            ];
            const pSim = new BlochSimulator(pSpins, 80, 0.2, 'rotating', 'PULSEQ', { pulseqSequence: pSeq });
            const pRes = pSim.run();

            const pStepDephase = Math.round(11.0 / 0.2); // 11 ms
            const pStepEcho = Math.round(40.0 / 0.2);    // TE = 40 ms

            const pMxyDephase = pRes.signals[pStepDephase].Mxy;
            const pMxyEcho = pRes.signals[pStepEcho].Mxy;

            const pDephasedOk = pMxyDephase < 0.20;
            const pEchoOk = pMxyEcho > 0.75 && pMxyEcho > pMxyDephase;

            if (pDephasedOk && pEchoOk) {
                setRowState('testPulseqRow', 'passing', `PASSED (Parsed v1.4, dephased to ${pMxyDephase.toFixed(2)}, rephased to ${pMxyEcho.toFixed(2)})`);
            } else {
                setRowState('testPulseqRow', 'failing', `FAILED (Dephase: ${pMxyDephase.toFixed(2)}, Echo: ${pMxyEcho.toFixed(2)})`);
            }
        }
    } catch (e) {
        setRowState('testPulseqRow', 'failing', 'ERROR: ' + e.message);
    }
}

// -------------------------------------------------------------
// Pulseq File Import & Sequence Management
// -------------------------------------------------------------
function readAndLoadPulseqFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
        try {
            const seqText = event.target.result;
            importPulseqText(seqText, file.name);
        } catch (err) {
            alert('Error loading Pulseq sequence: ' + err.message);
        }
    };
    reader.readAsText(file);
}

function importPulseqText(seqText, fileName = 'sequence.seq') {
    if (typeof Pulseq === 'undefined') {
        alert('Pulseq engine not loaded.');
        return;
    }

    try {
        const seq = Pulseq.PulseqParser.parse(seqText);
        activePulseqSequence = seq;
        activePulseqRawText = seqText;

        // Switch scenario to PULSEQ in UI
        const scenarioSelect = document.getElementById('scenarioSelect');
        if (scenarioSelect && scenarioSelect.value !== 'PULSEQ') {
            scenarioSelect.value = 'PULSEQ';
            scenarioSelect.dispatchEvent(new Event('change'));
        }

        // Update metadata card & Imaging tab availability
        updatePulseqSummary(seq, fileName);
        updateImagingTabAvailability();

        // Adjust simulation time to match sequence duration if sensible
        if (seq.totalDuration > 0) {
            const durMs = Math.ceil(seq.totalDuration * 1000.0);
            const simInput = document.getElementById('simTimeInput');
            if (simInput) {
                simInput.value = durMs;
                currentSimTime = durMs;
            }
        }

        // Run simulation immediately
        runSimulation();
        console.log(`Pulseq sequence "${seq.name}" (${fileName}) loaded and simulated successfully.`);
    } catch (err) {
        console.error('Pulseq parse error:', err);
        alert('Failed to parse Pulseq file: ' + err.message);
    }
}

function updatePulseqSummary(seq, fileName) {
    const summary = seq.getSummary();
    const versionBadge = document.getElementById('pulseqVersionBadge');
    if (versionBadge) versionBadge.innerText = 'v' + summary.version;

    const nameEl = document.getElementById('pulseqMetaName');
    if (nameEl) nameEl.innerText = seq.name || fileName;

    const durEl = document.getElementById('pulseqMetaDuration');
    if (durEl) durEl.innerText = summary.totalDurationMs.toFixed(1) + ' ms';

    const blkEl = document.getElementById('pulseqMetaBlocks');
    if (blkEl) {
        blkEl.innerText = `${summary.numBlocks} blk (${summary.numRfPulses} RF, ${summary.numGradients} G, ${summary.numAdcReadouts} ADC)`;
    }
}

function loadPulseqPreset(presetKey) {
    if (typeof Pulseq === 'undefined') return;

    let seqText = '';
    let fileName = `preset_${presetKey.toLowerCase()}.seq`;

    if (presetKey === 'FID') {
        seqText = Pulseq.PulseqSequence.createSampleFid(90, 200);
    } else if (presetKey === 'GRE') {
        seqText = Pulseq.PulseqSequence.createSampleGRE(90, 40, 100);
    } else if (presetKey === 'SE') {
        seqText = Pulseq.PulseqSequence.createSampleSE(60, 150);
    } else if (presetKey === 'SINC') {
        seqText = Pulseq.PulseqSequence.createSampleSinc(90, 150);
    }

    if (seqText) {
        importPulseqText(seqText, fileName);
    }
}

// Save experiment parameters and spins array to JSON
function saveExperiment() {
    const data = {
        isochromats: isochromats,
        scenario: document.getElementById('scenarioSelect').value,
        simTime: parseFloat(document.getElementById('simTimeInput').value) || 300,
        frame: document.getElementById('frameSelect').value,
        flipAngle: parseFloat(document.getElementById('flipAngleInput').value) || 90,
        TE: parseFloat(document.getElementById('teInput').value) || 60,
        TR: parseFloat(document.getElementById('trInput').value) || 250,
        sphereRadius: currentSphereRadius,
        pulseqSeqText: activePulseqRawText || '',
        pulseqGradScale: pulseqGradScale
    };

    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mri_experiment_${data.scenario.toLowerCase()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    console.log("Experiment configuration exported successfully.");
}

// Load experiment parameters and spins array from JSON
function loadExperiment(e) {
    const file = e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
        try {
            const data = JSON.parse(event.target.result);
            if (!data.isochromats) {
                throw new Error("Invalid experiment file format (missing spins array)");
            }

            // 1. Clear all existing spins
            clearAllSpins();

            // 2. Add loaded spins
            data.isochromats.forEach((spin, idx) => {
                addSpinState(spin, idx);
            });
            updateSpinListTable();

            // 3. Set parameters in UI
            if (data.scenario) document.getElementById('scenarioSelect').value = data.scenario;
            if (data.simTime) document.getElementById('simTimeInput').value = data.simTime;
            if (data.frame) document.getElementById('frameSelect').value = data.frame;
            if (data.flipAngle) document.getElementById('flipAngleInput').value = data.flipAngle;
            if (data.TE) document.getElementById('teInput').value = data.TE;
            if (data.TR) document.getElementById('trInput').value = data.TR;

            // Restore Pulseq sequence if present
            if (data.pulseqGradScale) {
                pulseqGradScale = data.pulseqGradScale;
                const scaleSlider = document.getElementById('pulseqGradScaleSlider');
                const scaleVal = document.getElementById('pulseqGradScaleVal');
                if (scaleSlider) scaleSlider.value = pulseqGradScale;
                if (scaleVal) scaleVal.innerText = pulseqGradScale.toFixed(1) + 'x';
            }
            if (data.scenario === 'PULSEQ' && data.pulseqSeqText && typeof Pulseq !== 'undefined') {
                try {
                    activePulseqSequence = Pulseq.PulseqParser.parse(data.pulseqSeqText);
                    activePulseqRawText = data.pulseqSeqText;
                    updatePulseqSummary(activePulseqSequence, 'saved_experiment.seq');
                } catch (e) {
                    console.warn('Could not restore saved Pulseq sequence:', e);
                }
            }

            // Trigger change event to update UI display toggles
            document.getElementById('scenarioSelect').dispatchEvent(new Event('change'));

            // 4. Update sphere radius
            if (data.sphereRadius) {
                currentSphereRadius = data.sphereRadius;
                updateSphereRadius(currentSphereRadius);
            }

            // 5. Run simulation
            runSimulation();
            
            console.log("Experiment configuration loaded successfully.");
        } catch (err) {
            alert("Error loading experiment: " + err.message);
        }
        
        // Reset input value to allow loading same file multiple times
        e.target.value = '';
    };
    reader.readAsText(file);
}

// Clear all spins helper
function clearAllSpins() {
    isochromats = [];
    spinVisuals = {};
    syncInstancedColorsAndLayout();
}

// Update the 3D sphere radius in real-time
function updateSphereRadius(radius) {
    currentSphereRadius = radius;
    syncSphereMatrices();
}

// Programmatic spherical rotation of camera relative to controls.target
function rotateCamera(deltaTheta, deltaPhi) {
    if (!controls || !camera) return;
    
    const offset = new THREE.Vector3().subVectors(camera.position, controls.target);
    const spherical = new THREE.Spherical().setFromVector3(offset);
    
    spherical.theta += deltaTheta;
    spherical.phi = Math.max(0.1, Math.min(Math.PI / 2 + 0.1, spherical.phi + deltaPhi)); // clamp polar angle to avoid going under grid
    
    offset.setFromSpherical(spherical);
    camera.position.copy(controls.target).add(offset);
    controls.update();
}

// Panning camera target and camera position together along X-axis
function panCameraToX(targetX) {
    if (!controls || !camera) return;
    
    const deltaX = targetX - controls.target.x;
    
    controls.target.x = targetX;
    camera.position.x += deltaX;
    
    controls.update();
}
