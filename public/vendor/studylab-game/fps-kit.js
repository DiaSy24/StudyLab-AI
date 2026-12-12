/**
 * StudyLab AI — Yerleşik 3B Birinci Şahıs (FPS) Fizik, Çarpışma ve Etkileşim SDK'sı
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
    this._hoveredInteractable = null;
    this._dragging = false;
    this._lastPointer = { x: 0, y: 0 };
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
      id: config.id || `int-${this._interactables.length + 1}`,
      object: object3D,
      label: config.label || 'Etkileşime Gir',
      maxDistance: config.maxDistance ?? 4.8,
      onInteract: config.onInteract || (() => {}),
      enabled: config.enabled !== false,
    };
    this._interactables.push(entry);
    return entry;
  }

  unregisterInteractable(objectOrEntry) {
    this._interactables = this._interactables.filter(
      (i) => i !== objectOrEntry && i.object !== objectOrEntry,
    );
  }

  updateInteractableLabel(objectOrEntry, label) {
    const found = this._interactables.find(
      (i) => i === objectOrEntry || i.object === objectOrEntry,
    );
    if (found) found.label = label;
  }

  getHoveredInteractable() {
    return this._hoveredInteractable;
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
        border: 2px solid rgba(255,255,255,0.85);
        border-radius: 999px; pointer-events: none; z-index: 900;
        box-shadow: 0 0 8px rgba(15,23,42,0.85);
        transition: transform 0.12s ease, border-color 0.12s ease;
      }
      #studylab-fps-crosshair.active {
        transform: scale(1.45);
        border-color: #38bdf8;
        background: rgba(56,189,248,0.28);
      }
      #studylab-fps-prompt {
        position: fixed; left: 50%; top: calc(50% + 22px);
        transform: translateX(-50%);
        padding: 6px 12px; border-radius: 10px;
        background: rgba(15,23,42,0.86);
        border: 1px solid rgba(56,189,248,0.55);
        color: #f8fafc; font: 600 12px/1.3 system-ui, sans-serif;
        pointer-events: none; z-index: 901; display: none;
        backdrop-filter: blur(6px); white-space: nowrap;
        box-shadow: 0 8px 24px rgba(0,0,0,0.45);
      }
      #studylab-fps-prompt kbd {
        display: inline-block; padding: 1px 6px; margin-right: 6px;
        border-radius: 5px; background: rgba(56,189,248,0.25);
        border: 1px solid rgba(56,189,248,0.6); color: #bae6fd;
        font-family: ui-monospace, monospace; font-size: 11px;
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
    };
    this._onMouseMove = (e) => {
      if (!this.enabled) return;
      if (this.isLocked) {
        this.yaw -= e.movementX * this.sensitivity;
        this.pitch -= e.movementY * this.sensitivity;
        this.pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, this.pitch));
      } else if (this._dragging) {
        const dx = e.clientX - this._lastPointer.x;
        const dy = e.clientY - this._lastPointer.y;
        this._lastPointer = { x: e.clientX, y: e.clientY };
        this.yaw -= dx * this.sensitivity * 1.4;
        this.pitch -= dy * this.sensitivity * 1.4;
        this.pitch = Math.max(-Math.PI / 2 + 0.05, Math.min(Math.PI / 2 - 0.05, this.pitch));
      }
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

  _updateInteractionRaycast() {
    if (this._interactables.length === 0) {
      this._hoveredInteractable = null;
      if (this._crosshairEl) this._crosshairEl.classList.remove('active');
      if (this._promptEl) this._promptEl.style.display = 'none';
      return;
    }

    const activeObjects = [];
    const ownerMap = new Map();
    for (const entry of this._interactables) {
      if (!entry.enabled || !entry.object || !entry.object.visible) continue;
      activeObjects.push(entry.object);
      entry.object.traverse((child) => ownerMap.set(child, entry));
    }

    this._raycaster.setFromCamera(this._centerNDC, this.camera);
    const hits = this._raycaster.intersectObjects(activeObjects, true);
    let best = null;
    for (const hit of hits) {
      const entry = ownerMap.get(hit.object);
      if (entry && hit.distance <= entry.maxDistance) {
        best = { entry, hit };
        break;
      }
    }

    this._hoveredInteractable = best;
    if (this._crosshairEl) {
      this._crosshairEl.classList.toggle('active', Boolean(best));
    }
    if (this._promptEl) {
      if (best) {
        this._promptEl.innerHTML = `<kbd>E</kbd>${escapeHtml(best.entry.label)}`;
        this._promptEl.style.display = 'block';
      } else {
        this._promptEl.style.display = 'none';
      }
    }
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
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    window.removeEventListener('mousemove', this._onMouseMove);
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

  return new THREE.CanvasTexture(canvas);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
