/**
 * MRIjs Widget Architecture:
 *   MRIjs <- AbstractWidgetInterpreter <- AbstractWidgetDescriptor <-> AbstractWidgetUI (HtmlWidgetUI)
 *
 * Supports abstract base classes, declarative descriptors, speed-controlled playback,
 * and pluggable engine interpreters rendered via MRIPlots (Plotly.js).
 */
(function (global) {
    'use strict';

    /**
     * Abstract Descriptor: declarative schema for an interactive workshop widget.
     */
    class AbstractWidgetDescriptor {
        constructor(spec) {
            if (!spec || !spec.id || !spec.engine) {
                throw new Error('WidgetDescriptor requires at least { id, engine }.');
            }
            this.id = spec.id;
            this.title = spec.title || spec.id;
            this.engine = spec.engine;
            this.controls = Array.isArray(spec.controls) ? spec.controls : [];
            this.views = Array.isArray(spec.views) ? spec.views : [];
            this.playback = Object.assign({
                enabled: false,
                speeds: [0.1, 0.25, 0.5, 1, 2],
                defaultSpeed: 1,
                autoplay: false
            }, spec.playback || {});
            this.meta = spec.meta || {};
        }

        getDefaultState() {
            const state = {};
            for (const c of this.controls) {
                if (c.type !== 'button' && c.key) {
                    state[c.key] = c.value;
                }
            }
            return state;
        }

        validateState(state) {
            const clean = Object.assign({}, this.getDefaultState(), state || {});
            for (const c of this.controls) {
                if (!c.key) continue;
                if (c.type === 'slider') {
                    let v = Number(clean[c.key]);
                    if (Number.isNaN(v)) v = Number(c.value);
                    if (c.min !== undefined) v = Math.max(c.min, v);
                    if (c.max !== undefined) v = Math.min(c.max, v);
                    clean[c.key] = v;
                } else if (c.type === 'checkbox') {
                    clean[c.key] = Boolean(clean[c.key]);
                }
            }
            return clean;
        }
    }

    /**
     * Concrete Descriptor class (extensible for domain-specific descriptors).
     */
    class WidgetDescriptor extends AbstractWidgetDescriptor {}

    /**
     * Abstract Interpreter: translates a WidgetDescriptor + state into MRIjs simulations
     * and normalized view payloads for MRIPlots.
     */
    class AbstractWidgetInterpreter {
        constructor() {
            if (new.target === AbstractWidgetInterpreter) {
                throw new TypeError('AbstractWidgetInterpreter cannot be instantiated directly.');
            }
        }

        /**
         * Runs or computes the full simulation/model for a given validated state.
         * @param {Object} state
         * @param {WidgetDescriptor} descriptor
         * @returns {Object} simResult { timeline?: Array, staticViews?: Object, readout?: string }
         */
        compute(state, descriptor) {
            throw new Error('Interpreter must implement compute(state, descriptor).');
        }

        /**
         * Extracts the renderable view map for a specific time index in the timeline.
         * @param {Object} simResult
         * @param {number} timeIndex
         * @param {Object} state
         * @returns {Object} { views: { [viewId]: { plotType, data, opts } }, readout?: string, currentTimeMs?: number }
         */
        getFrame(simResult, timeIndex, state) {
            return {
                views: simResult.staticViews || {},
                readout: simResult.readout || ''
            };
        }

        /**
         * Optional hook when a discrete action button (e.g. 'step_dt', 'pulse_90') is clicked.
         */
        handleAction(actionKey, state, currentTimeIndex) {
            return { statePatch: {}, nextTimeIndex: currentTimeIndex };
        }
    }

    /**
     * Registry for concrete interpreters by engine name.
     */
    class WidgetInterpreterRegistry {
        constructor() {
            this._map = new Map();
        }

        register(engineName, InterpreterClass) {
            if (!(InterpreterClass.prototype instanceof AbstractWidgetInterpreter)) {
                throw new TypeError(`${engineName} must extend AbstractWidgetInterpreter.`);
            }
            this._map.set(engineName, InterpreterClass);
        }

        create(engineName) {
            const Cls = this._map.get(engineName);
            if (!Cls) {
                throw new Error(`No interpreter registered for engine "${engineName}".`);
            }
            return new Cls();
        }

        has(engineName) {
            return this._map.has(engineName);
        }
    }

    /**
     * Abstract Widget UI: manages bidirectional binding with Descriptor,
     * playback speed loop, and dispatching view updates to AbstractPlotBackend.
     */
    class AbstractWidgetUI {
        constructor(plotBackend) {
            if (new.target === AbstractWidgetUI) {
                throw new TypeError('AbstractWidgetUI cannot be instantiated directly.');
            }
            if (!plotBackend) {
                throw new Error('WidgetUI requires a plotBackend (e.g. MRIPlots).');
            }
            this.plotBackend = plotBackend;
        }

        mount(containerEl, descriptor, interpreter) { throw new Error('Implement mount()'); }
        unmount() { throw new Error('Implement unmount()'); }
        setActive(isActive) { throw new Error('Implement setActive()'); }
    }

    /**
     * Concrete HTML/DOM implementation of WidgetUI for Reveal.js slides.
     */
    class HtmlWidgetUI extends AbstractWidgetUI {
        constructor(plotBackend) {
            super(plotBackend);
            this.container = null;
            this.descriptor = null;
            this.interpreter = null;
            this.state = {};
            this.simResult = null;
            this.timeIndex = 0;
            this.playing = false;
            this.speed = 1;
            this._rafId = null;
            this._lastTs = 0;
            this._accum = 0;
            this._viewEls = {};
            this._controlEls = {};
            this._readoutEl = null;
            this._progressEl = null;
            this._playBtn = null;
            this._isActive = false;
        }

        mount(containerEl, descriptor, interpreter) {
            this.container = containerEl;
            this.descriptor = descriptor;
            this.interpreter = interpreter;
            this.state = descriptor.getDefaultState();
            this.speed = descriptor.playback.defaultSpeed || 1;
            this.playing = false;
            this.timeIndex = 0;

            this._buildDOM();
            this._recomputeAndRender();
            return this;
        }

        unmount() {
            this.pause();
            for (const key of Object.keys(this._viewEls)) {
                this.plotBackend.purge(this._viewEls[key]);
            }
            if (this.container) this.container.innerHTML = '';
        }

        setActive(isActive) {
            this._isActive = isActive;
            if (!isActive) {
                this.pause();
            } else {
                // Trigger Plotly resize when slide becomes visible
                if (typeof global.Plotly !== 'undefined') {
                    for (const el of Object.values(this._viewEls)) {
                        try { global.Plotly.Plots.resize(el); } catch (_) {}
                    }
                }
                if (this.descriptor && this.descriptor.playback.enabled && this.descriptor.playback.autoplay) {
                    this.play();
                }
            }
        }

        _buildDOM() {
            this.container.innerHTML = '';
            this.container.classList.add('mri-widget-shell');

            // 1. Controls bar
            const ctrlBar = document.createElement('div');
            ctrlBar.className = 'mri-widget-controls';

            for (const c of this.descriptor.controls) {
                const item = document.createElement('div');
                item.className = `mri-ctrl-item mri-ctrl-${c.type}`;

                if (c.type === 'slider') {
                    const label = document.createElement('label');
                    const valSpan = document.createElement('span');
                    valSpan.className = 'mri-ctrl-val';
                    valSpan.textContent = `${this.state[c.key]}${c.unit ? ' ' + c.unit : ''}`;
                    label.textContent = c.label + ': ';
                    label.appendChild(valSpan);

                    const input = document.createElement('input');
                    input.type = 'range';
                    input.min = c.min;
                    input.max = c.max;
                    input.step = c.step || 1;
                    input.value = this.state[c.key];
                    input.addEventListener('input', () => {
                        const val = Number(input.value);
                        valSpan.textContent = `${val}${c.unit ? ' ' + c.unit : ''}`;
                        this.state = this.descriptor.validateState(Object.assign({}, this.state, { [c.key]: val }));
                        this._recomputeAndRender();
                    });

                    item.appendChild(label);
                    item.appendChild(input);
                    this._controlEls[c.key] = { input, valSpan, spec: c };
                } else if (c.type === 'checkbox') {
                    const label = document.createElement('label');
                    label.className = 'mri-checkbox-label';
                    const input = document.createElement('input');
                    input.type = 'checkbox';
                    input.checked = Boolean(this.state[c.key]);
                    input.addEventListener('change', () => {
                        this.state = this.descriptor.validateState(Object.assign({}, this.state, { [c.key]: input.checked }));
                        this._recomputeAndRender();
                    });
                    const span = document.createElement('span');
                    span.textContent = c.label;
                    label.appendChild(input);
                    label.appendChild(span);
                    item.appendChild(label);
                    this._controlEls[c.key] = { input, spec: c };
                } else if (c.type === 'select') {
                    const label = document.createElement('label');
                    label.textContent = c.label + ': ';
                    const select = document.createElement('select');
                    for (const opt of (c.options || [])) {
                        const o = document.createElement('option');
                        if (typeof opt === 'object') {
                            o.value = opt.value;
                            o.textContent = opt.label;
                        } else {
                            o.value = opt;
                            o.textContent = opt;
                        }
                        if (String(o.value) === String(this.state[c.key])) o.selected = true;
                        select.appendChild(o);
                    }
                    select.addEventListener('change', () => {
                        this.state = this.descriptor.validateState(Object.assign({}, this.state, { [c.key]: select.value }));
                        this._recomputeAndRender();
                    });
                    item.appendChild(label);
                    item.appendChild(select);
                    this._controlEls[c.key] = { select, spec: c };
                } else if (c.type === 'button') {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'mri-action-btn';
                    btn.textContent = c.label;
                    btn.addEventListener('click', () => {
                        const res = this.interpreter.handleAction(c.action, this.state, this.timeIndex);
                        if (res && res.statePatch) {
                            this.state = this.descriptor.validateState(Object.assign({}, this.state, res.statePatch));
                            this._syncControlValues();
                            this._recomputeAndRender(res.nextTimeIndex);
                        } else if (res && typeof res.nextTimeIndex === 'number') {
                            this.timeIndex = res.nextTimeIndex;
                            this._renderFrame();
                        }
                    });
                    item.appendChild(btn);
                }

                ctrlBar.appendChild(item);
            }
            this.container.appendChild(ctrlBar);

            // 2. Playback bar (if enabled)
            if (this.descriptor.playback.enabled) {
                const pbBar = document.createElement('div');
                pbBar.className = 'mri-playback-bar';

                this._playBtn = document.createElement('button');
                this._playBtn.type = 'button';
                this._playBtn.className = 'mri-pb-btn';
                this._playBtn.textContent = '▶ Play';
                this._playBtn.addEventListener('click', () => this.playing ? this.pause() : this.play());

                const resetBtn = document.createElement('button');
                resetBtn.type = 'button';
                resetBtn.className = 'mri-pb-btn';
                resetBtn.textContent = '↺ Reset';
                resetBtn.addEventListener('click', () => this.reset());

                const speedLabel = document.createElement('label');
                speedLabel.className = 'mri-speed-label';
                speedLabel.textContent = 'Velocidad: ';
                const speedSel = document.createElement('select');
                for (const sp of this.descriptor.playback.speeds) {
                    const o = document.createElement('option');
                    o.value = sp;
                    o.textContent = `${sp}×`;
                    if (sp === this.speed) o.selected = true;
                    speedSel.appendChild(o);
                }
                speedSel.addEventListener('change', () => {
                    this.speed = Number(speedSel.value);
                });
                speedLabel.appendChild(speedSel);

                this._progressEl = document.createElement('input');
                this._progressEl.type = 'range';
                this._progressEl.className = 'mri-pb-scrubber';
                this._progressEl.min = 0;
                this._progressEl.max = 100;
                this._progressEl.value = 0;
                this._progressEl.addEventListener('input', () => {
                    this.pause();
                    this.timeIndex = Number(this._progressEl.value);
                    this._renderFrame();
                });

                pbBar.appendChild(this._playBtn);
                pbBar.appendChild(resetBtn);
                pbBar.appendChild(speedLabel);
                pbBar.appendChild(this._progressEl);
                this.container.appendChild(pbBar);
            }

            // 3. Views grid
            const viewsGrid = document.createElement('div');
            viewsGrid.className = `mri-views-grid mri-views-count-${this.descriptor.views.length}`;
            this._viewEls = {};

            for (const v of this.descriptor.views) {
                const card = document.createElement('div');
                card.className = 'mri-view-card';
                if (v.span === 2) card.classList.add('mri-view-span-2');
                const plotDiv = document.createElement('div');
                plotDiv.className = 'mri-plot-canvas';
                card.appendChild(plotDiv);
                viewsGrid.appendChild(card);
                this._viewEls[v.id] = plotDiv;
            }
            this.container.appendChild(viewsGrid);

            // 4. Readout bar
            this._readoutEl = document.createElement('div');
            this._readoutEl.className = 'mri-widget-readout';
            this.container.appendChild(this._readoutEl);
        }

        _syncControlValues() {
            for (const [key, entry] of Object.entries(this._controlEls)) {
                const v = this.state[key];
                if (entry.input && entry.spec.type === 'slider') {
                    entry.input.value = v;
                    entry.valSpan.textContent = `${v}${entry.spec.unit ? ' ' + entry.spec.unit : ''}`;
                } else if (entry.input && entry.spec.type === 'checkbox') {
                    entry.input.checked = Boolean(v);
                } else if (entry.select) {
                    entry.select.value = v;
                }
            }
        }

        _recomputeAndRender(overrideTimeIdx) {
            this.simResult = this.interpreter.compute(this.state, this.descriptor);
            const len = this.simResult.timeline ? this.simResult.timeline.length : 0;
            if (typeof overrideTimeIdx === 'number') {
                this.timeIndex = Math.max(0, Math.min(len - 1, overrideTimeIdx));
            } else if (len > 0 && this.timeIndex >= len) {
                this.timeIndex = 0;
            }
            if (this._progressEl && len > 0) {
                this._progressEl.max = len - 1;
                this._progressEl.value = this.timeIndex;
            }
            this._renderFrame();
        }

        _renderFrame() {
            const frame = this.interpreter.getFrame(this.simResult, this.timeIndex, this.state);
            if (!frame || !frame.views) return;

            for (const vSpec of this.descriptor.views) {
                const payload = frame.views[vSpec.id];
                const el = this._viewEls[vSpec.id];
                if (!payload || !el) continue;

                const plotFn = this.plotBackend[payload.plotType || vSpec.type];
                if (typeof plotFn === 'function') {
                    const opts = Object.assign({ title: vSpec.title }, payload.opts || {});
                    plotFn.call(this.plotBackend, el, payload.data, opts);
                }
            }

            if (this._readoutEl) {
                this._readoutEl.innerHTML = frame.readout || '';
            }
            if (this._progressEl && this.simResult.timeline) {
                this._progressEl.value = this.timeIndex;
            }
        }

        play() {
            if (!this.descriptor.playback.enabled || !this.simResult.timeline || this.simResult.timeline.length < 2) return;
            if (this.playing) return;
            this.playing = true;
            if (this._playBtn) this._playBtn.textContent = '⏸ Pausa';
            this._lastTs = performance.now();
            this._accum = 0;

            const tick = (now) => {
                if (!this.playing) return;
                const dtSec = Math.min(0.1, (now - this._lastTs) / 1000);
                this._lastTs = now;
                const baseFps = 24;
                this._accum += dtSec * baseFps * this.speed;
                if (this._accum >= 1) {
                    const stepFrames = Math.floor(this._accum);
                    this._accum -= stepFrames;
                    const len = this.simResult.timeline.length;
                    this.timeIndex = (this.timeIndex + stepFrames) % len;
                    this._renderFrame();
                }
                this._rafId = requestAnimationFrame(tick);
            };
            this._rafId = requestAnimationFrame(tick);
        }

        pause() {
            this.playing = false;
            if (this._playBtn) this._playBtn.textContent = '▶ Play';
            if (this._rafId) {
                cancelAnimationFrame(this._rafId);
                this._rafId = null;
            }
        }

        reset() {
            this.pause();
            this.timeIndex = 0;
            this._renderFrame();
        }
    }

    const widgetRegistry = new WidgetInterpreterRegistry();

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            AbstractWidgetDescriptor,
            WidgetDescriptor,
            AbstractWidgetInterpreter,
            WidgetInterpreterRegistry,
            AbstractWidgetUI,
            HtmlWidgetUI,
            widgetRegistry
        };
    }
    global.AbstractWidgetDescriptor = AbstractWidgetDescriptor;
    global.WidgetDescriptor = WidgetDescriptor;
    global.AbstractWidgetInterpreter = AbstractWidgetInterpreter;
    global.WidgetInterpreterRegistry = WidgetInterpreterRegistry;
    global.AbstractWidgetUI = AbstractWidgetUI;
    global.HtmlWidgetUI = HtmlWidgetUI;
    global.mriWidgetRegistry = widgetRegistry;
})(typeof window !== 'undefined' ? window : globalThis);
