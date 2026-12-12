/**
 * StudyLab AI — Yerleşik 3B Birinci Şahıs (FPS) Fizik, Çarpışma,
 * Gerçekçi PBR Materyal/Model ve Nişangah İnceleme (Hover-Inspect) SDK'sı.
 * Tamamen çevrimdışı çalışır; "three" importmap modülünü kullanır.
 */
import * as THREE from 'three';

const UP_AXIS = new THREE.Vector3(0, 1, 0);

function toBox3(target) {
  if (!target) return null;
  if (target.isBox3) return target.clone();
  if (target.isObject3D) {
    target.updateWorldMatrix(true, false);
    return new THREE.Box3().setFromObject(target);
  }
  return null;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function enableShadows(object3D, cast = true, receive = true) {
  if (!object3D || !object3D.traverse) return object3D;
  object3D.traverse((child) => {
    if (child.isMesh) {
      child.castShadow = cast;
      child.receiveShadow = receive;
    }
  });
  return object3D;
}

export class FirstPersonController {
  constructor(camera, domElement, options = {}) {
    this.camera = camera;
    this.domElement = domElement;
    this.eyeHeight = options.eyeHeight ?? 1.7;
    this.radius = options.radius ?? 0.42;
    this.speed = options.speed ?? 5.5;
    this.sprintSpeed = options.sprintSpeed ?? 8.5;
    this.jumpVelocity = options.jumpVelocity ?? 7.4;
    this.gravity = options.gravity ?? 20;
    this.groundY = options.groundY ?? 0;
    this.stepHeight = options.stepHeight ?? 0.48;
    this.sensitivity = options.sensitivity ?? 0.0022;
    this.bounds = options.bounds ?? null; // { minX, maxX, minZ, maxZ }
    this.enabled = true;

    this.position = new THREE.Vector3(
      options.startPosition?.[0] ?? 0,
      options.startPosition?.[1] ?? this.groundY,
      options.startPosition?.[2] ?? 4,
    );
    this.velocity = new THREE.Vector3();
    this.yaw = options.startYaw ?? 0;
    this.pitch = options.startPitch ?? 0;
    this.onGround = true;

    this._keys = new Set();
    this._colliders = [];
    this._walkables = [];
    this._interactables = [];
    this._inspectables = [];
    this._hoveredInteractable = null;
    this._hoveredTarget = null;
    this._highlightedObject = null;
    this._highlightedRecords = [];
    this._dragging = false;
    this._lastPointer = { x: 0, y: 0 };
    this._cursorInside = false;
    this._cursorClient = { x: 0, y: 0 };
    this._cursorNDC = new THREE.Vector2(0, 0);
    this._euler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._raycaster = new THREE.Raycaster();
    this._centerNDC = new THREE.Vector2(0, 0);

    this._cameraSync();
    if (options.showCrosshair !== false) {
      this._mountOverlay();
    }
    this._bindEvents();
  }

  get isLocked() {
    return document.pointerLockElement === this.domElement;
  }

  lock() {
    try {
      if (this.domElement && this.domElement.requestPointerLock && !this.isLocked) {
        const res = this.domElement.requestPointerLock();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      }
    } catch {
      // Pointer lock may be blocked outside user gesture
    }
  }

  unlock() {
    try {
      if (document.pointerLockElement && document.exitPointerLock) {
        document.exitPointerLock();
      }
    } catch {
      // ignore
    }
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
    if (!this.enabled) {
      this._keys.clear();
      this._dragging = false;
      this._clearHighlight();
      if (this._promptEl) this._promptEl.style.display = 'none';
      if (this._crosshairEl) {
        this._crosshairEl.classList.remove('active', 'inspect');
      }
      this.unlock();
    }
  }

  getPose() {
    return {
      position: [
        Number(this.position.x.toFixed(3)),
        Number(this.position.y.toFixed(3)),
        Number(this.position.z.toFixed(3)),
      ],
      yaw: Number(this.yaw.toFixed(4)),
      pitch: Number(this.pitch.toFixed(4)),
    };
  }

  setPose(position, yaw, pitch) {
    if (Array.isArray(position) && position.length >= 3) {
      const [x, y, z] = position.map(Number);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        this.position.set(x, y, z);
      }
    }
    if (Number.isFinite(Number(yaw))) this.yaw = Number(yaw);
    if (Number.isFinite(Number(pitch))) {
      this.pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, Number(pitch)));
    }
    this.velocity.set(0, 0, 0);
    this._cameraSync();
  }

  addCollider(meshOrBox3, dynamic = false) {
    const entry = {
      source: meshOrBox3,
      dynamic,
      box: toBox3(meshOrBox3),
    };
    if (!entry.box) return null;
    this._colliders.push(entry);
    return entry;
  }

  removeCollider(entryOrTarget) {
    this._colliders = this._colliders.filter(
      (c) => c !== entryOrTarget && c.source !== entryOrTarget,
    );
  }

  addWalkableSurface(meshOrBox3, dynamic = false) {
    const entry = {
      source: meshOrBox3,
      dynamic,
      box: toBox3(meshOrBox3),
    };
    if (!entry.box) return null;
    this._walkables.push(entry);
    return entry;
  }

  removeWalkableSurface(entryOrTarget) {
    this._walkables = this._walkables.filter(
      (w) => w !== entryOrTarget && w.source !== entryOrTarget,
    );
  }

  registerInteractable(object3D, config = {}) {
    if (!object3D) return null;
    const entry = {
      kind: 'interactable',
      id: config.id || `int-${this._interactables.length + 1}`,
      object: object3D,
      name: config.name || '',
      category: config.category || '',
      description: config.description || '',
      label: config.label || config.actionHint || 'Etkileşime Gir',
      actionHint: config.actionHint || '',
      maxDistance: config.maxDistance ?? 6.0,
      onInteract: config.onInteract || (() => {}),
      enabled: config.enabled !== false,
      highlight: config.highlight !== false,
    };
    this._interactables.push(entry);
    return entry;
  }

  unregisterInteractable(objectOrEntry) {
    this._interactables = this._interactables.filter(
      (i) => i !== objectOrEntry && i.object !== objectOrEntry,
    );
  }

  registerInspectable(object3D, config = {}) {
    if (!object3D) return null;
    const entry = {
      kind: 'inspectable',
      id: config.id || `insp-${this._inspectables.length + 1}`,
      object: object3D,
      name: config.name || config.label || 'Nesne',
      category: config.category || '',
      description: config.description || '',
      maxDistance: config.maxDistance ?? 9.5,
      enabled: config.enabled !== false,
      highlight: config.highlight !== false,
    };
    this._inspectables.push(entry);
    return entry;
  }

  unregisterInspectable(objectOrEntry) {
    this._inspectables = this._inspectables.filter(
      (i) => i !== objectOrEntry && i.object !== objectOrEntry,
    );
  }

  updateInteractableLabel(objectOrEntry, label) {
    const found = this._interactables.find(
      (i) => i === objectOrEntry || i.object === objectOrEntry,
    );
    if (found) found.label = label;
  }

  updateTooltip(objectOrEntry, patch = {}) {
    const found =
      this._interactables.find((i) => i === objectOrEntry || i.object === objectOrEntry) ||
      this._inspectables.find((i) => i === objectOrEntry || i.object === objectOrEntry);
    if (!found) return;
    if (typeof patch.name === 'string') found.name = patch.name;
    if (typeof patch.category === 'string') found.category = patch.category;
    if (typeof patch.description === 'string') found.description = patch.description;
    if (typeof patch.label === 'string') found.label = patch.label;
    if (typeof patch.actionHint === 'string') found.actionHint = patch.actionHint;
    if (typeof patch.enabled === 'boolean') found.enabled = patch.enabled;
  }

  getHoveredInteractable() {
    return this._hoveredInteractable;
  }

  getHoveredObject() {
    return this._hoveredTarget;
  }

  triggerHoveredInteract() {
    if (!this._hoveredInteractable || !this._hoveredInteractable.entry.enabled) return false;
    try {
      this._hoveredInteractable.entry.onInteract(this._hoveredInteractable.hit);
      return true;
    } catch (err) {
      console.error('[fps-kit] interact error:', err);
      return false;
    }
  }

  _mountOverlay() {
    if (document.getElementById('studylab-fps-crosshair')) return;
    const style = document.createElement('style');
    style.textContent = `
      #studylab-fps-crosshair {
        position: fixed; left: 50%; top: 50%;
        width: 10px; height: 10px; margin: -5px 0 0 -5px;
        border: 2px solid rgba(255,255,255,0.82);
        border-radius: 999px; pointer-events: none; z-index: 900;
        box-shadow: 0 0 8px rgba(15,23,42,0.85);
        transition: transform 0.14s ease, border-color 0.14s ease, background-color 0.14s ease;
      }
      #studylab-fps-crosshair.inspect {
        transform: scale(1.3);
        border-color: #fbbf24;
        background: rgba(251,191,36,0.22);
      }
      #studylab-fps-crosshair.active {
        transform: scale(1.5);
        border-color: #38bdf8;
        background: rgba(56,189,248,0.28);
      }
      #studylab-fps-prompt {
        position: fixed; left: 50%; top: calc(50% + 22px);
        transform: translateX(-50%);
        min-width: 140px; max-width: 310px;
        padding: 9px 13px; border-radius: 13px;
        background: rgba(15,23,42,0.88);
        border: 1px solid rgba(148,163,184,0.34);
        color: #f8fafc; font: 500 12px/1.4 system-ui, -apple-system, sans-serif;
        pointer-events: none; z-index: 901; display: none;
        backdrop-filter: blur(10px);
        box-shadow: 0 12px 30px rgba(0,0,0,0.48);
        transition: opacity 0.12s ease;
      }
      #studylab-fps-prompt.is-interactable {
        border-color: rgba(56,189,248,0.58);
      }
      #studylab-fps-prompt.is-inspectable {
        border-color: rgba(251,191,36,0.48);
      }
      #studylab-fps-prompt .sf-top {
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      }
      #studylab-fps-prompt .sf-cat {
        font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em;
        text-transform: uppercase; padding: 1px 6px; border-radius: 999px;
        background: rgba(148,163,184,0.18); color: #cbd5e1;
      }
      #studylab-fps-prompt.is-interactable .sf-cat {
        background: rgba(56,189,248,0.18); color: #7dd3fc;
      }
      #studylab-fps-prompt.is-inspectable .sf-cat {
        background: rgba(251,191,36,0.18); color: #fde68a;
      }
      #studylab-fps-prompt .sf-name {
        font-weight: 700; font-size: 13px; color: #f8fafc;
      }
      #studylab-fps-prompt .sf-desc {
        margin-top: 4px; font-size: 11.5px; line-height: 1.4; color: #cbd5e1;
      }
      #studylab-fps-prompt .sf-action {
        margin-top: 6px; padding-top: 6px;
        border-top: 1px solid rgba(148,163,184,0.2);
        display: flex; align-items: center; gap: 6px;
        font-weight: 600; font-size: 11.5px; color: #bae6fd;
      }
      #studylab-fps-prompt .sf-simple {
        display: flex; align-items: center; gap: 6px; white-space: nowrap;
        font-weight: 600;
      }
      #studylab-fps-prompt kbd {
        display: inline-block; padding: 1px 6px;
        border-radius: 5px; background: rgba(56,189,248,0.24);
        border: 1px solid rgba(56,189,248,0.62); color: #e0f2fe;
        font-family: ui-monospace, monospace; font-size: 10.5px; font-weight: 700;
      }
    `;
    document.head.appendChild(style);

    const ch = document.createElement('div');
    ch.id = 'studylab-fps-crosshair';
    const prompt = document.createElement('div');
    prompt.id = 'studylab-fps-prompt';
    document.body.appendChild(ch);
    document.body.appendChild(prompt);
    this._crosshairEl = ch;
    this._promptEl = prompt;
  }

  _bindEvents() {
    this._onKeyDown = (e) => {
      if (!this.enabled) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      this._keys.add(e.code);
      if (e.code === 'Space' && this.onGround) {
        this.velocity.y = this.jumpVelocity;
        this.onGround = false;
      }
      if (e.code === 'KeyE') {
        this.triggerHoveredInteract();
      }
    };
    this._onKeyUp = (e) => {
      this._keys.delete(e.code);
    };
    this._onBlur = () => {
      this._keys.clear();
      this._dragging = false;
      this._cursorInside = false;
    };
    this._onMouseMove = (e) => {
      if (!this.enabled) return;
      if (this.isLocked) {
        this._cursorInside = false;
        this.yaw -= e.movementX * this.sensitivity;
        this.pitch -= e.movementY * this.sensitivity;
        this.pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, this.pitch));
      } else {
        if (this.domElement) {
          const rect = this.domElement.getBoundingClientRect();
          if (
            e.clientX >= rect.left &&
            e.clientX <= rect.right &&
            e.clientY >= rect.top &&
            e.clientY <= rect.bottom &&
            rect.width > 0 &&
            rect.height > 0
          ) {
            this._cursorInside = true;
            this._cursorClient = { x: e.clientX, y: e.clientY };
            this._cursorNDC.set(
              ((e.clientX - rect.left) / rect.width) * 2 - 1,
              -((e.clientY - rect.top) / rect.height) * 2 + 1,
            );
          } else {
            this._cursorInside = false;
          }
        }
        if (this._dragging) {
          const dx = e.clientX - this._lastPointer.x;
          const dy = e.clientY - this._lastPointer.y;
          this._lastPointer = { x: e.clientX, y: e.clientY };
          this.yaw -= dx * this.sensitivity * 1.4;
          this.pitch -= dy * this.sensitivity * 1.4;
          this.pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, this.pitch));
        }
      }
    };
    this._onMouseLeave = () => {
      this._cursorInside = false;
    };
    this._onMouseDown = (e) => {
      if (!this.enabled) return;
      if (e.target !== this.domElement) return;
      if (e.button === 0) {
        if (this.isLocked) {
          this.triggerHoveredInteract();
        } else {
          this._dragging = true;
          this._lastPointer = { x: e.clientX, y: e.clientY };
          this.lock();
        }
      } else if (e.button === 2) {
        this._dragging = true;
        this._lastPointer = { x: e.clientX, y: e.clientY };
      }
    };
    this._onMouseUp = () => {
      this._dragging = false;
    };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    window.addEventListener('mousemove', this._onMouseMove);
    this.domElement.addEventListener('mouseleave', this._onMouseLeave);
    this.domElement.addEventListener('mousedown', this._onMouseDown);
    window.addEventListener('mouseup', this._onMouseUp);
  }

  _cameraSync() {
    this.camera.position.set(
      this.position.x,
      this.position.y + this.eyeHeight,
      this.position.z,
    );
    this._euler.set(this.pitch, this.yaw, 0, 'YXZ');
    this.camera.quaternion.setFromEuler(this._euler);
  }

  _refreshDynamicBoxes(list) {
    for (const item of list) {
      if (item.dynamic && item.source && item.source.isObject3D) {
        item.source.updateWorldMatrix(true, false);
        item.box.setFromObject(item.source);
      }
    }
  }

  _collidesAt(x, y, z) {
    const r = this.radius;
    const footY = y + 0.12;
    const headY = y + this.eyeHeight + 0.12;
    for (const col of this._colliders) {
      const b = col.box;
      if (
        x + r > b.min.x &&
        x - r < b.max.x &&
        z + r > b.min.z &&
        z - r < b.max.z &&
        headY > b.min.y &&
        footY < b.max.y
      ) {
        return col;
      }
    }
    return null;
  }

  _resolveFloorY(x, currentY, z) {
    let floor = this.groundY;
    const r = this.radius * 0.85;
    for (const w of this._walkables) {
      const b = w.box;
      if (x + r > b.min.x && x - r < b.max.x && z + r > b.min.z && z - r < b.max.z) {
        if (b.max.y <= currentY + this.stepHeight && b.max.y > floor) {
          floor = b.max.y;
        }
      }
    }
    return floor;
  }

  _clearHighlight() {
    if (this._highlightedRecords.length > 0) {
      for (const rec of this._highlightedRecords) {
        if (rec.material && rec.material.emissive) {
          rec.material.emissive.copy(rec.origEmissive);
          rec.material.emissiveIntensity = rec.origIntensity;
        }
      }
      this._highlightedRecords = [];
    }
    this._highlightedObject = null;
  }

  _applyHighlight(entry) {
    const targetObj = entry && entry.highlight ? entry.object : null;
    if (this._highlightedObject === targetObj) return;
    this._clearHighlight();
    if (!targetObj) return;

    this._highlightedObject = targetObj;
    const tintHex = entry.kind === 'interactable' ? 0x226688 : 0x6b5314;
    const tintColor = new THREE.Color(tintHex);

    targetObj.traverse((child) => {
      if (!child.isMesh || !child.material) return;
      if (Array.isArray(child.material)) {
        if (!child.userData.__studylabClonedMats) {
          child.material = child.material.map((m) => (m && m.clone ? m.clone() : m));
          child.userData.__studylabClonedMats = true;
        }
        for (const m of child.material) {
          if (m && m.emissive) {
            this._highlightedRecords.push({
              material: m,
              origEmissive: m.emissive.clone(),
              origIntensity: m.emissiveIntensity ?? 1,
            });
            m.emissive.add(tintColor);
            m.emissiveIntensity = Math.max(m.emissiveIntensity ?? 1, 0.55);
          }
        }
      } else {
        if (!child.userData.__studylabClonedMat && child.material.clone) {
          child.material = child.material.clone();
          child.userData.__studylabClonedMat = true;
        }
        const m = child.material;
        if (m && m.emissive) {
          this._highlightedRecords.push({
            material: m,
            origEmissive: m.emissive.clone(),
            origIntensity: m.emissiveIntensity ?? 1,
          });
          m.emissive.add(tintColor);
          m.emissiveIntensity = Math.max(m.emissiveIntensity ?? 1, 0.55);
        }
      }
    });
  }

  _renderTooltip(best, useCursorPos) {
    if (!this._promptEl) return;
    if (!best) {
      this._promptEl.style.display = 'none';
      return;
    }

    const entry = best.entry;
    const isInteractable = entry.kind === 'interactable';
    this._promptEl.classList.toggle('is-interactable', isInteractable);
    this._promptEl.classList.toggle('is-inspectable', !isInteractable);

    const hasRichInfo = Boolean(entry.name || entry.description || entry.category);
    if (!hasRichInfo && isInteractable) {
      this._promptEl.innerHTML = `<div class="sf-simple"><kbd>E</kbd><span>${escapeHtml(entry.label)}</span></div>`;
    } else {
      const displayName = entry.name || entry.label || 'Nesne';
      const actionText = entry.actionHint || (entry.name && entry.label !== entry.name ? entry.label : 'Etkileşime Gir');
      const parts = [];
      parts.push('<div class="sf-top">');
      if (entry.category) {
        parts.push(`<span class="sf-cat">${escapeHtml(entry.category)}</span>`);
      }
      parts.push(`<span class="sf-name">${escapeHtml(displayName)}</span>`);
      parts.push('</div>');
      if (entry.description) {
        parts.push(`<div class="sf-desc">${escapeHtml(entry.description)}</div>`);
      }
      if (isInteractable) {
        parts.push(`<div class="sf-action"><kbd>E</kbd><span>${escapeHtml(actionText)}</span></div>`);
      }
      this._promptEl.innerHTML = parts.join('');
    }

    if (useCursorPos) {
      const pad = 16;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const x = Math.min(Math.max(this._cursorClient.x + 18, pad), Math.max(pad, vw - 320));
      const y = Math.min(Math.max(this._cursorClient.y + 18, pad), Math.max(pad, vh - 130));
      this._promptEl.style.left = `${x}px`;
      this._promptEl.style.top = `${y}px`;
      this._promptEl.style.transform = 'none';
    } else {
      this._promptEl.style.left = '50%';
      this._promptEl.style.top = 'calc(50% + 22px)';
      this._promptEl.style.transform = 'translateX(-50%)';
    }
    this._promptEl.style.display = 'block';
  }

  _updateInteractionRaycast() {
    if (!this.enabled || (this._interactables.length === 0 && this._inspectables.length === 0)) {
      this._hoveredInteractable = null;
      this._hoveredTarget = null;
      this._clearHighlight();
      if (this._crosshairEl) this._crosshairEl.classList.remove('active', 'inspect');
      if (this._promptEl) this._promptEl.style.display = 'none';
      return;
    }

    const activeObjects = [];
    const ownerMap = new Map();
    // Register inspectables first, then interactables so interactables win if the same object is in both
    for (const entry of this._inspectables) {
      if (!entry.enabled || !entry.object || !entry.object.visible) continue;
      activeObjects.push(entry.object);
      entry.object.traverse((child) => ownerMap.set(child, entry));
    }
    for (const entry of this._interactables) {
      if (!entry.enabled || !entry.object || !entry.object.visible) continue;
      activeObjects.push(entry.object);
      entry.object.traverse((child) => ownerMap.set(child, entry));
    }

    if (activeObjects.length === 0) {
      this._hoveredInteractable = null;
      this._hoveredTarget = null;
      this._clearHighlight();
      if (this._crosshairEl) this._crosshairEl.classList.remove('active', 'inspect');
      if (this._promptEl) this._promptEl.style.display = 'none';
      return;
    }

    const useCursor = !this.isLocked && !this._dragging && this._cursorInside;
    const ndc = useCursor ? this._cursorNDC : this._centerNDC;
    this._raycaster.setFromCamera(ndc, this.camera);
    const hits = this._raycaster.intersectObjects(activeObjects, true);

    let best = null;
    for (const hit of hits) {
      const entry = ownerMap.get(hit.object);
      if (entry && hit.distance <= entry.maxDistance) {
        best = { entry, hit };
        break;
      }
    }

    this._hoveredTarget = best;
    this._hoveredInteractable = best && best.entry.kind === 'interactable' ? best : null;

    this._applyHighlight(best ? best.entry : null);

    if (this._crosshairEl) {
      this._crosshairEl.classList.toggle('active', Boolean(best && best.entry.kind === 'interactable'));
      this._crosshairEl.classList.toggle('inspect', Boolean(best && best.entry.kind === 'inspectable'));
    }
    this._renderTooltip(best, useCursor);
  }

  update(rawDt) {
    const dt = Math.min(Math.max(rawDt || 0.016, 0.001), 0.05);
    this._refreshDynamicBoxes(this._colliders);
    this._refreshDynamicBoxes(this._walkables);

    if (this.enabled) {
      const forward = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
      const right = new THREE.Vector3().crossVectors(forward, UP_AXIS).normalize();

      let moveZ = 0;
      let moveX = 0;
      if (this._keys.has('KeyW') || this._keys.has('ArrowUp')) moveZ += 1;
      if (this._keys.has('KeyS') || this._keys.has('ArrowDown')) moveZ -= 1;
      if (this._keys.has('KeyD') || this._keys.has('ArrowRight')) moveX += 1;
      if (this._keys.has('KeyA') || this._keys.has('ArrowLeft')) moveX -= 1;

      const moveDir = new THREE.Vector3();
      moveDir.addScaledVector(forward, moveZ);
      moveDir.addScaledVector(right, moveX);
      if (moveDir.lengthSq() > 0) moveDir.normalize();

      const moveSpeed =
        this._keys.has('ShiftLeft') || this._keys.has('ShiftRight')
          ? this.sprintSpeed
          : this.speed;

      const nextX = this.position.x + moveDir.x * moveSpeed * dt;
      if (!this._collidesAt(nextX, this.position.y, this.position.z)) {
        this.position.x = nextX;
      }

      const nextZ = this.position.z + moveDir.z * moveSpeed * dt;
      if (!this._collidesAt(this.position.x, this.position.y, nextZ)) {
        this.position.z = nextZ;
      }

      if (this.bounds) {
        if (typeof this.bounds.minX === 'number') this.position.x = Math.max(this.bounds.minX, this.position.x);
        if (typeof this.bounds.maxX === 'number') this.position.x = Math.min(this.bounds.maxX, this.position.x);
        if (typeof this.bounds.minZ === 'number') this.position.z = Math.max(this.bounds.minZ, this.position.z);
        if (typeof this.bounds.maxZ === 'number') this.position.z = Math.min(this.bounds.maxZ, this.position.z);
      }

      this.velocity.y -= this.gravity * dt;
      this.position.y += this.velocity.y * dt;

      const floorY = this._resolveFloorY(this.position.x, this.position.y, this.position.z);
      if (this.position.y <= floorY) {
        this.position.y = floorY;
        this.velocity.y = 0;
        this.onGround = true;
      } else {
        this.onGround = false;
      }
    }

    this._cameraSync();
    this._updateInteractionRaycast();
  }

  dispose() {
    this._clearHighlight();
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('mousemove', this._onMouseMove);
    this.domElement?.removeEventListener('mouseleave', this._onMouseLeave);
    this.domElement?.removeEventListener('mousedown', this._onMouseDown);
    window.removeEventListener('mouseup', this._onMouseUp);
    this._crosshairEl?.remove();
    this._promptEl?.remove();
  }
}

export class SimplePhysicsBody {
  constructor(mesh, options = {}) {
    this.mesh = mesh;
    this.velocity = new THREE.Vector3();
    this.gravity = options.gravity ?? 18;
    this.restitution = options.restitution ?? 0.25;
    this.friction = options.friction ?? 0.86;
    this.halfHeight = options.halfHeight ?? 0.35;
    this.groundY = options.groundY ?? 0;
    this.carried = false;
  }

  update(dt) {
    if (this.carried) return;
    const step = Math.min(dt, 0.05);
    this.velocity.y -= this.gravity * step;
    this.mesh.position.addScaledVector(this.velocity, step);

    const minY = this.groundY + this.halfHeight;
    if (this.mesh.position.y <= minY) {
      this.mesh.position.y = minY;
      if (Math.abs(this.velocity.y) > 0.8) {
        this.velocity.y = -this.velocity.y * this.restitution;
      } else {
        this.velocity.y = 0;
      }
      this.velocity.x *= this.friction;
      this.velocity.z *= this.friction;
    }
  }
}

export class CarryController {
  constructor(camera, options = {}) {
    this.camera = camera;
    this.holdDistance = options.holdDistance ?? 2.1;
    this.throwSpeed = options.throwSpeed ?? 7.5;
    this.heldBody = null;
    this._tmpDir = new THREE.Vector3();
  }

  pickUp(body) {
    if (this.heldBody) this.drop();
    this.heldBody = body;
    body.carried = true;
    body.velocity.set(0, 0, 0);
  }

  drop(throwForward = false) {
    if (!this.heldBody) return null;
    const body = this.heldBody;
    body.carried = false;
    if (throwForward) {
      this.camera.getWorldDirection(this._tmpDir);
      body.velocity.copy(this._tmpDir).multiplyScalar(this.throwSpeed);
      body.velocity.y += 1.6;
    } else {
      body.velocity.set(0, 0, 0);
    }
    this.heldBody = null;
    return body;
  }

  update() {
    if (!this.heldBody) return;
    this.camera.getWorldDirection(this._tmpDir);
    this.heldBody.mesh.position
      .copy(this.camera.position)
      .addScaledVector(this._tmpDir, this.holdDistance);
  }
}

// ---------------------------------------------------------------------------
// Realistic Environment, Lighting & Procedural PMREM Reflections
// ---------------------------------------------------------------------------

function createSkyGradientTexture(topColor, midColor, bottomColor) {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0.0, topColor);
  grad.addColorStop(0.48, midColor);
  grad.addColorStop(0.54, midColor);
  grad.addColorStop(1.0, bottomColor);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function setupRealisticEnvironment(scene, renderer, options = {}) {
  const preset = options.preset || 'indoor'; // 'indoor' | 'outdoor' | 'hybrid' | 'night'
  const shadowRange = options.shadowRange ?? 26;

  if (renderer) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = options.exposure ?? (preset === 'outdoor' ? 1.12 : 1.06);
    if ('outputColorSpace' in renderer && THREE.SRGBColorSpace) {
      renderer.outputColorSpace = THREE.SRGBColorSpace;
    }
  }

  // Generate procedural PMREM environment map so metals, glass, and ceramics reflect realistically
  let envMap = null;
  let pmrem = null;
  if (renderer && THREE.PMREMGenerator) {
    try {
      pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();

      const envPalette =
        preset === 'outdoor'
          ? { top: '#3b82f6', mid: '#bae6fd', bottom: '#4d5d42', key: 0xfff4d6 }
          : preset === 'hybrid'
            ? { top: '#2563eb', mid: '#cbd5e1', bottom: '#334155', key: 0xfff1d0 }
            : preset === 'night'
              ? { top: '#090d1f', mid: '#1e293b', bottom: '#0f172a', key: 0x93c5fd }
              : { top: '#334155', mid: '#1e293b', bottom: '#0f172a', key: 0xfef3c7 };

      const domeGeo = new THREE.SphereGeometry(40, 24, 16);
      const domeMat = new THREE.MeshBasicMaterial({
        map: createSkyGradientTexture(envPalette.top, envPalette.mid, envPalette.bottom),
        side: THREE.BackSide,
      });
      envScene.add(new THREE.Mesh(domeGeo, domeMat));

      // Overhead softbox panels for crisp studio/lab specular highlights on metallic & glass objects
      const panelMat1 = new THREE.MeshBasicMaterial({ color: envPalette.key });
      const panel1 = new THREE.Mesh(new THREE.PlaneGeometry(18, 10), panelMat1);
      panel1.position.set(8, 16, 6);
      panel1.lookAt(0, 0, 0);
      envScene.add(panel1);

      const panelMat2 = new THREE.MeshBasicMaterial({ color: 0xbae6fd });
      const panel2 = new THREE.Mesh(new THREE.PlaneGeometry(14, 8), panelMat2);
      panel2.position.set(-12, 10, -10);
      panel2.lookAt(0, 0, 0);
      envScene.add(panel2);

      const rt = pmrem.fromScene(envScene, 0.04);
      envMap = rt.texture;
      scene.environment = envMap;
      domeGeo.dispose();
      domeMat.map?.dispose();
      domeMat.dispose();
      panel1.geometry.dispose();
      panelMat1.dispose();
      panel2.geometry.dispose();
      panelMat2.dispose();
      pmrem.dispose();
    } catch {
      // Fallback safely if WebGL context does not support PMREM
    }
  }

  let skyDome = null;
  if (preset === 'outdoor' || preset === 'hybrid') {
    const skyTex = createSkyGradientTexture(
      options.skyTopColor || '#1d4ed8',
      options.skyHorizonColor || '#bae6fd',
      options.groundBounceColor || '#475569',
    );
    const skyGeo = new THREE.SphereGeometry(140, 32, 20);
    const skyMat = new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide, depthWrite: false, fog: false });
    skyDome = new THREE.Mesh(skyGeo, skyMat);
    scene.add(skyDome);
    scene.fog = new THREE.FogExp2(options.fogColor || 0xbfdcf0, options.fogDensity ?? 0.0085);
  } else if (preset === 'night') {
    scene.background = new THREE.Color(options.backgroundColor || 0x070b16);
    scene.fog = new THREE.FogExp2(options.fogColor || 0x070b16, options.fogDensity ?? 0.018);
  } else {
    scene.background = new THREE.Color(options.backgroundColor || 0x0f172a);
    scene.fog = new THREE.FogExp2(options.fogColor || 0x0f172a, options.fogDensity ?? 0.012);
  }

  const hemiLight = new THREE.HemisphereLight(
    preset === 'outdoor' ? 0xdbeafe : preset === 'night' ? 0x64748b : 0xe2e8f0,
    preset === 'outdoor' ? 0x4b5539 : 0x1e293b,
    options.hemiIntensity ?? (preset === 'outdoor' ? 0.85 : preset === 'night' ? 0.45 : 0.72),
  );
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(
    options.sunColor ?? (preset === 'outdoor' ? 0xfff7e6 : preset === 'night' ? 0x93c5fd : 0xfefce8),
    options.sunIntensity ?? (preset === 'outdoor' ? 2.1 : preset === 'night' ? 1.15 : 1.65),
  );
  const sunPos = options.sunPosition || (preset === 'outdoor' ? [18, 28, 14] : [10, 16, 10]);
  sunLight.position.set(sunPos[0], sunPos[1], sunPos[2]);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 0.5;
  sunLight.shadow.camera.far = 90;
  sunLight.shadow.camera.left = -shadowRange;
  sunLight.shadow.camera.right = shadowRange;
  sunLight.shadow.camera.top = shadowRange;
  sunLight.shadow.camera.bottom = -shadowRange;
  sunLight.shadow.bias = -0.0005;
  sunLight.shadow.normalBias = 0.02;
  scene.add(sunLight);

  const rimLight = new THREE.DirectionalLight(
    options.rimColor ?? (preset === 'outdoor' ? 0x93c5fd : 0x38bdf8),
    options.rimIntensity ?? 0.45,
  );
  rimLight.position.set(-14, 10, -12);
  scene.add(rimLight);

  return {
    sunLight,
    hemiLight,
    rimLight,
    envMap,
    skyDome,
    dispose() {
      envMap?.dispose?.();
      if (skyDome) {
        skyDome.geometry.dispose();
        skyDome.material.map?.dispose();
        skyDome.material.dispose();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Procedural PBR Materials (Rich Surface Grain + Bump/Relief, Zero External CDN)
// ---------------------------------------------------------------------------

const _materialTextureCache = new Map();

function seededRand(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

function makeCanvasPair(size = 256) {
  const albedo = document.createElement('canvas');
  albedo.width = size;
  albedo.height = size;
  const bump = document.createElement('canvas');
  bump.width = size;
  bump.height = size;
  return {
    albedo,
    bump,
    ctx: albedo.getContext('2d'),
    bctx: bump.getContext('2d'),
  };
}

function finalizeTexturePair(albedoCanvas, bumpCanvas, repeat) {
  const map = new THREE.CanvasTexture(albedoCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  if (THREE.SRGBColorSpace) map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.anisotropy = 4;

  const repX = Array.isArray(repeat) ? repeat[0] : (repeat ?? 1);
  const repY = Array.isArray(repeat) ? repeat[1] : (repeat ?? 1);
  map.repeat.set(repX, repY);
  bumpMap.repeat.set(repX, repY);
  return { map, bumpMap };
}

function parseHexToRgb(hex, fallback = [140, 140, 140]) {
  try {
    const c = new THREE.Color(hex);
    return [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255)];
  } catch {
    return fallback;
  }
}

function shadeRgb(rgb, delta) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return `rgb(${clamp(rgb[0] + delta)},${clamp(rgb[1] + delta)},${clamp(rgb[2] + delta)})`;
}

export function createProceduralMaterial(type = 'concrete', options = {}) {
  const normType = String(type || 'concrete').toLowerCase();
  const repeat = options.repeat ?? 1;

  // Physical glass / water materials don't need heavy opaque textures
  if (normType === 'glass') {
    return new THREE.MeshPhysicalMaterial({
      color: options.color ?? 0xdbeafe,
      roughness: options.roughness ?? 0.08,
      metalness: options.metalness ?? 0.05,
      transmission: options.transmission ?? 0.65,
      transparent: true,
      opacity: options.opacity ?? 0.42,
      ior: 1.48,
      reflectivity: 0.9,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
      side: options.side ?? THREE.FrontSide,
    });
  }

  if (normType === 'water') {
    return new THREE.MeshPhysicalMaterial({
      color: options.color ?? 0x0ea5e9,
      roughness: options.roughness ?? 0.12,
      metalness: 0.1,
      transparent: true,
      opacity: options.opacity ?? 0.78,
      clearcoat: 0.9,
      clearcoatRoughness: 0.1,
    });
  }

  const defaultColors = {
    wood: '#8b5e3c',
    bark: '#5c402c',
    metal: '#94a3b8',
    'brushed-metal': '#9ca3af',
    concrete: '#64748b',
    stone: '#78716c',
    brick: '#9a4332',
    tile: '#334155',
    'lab-floor': '#1e293b',
    grass: '#4d7c3f',
    terrain: '#5c6b43',
    foliage: '#3f7d3a',
    sand: '#c9b07a',
    soil: '#5b4230',
    fabric: '#3b4c6b',
    leather: '#4b3326',
    circuit: '#14532d',
    plastic: '#475569',
    ceramic: '#e2e8f0',
  };

  const baseColorHex = options.color ?? defaultColors[normType] ?? '#64748b';
  const cacheKey = `${normType}|${baseColorHex}|${JSON.stringify(repeat)}`;
  let texPair = _materialTextureCache.get(cacheKey);

  if (!texPair) {
    const size = 256;
    const { albedo, bump, ctx, bctx } = makeCanvasPair(size);
    const rgb = parseHexToRgb(baseColorHex);
    const rand = seededRand(cacheKey.split('').reduce((a, c) => a + c.charCodeAt(0) * 31, 17));

    ctx.fillStyle = shadeRgb(rgb, 0);
    ctx.fillRect(0, 0, size, size);
    bctx.fillStyle = '#808080';
    bctx.fillRect(0, 0, size, size);

    if (normType === 'wood' || normType === 'bark') {
      const fibers = normType === 'bark' ? 140 : 90;
      for (let i = 0; i < fibers; i++) {
        const y = rand() * size;
        const delta = (rand() - 0.5) * (normType === 'bark' ? 52 : 34);
        ctx.strokeStyle = shadeRgb(rgb, delta);
        ctx.lineWidth = 1 + rand() * (normType === 'bark' ? 4 : 2.5);
        ctx.beginPath();
        ctx.moveTo(0, y);
        const amp = 2 + rand() * 5;
        for (let x = 0; x <= size; x += 32) {
          ctx.lineTo(x, y + Math.sin(x * 0.03 + i) * amp);
        }
        ctx.stroke();

        const bVal = Math.round(128 + delta * 1.4);
        bctx.strokeStyle = `rgb(${bVal},${bVal},${bVal})`;
        bctx.lineWidth = ctx.lineWidth;
        bctx.stroke();
      }
      if (normType === 'wood') {
        // Subtle plank seams
        ctx.strokeStyle = shadeRgb(rgb, -42);
        ctx.lineWidth = 2;
        bctx.strokeStyle = '#303030';
        bctx.lineWidth = 2;
        for (let py = 64; py < size; py += 64) {
          ctx.beginPath(); ctx.moveTo(0, py); ctx.lineTo(size, py); ctx.stroke();
          bctx.beginPath(); bctx.moveTo(0, py); bctx.lineTo(size, py); bctx.stroke();
        }
      }
    } else if (normType === 'metal' || normType === 'brushed-metal') {
      for (let y = 0; y < size; y += 2) {
        const d = (rand() - 0.5) * 24;
        ctx.fillStyle = shadeRgb(rgb, d);
        ctx.fillRect(0, y, size, 2);
        const bv = Math.round(128 + d * 1.6);
        bctx.fillStyle = `rgb(${bv},${bv},${bv})`;
        bctx.fillRect(0, y, size, 2);
      }
      // Subtle riveted edge trim
      ctx.strokeStyle = shadeRgb(rgb, -24);
      ctx.lineWidth = 3;
      ctx.strokeRect(2, 2, size - 4, size - 4);
    } else if (normType === 'tile' || normType === 'lab-floor') {
      const cells = 4;
      const step = size / cells;
      for (let gx = 0; gx < cells; gx++) {
        for (let gy = 0; gy < cells; gy++) {
          const d = (rand() - 0.5) * 14;
          ctx.fillStyle = shadeRgb(rgb, d);
          ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
          // Micro speckle
          for (let s = 0; s < 18; s++) {
            ctx.fillStyle = shadeRgb(rgb, d + (rand() - 0.5) * 18);
            ctx.fillRect(gx * step + 3 + rand() * (step - 6), gy * step + 3 + rand() * (step - 6), 2, 2);
          }
        }
      }
      ctx.strokeStyle = shadeRgb(rgb, -32);
      ctx.lineWidth = 3;
      bctx.strokeStyle = '#282828';
      bctx.lineWidth = 4;
      for (let i = 0; i <= cells; i++) {
        const p = i * step;
        ctx.beginPath(); ctx.moveTo(p, 0); ctx.lineTo(p, size); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, p); ctx.lineTo(size, p); ctx.stroke();
        bctx.beginPath(); bctx.moveTo(p, 0); bctx.lineTo(p, size); bctx.stroke();
        bctx.beginPath(); bctx.moveTo(0, p); bctx.lineTo(size, p); bctx.stroke();
      }
    } else if (normType === 'brick') {
      const rows = 8;
      const cols = 4;
      const rh = size / rows;
      const cw = size / cols;
      ctx.fillStyle = '#cbd5e1';
      ctx.fillRect(0, 0, size, size);
      bctx.fillStyle = '#3a3a3a';
      bctx.fillRect(0, 0, size, size);
      for (let r = 0; r < rows; r++) {
        const offset = (r % 2) * (cw * 0.5);
        for (let c = -1; c <= cols; c++) {
          const x = c * cw + offset + 3;
          const y = r * rh + 3;
          const d = (rand() - 0.5) * 32;
          ctx.fillStyle = shadeRgb(rgb, d);
          ctx.fillRect(x, y, cw - 6, rh - 6);
          bctx.fillStyle = `rgb(${Math.round(190 + d)},${Math.round(190 + d)},${Math.round(190 + d)})`;
          bctx.fillRect(x, y, cw - 6, rh - 6);
        }
      }
    } else if (normType === 'circuit') {
      // Realistic PCB board with copper traces & gold pads
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 2;
      bctx.strokeStyle = '#c8c8c8';
      bctx.lineWidth = 2;
      for (let i = 0; i < 24; i++) {
        const x1 = Math.floor(rand() * 16) * 16 + 8;
        const y1 = Math.floor(rand() * 16) * 16 + 8;
        const x2 = x1 + (Math.floor(rand() * 5) - 2) * 16;
        const y2 = y1 + (Math.floor(rand() * 5) - 2) * 16;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y1); ctx.lineTo(x2, y2); ctx.stroke();
        bctx.beginPath(); bctx.moveTo(x1, y1); bctx.lineTo(x2, y1); bctx.lineTo(x2, y2); bctx.stroke();
        ctx.fillStyle = '#eab308';
        ctx.beginPath(); ctx.arc(x1, y1, 3.5, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(x2, y2, 3.5, 0, Math.PI * 2); ctx.fill();
      }
    } else if (normType === 'fabric' || normType === 'leather') {
      const step = normType === 'fabric' ? 6 : 10;
      for (let x = 0; x < size; x += step) {
        for (let y = 0; y < size; y += step) {
          const d = ((x / step + y / step) % 2 === 0 ? 10 : -10) + (rand() - 0.5) * 12;
          ctx.fillStyle = shadeRgb(rgb, d);
          ctx.fillRect(x, y, step - 1, step - 1);
          const bv = Math.round(128 + d * 2);
          bctx.fillStyle = `rgb(${bv},${bv},${bv})`;
          bctx.fillRect(x, y, step - 1, step - 1);
        }
      }
    } else {
      // Organic multi-scale grain for concrete, stone, grass, terrain, sand, soil, foliage, plastic, ceramic
      const speckles = normType === 'plastic' || normType === 'ceramic' ? 600 : 2200;
      const spread = normType === 'plastic' || normType === 'ceramic' ? 10 : 34;
      for (let i = 0; i < speckles; i++) {
        const x = rand() * size;
        const y = rand() * size;
        const s = 1 + rand() * (normType === 'stone' || normType === 'grass' ? 6 : 3.5);
        const d = (rand() - 0.5) * spread;
        ctx.fillStyle = shadeRgb(rgb, d);
        ctx.fillRect(x, y, s, s);
        const bv = Math.round(128 + d * 2.2);
        bctx.fillStyle = `rgb(${bv},${bv},${bv})`;
        bctx.fillRect(x, y, s, s);
      }
    }

    texPair = finalizeTexturePair(albedo, bump, repeat);
    _materialTextureCache.set(cacheKey, texPair);
  }

  const pbrDefaults = {
    wood: { roughness: 0.62, metalness: 0.04, bumpScale: 0.02 },
    bark: { roughness: 0.9, metalness: 0.0, bumpScale: 0.045 },
    metal: { roughness: 0.28, metalness: 0.88, bumpScale: 0.012 },
    'brushed-metal': { roughness: 0.34, metalness: 0.84, bumpScale: 0.016 },
    concrete: { roughness: 0.86, metalness: 0.02, bumpScale: 0.025 },
    stone: { roughness: 0.88, metalness: 0.02, bumpScale: 0.038 },
    brick: { roughness: 0.85, metalness: 0.02, bumpScale: 0.04 },
    tile: { roughness: 0.36, metalness: 0.08, bumpScale: 0.015 },
    'lab-floor': { roughness: 0.38, metalness: 0.1, bumpScale: 0.015 },
    grass: { roughness: 0.92, metalness: 0.0, bumpScale: 0.035 },
    terrain: { roughness: 0.9, metalness: 0.0, bumpScale: 0.035 },
    foliage: { roughness: 0.82, metalness: 0.0, bumpScale: 0.03 },
    sand: { roughness: 0.88, metalness: 0.0, bumpScale: 0.025 },
    soil: { roughness: 0.94, metalness: 0.0, bumpScale: 0.035 },
    fabric: { roughness: 0.92, metalness: 0.0, bumpScale: 0.02 },
    leather: { roughness: 0.56, metalness: 0.05, bumpScale: 0.022 },
    circuit: { roughness: 0.35, metalness: 0.32, bumpScale: 0.018 },
    plastic: { roughness: 0.42, metalness: 0.04, bumpScale: 0.006 },
    ceramic: { roughness: 0.22, metalness: 0.05, bumpScale: 0.005 },
  };
  const d = pbrDefaults[normType] || { roughness: 0.72, metalness: 0.08, bumpScale: 0.02 };

  return new THREE.MeshStandardMaterial({
    map: texPair.map,
    bumpMap: texPair.bumpMap,
    bumpScale: options.bumpScale ?? d.bumpScale,
    roughness: options.roughness ?? d.roughness,
    metalness: options.metalness ?? d.metalness,
    emissive: options.emissive ? new THREE.Color(options.emissive) : new THREE.Color(0x000000),
    emissiveIntensity: options.emissiveIntensity ?? 0,
    side: options.side ?? THREE.FrontSide,
  });
}

// ---------------------------------------------------------------------------
// Realistic Procedural 3D Geometry & Prop Helpers
// ---------------------------------------------------------------------------

/**
 * Beveled / chamfered box geometry centered at (0, 0, 0) — replaces harsh sharp BoxGeometry.
 */
export function createRoundedBox(width = 1, height = 1, depth = 1, radius = 0.04, smoothness = 3) {
  const r = Math.min(radius, width * 0.42, height * 0.42, depth * 0.42);
  const w = Math.max(0.001, width - r * 2);
  const h = Math.max(0.001, height - r * 2);
  const d = Math.max(0.001, depth - r * 2);

  const shape = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  shape.moveTo(x, y + r);
  shape.lineTo(x, y + h - r);
  shape.quadraticCurveTo(x, y + h, x + r, y + h);
  shape.lineTo(x + w - r, y + h);
  shape.quadraticCurveTo(x + w, y + h, x + w, y + h - r);
  shape.lineTo(x + w, y + r);
  shape.quadraticCurveTo(x + w, y, x + w - r, y);
  shape.lineTo(x + r, y);
  shape.quadraticCurveTo(x, y, x, y + r);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: d,
    bevelEnabled: true,
    bevelSegments: smoothness,
    steps: 1,
    bevelSize: r,
    bevelThickness: r,
    curveSegments: smoothness * 2,
  });
  geo.center();
  geo.computeVertexNormals();
  return geo;
}

/**
 * Smooth 3D curved wire / cable / pipe / tube along waypoints.
 */
export function createCable(points, radius = 0.022, materialOrOptions = {}) {
  const vecs = (points || []).map((p) =>
    p && p.isVector3 ? p : new THREE.Vector3(p[0], p[1], p[2]),
  );
  if (vecs.length < 2) {
    vecs.push(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0.5, 0));
  }
  const curve = new THREE.CatmullRomCurve3(vecs);
  const segments = Math.max(18, vecs.length * 10);
  const geo = new THREE.TubeGeometry(curve, segments, radius, 10, false);
  const mat =
    materialOrOptions && materialOrOptions.isMaterial
      ? materialOrOptions
      : new THREE.MeshStandardMaterial({
          color: materialOrOptions.color ?? 0xef4444,
          roughness: materialOrOptions.roughness ?? 0.45,
          metalness: materialOrOptions.metalness ?? 0.15,
        });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Realistic multi-part 3D circular analog dial gauge (metallic bezel, scale face, glass cover, movable needle).
 */
export function createDialGauge(options = {}) {
  const radius = options.radius ?? 0.16;
  const min = options.min ?? 0;
  const max = options.max ?? 100;
  const unit = options.unit ?? '';
  const accent = options.accent ?? '#ef4444';

  const group = new THREE.Group();

  const bezelMat = createProceduralMaterial('brushed-metal', { color: '#94a3b8', roughness: 0.26, metalness: 0.88 });
  const housing = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 1.06, radius * 1.08, radius * 0.34, 28),
    bezelMat,
  );
  housing.rotation.x = Math.PI / 2;
  housing.position.z = -radius * 0.14;
  group.add(housing);

  const rim = new THREE.Mesh(new THREE.TorusGeometry(radius, radius * 0.09, 12, 32), bezelMat);
  rim.position.z = radius * 0.03;
  group.add(rim);

  // Dial face texture (ticks & crisp numbers only — authentic analog instrument face)
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  ctx.arc(128, 128, 124, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 4;
  ctx.stroke();

  const ticks = 10;
  for (let i = 0; i <= ticks; i++) {
    const t = i / ticks;
    const angle = Math.PI * 0.78 + t * Math.PI * 1.44;
    const inner = i % 2 === 0 ? 84 : 96;
    ctx.strokeStyle = i >= 8 ? accent : '#1e293b';
    ctx.lineWidth = i % 2 === 0 ? 4 : 2;
    ctx.beginPath();
    ctx.moveTo(128 + Math.cos(angle) * inner, 128 + Math.sin(angle) * inner);
    ctx.lineTo(128 + Math.cos(angle) * 112, 128 + Math.sin(angle) * 112);
    ctx.stroke();
  }
  if (unit) {
    ctx.fillStyle = '#475569';
    ctx.font = 'bold 26px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(unit, 128, 194);
  }
  const faceTex = new THREE.CanvasTexture(canvas);
  if (THREE.SRGBColorSpace) faceTex.colorSpace = THREE.SRGBColorSpace;
  const face = new THREE.Mesh(
    new THREE.CircleGeometry(radius * 0.96, 28),
    new THREE.MeshStandardMaterial({ map: faceTex, roughness: 0.45, metalness: 0.05 }),
  );
  face.position.z = 0.005;
  group.add(face);

  // Movable needle pivot
  const needlePivot = new THREE.Group();
  needlePivot.position.z = 0.016;
  const needle = new THREE.Mesh(
    new THREE.BoxGeometry(radius * 0.05, radius * 0.72, radius * 0.025),
    new THREE.MeshStandardMaterial({ color: accent, roughness: 0.35, metalness: 0.2 }),
  );
  needle.position.y = radius * 0.28;
  needlePivot.add(needle);

  const cap = new THREE.Mesh(
    new THREE.CylinderGeometry(radius * 0.11, radius * 0.11, radius * 0.05, 16),
    bezelMat,
  );
  cap.rotation.x = Math.PI / 2;
  needlePivot.add(cap);
  group.add(needlePivot);

  // Translucent glass cover
  const glass = new THREE.Mesh(
    new THREE.CircleGeometry(radius * 0.98, 28),
    createProceduralMaterial('glass', { opacity: 0.24 }),
  );
  glass.position.z = radius * 0.05;
  group.add(glass);

  enableShadows(group, true, true);

  const setValue = (val) => {
    const clamped = Math.max(min, Math.min(max, Number(val) || 0));
    const t = max > min ? (clamped - min) / (max - min) : 0;
    // Rotate needle from -130deg to +130deg
    needlePivot.rotation.z = (0.72 - t * 1.44) * Math.PI;
  };
  setValue(options.value ?? min);

  return { group, setValue };
}

/**
 * Multi-part organic 3D tree (tapered bark trunk, angled branches, layered foliage clusters).
 */
export function createTree(options = {}) {
  const height = options.height ?? 5.2;
  const seed = options.seed ?? Math.round(height * 137);
  const rand = seededRand(seed);
  const group = new THREE.Group();

  const barkMat = createProceduralMaterial('bark', { color: options.barkColor || '#5c402c', repeat: [1, 3] });
  const leafMat = createProceduralMaterial('foliage', { color: options.leafColor || '#3a7a36', repeat: 2 });

  const trunkH = height * 0.56;
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(height * 0.045, height * 0.095, trunkH, 10),
    barkMat,
  );
  trunk.position.y = trunkH / 2;
  group.add(trunk);

  // Branches + organic foliage puffs
  const clusterCount = 6;
  for (let i = 0; i < clusterCount; i++) {
    const angle = (i / clusterCount) * Math.PI * 2 + rand() * 0.5;
    const dist = i === 0 ? 0 : height * (0.12 + rand() * 0.14);
    const cy = trunkH + (i === 0 ? height * 0.22 : height * (0.04 + rand() * 0.18));
    const r = height * (i === 0 ? 0.24 : 0.16 + rand() * 0.08);

    if (i > 0) {
      const branch = new THREE.Mesh(
        new THREE.CylinderGeometry(height * 0.018, height * 0.032, dist * 1.35, 6),
        barkMat,
      );
      branch.position.set(Math.cos(angle) * dist * 0.45, trunkH * 0.85, Math.sin(angle) * dist * 0.45);
      branch.rotation.z = -Math.cos(angle) * 0.55;
      branch.rotation.x = Math.sin(angle) * 0.55;
      group.add(branch);
    }

    const puffGeo = new THREE.DodecahedronGeometry(r, 1);
    const pos = puffGeo.attributes.position;
    for (let v = 0; v < pos.count; v++) {
      const n = 0.84 + rand() * 0.32;
      pos.setXYZ(v, pos.getX(v) * n, pos.getY(v) * (0.78 + rand() * 0.28), pos.getZ(v) * n);
    }
    puffGeo.computeVertexNormals();
    const puff = new THREE.Mesh(puffGeo, leafMat);
    puff.position.set(Math.cos(angle) * dist, cy, Math.sin(angle) * dist);
    group.add(puff);
  }

  enableShadows(group, true, true);
  return group;
}

/**
 * Sculpted displaced 3D stone/boulder prop for natural environments.
 */
export function createRock(options = {}) {
  const radius = options.radius ?? 0.9;
  const rand = seededRand(options.seed ?? Math.round(radius * 911));
  const geo = new THREE.IcosahedronGeometry(radius, 1);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const s = 0.78 + rand() * 0.4;
    pos.setXYZ(i, pos.getX(i) * s, pos.getY(i) * (0.62 + rand() * 0.32), pos.getZ(i) * s);
  }
  geo.computeVertexNormals();
  const mat = createProceduralMaterial('stone', { color: options.color || '#78716c', repeat: 2 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

// ---------------------------------------------------------------------------
// Legacy / Utility Canvas Textures (Backwards Compatible)
// ---------------------------------------------------------------------------

export function createGridTexture(options = {}) {
  const size = options.size ?? 256;
  const bg = options.bg ?? '#0f172a';
  const line = options.line ?? '#1e293b';
  const accent = options.accent ?? '#38bdf8';
  const cells = options.cells ?? 4;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = line;
  ctx.lineWidth = 2;
  const step = size / cells;
  for (let i = 0; i <= cells; i++) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, size);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, p);
    ctx.lineTo(size, p);
    ctx.stroke();
  }
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.25;
  ctx.lineWidth = 3;
  ctx.strokeRect(1.5, 1.5, size - 3, size - 3);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  if (THREE.SRGBColorSpace) tex.colorSpace = THREE.SRGBColorSpace;
  if (options.repeat) {
    tex.repeat.set(options.repeat, options.repeat);
  }
  return tex;
}

export function createSignTexture(title, body = '', options = {}) {
  const w = options.width ?? 512;
  const h = options.height ?? 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = options.bg ?? '#0f172a';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = options.border ?? '#38bdf8';
  ctx.lineWidth = 6;
  ctx.strokeRect(6, 6, w - 12, h - 12);

  ctx.fillStyle = options.titleColor ?? '#38bdf8';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.fillText(String(title || ''), 28, 56, w - 56);

  ctx.fillStyle = options.textColor ?? '#e2e8f0';
  ctx.font = '21px system-ui, sans-serif';
  const words = String(body || '').split(/\s+/);
  let line = '';
  let y = 102;
  const maxWidth = w - 56;
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      ctx.fillText(line, 28, y, maxWidth);
      line = word;
      y += 30;
      if (y > h - 24) break;
    } else {
      line = test;
    }
  }
  if (line && y <= h - 20) {
    ctx.fillText(line, 28, y, maxWidth);
  }

  const tex = new THREE.CanvasTexture(canvas);
  if (THREE.SRGBColorSpace) tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
