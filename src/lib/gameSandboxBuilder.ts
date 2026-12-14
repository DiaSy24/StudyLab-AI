import type { GameCheckpointState, GameStageInfo } from '../types/study';

export interface GameInitialBridgeState {
  version: number;
  isEvolutionReload: boolean;
  customControls?: boolean;
  evolutionSummary?: string;
  addedFeatures?: string[];
  checkpoint: GameCheckpointState;
  stages: GameStageInfo[];
}

function safeJsonForInlineScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Wraps an AI-generated 3D Three.js First-Person game HTML with:
 * - Local offline importmap (`three`, `three/addons/`, `studylab/fps-kit`)
 * - Injected checkpoint & stage state (`window.__STUDY_GAME_INITIAL_STATE__`)
 * - `window.StudyGameSDK` for telemetry, checkpointing, live reload handoff,
 *   built-in Turkish guidance bar, toast notifications, and final-stage auto-evolution
 * - WebGL `preserveDrawingBuffer: true` patch for snapshot/annotation support
 */
export function buildGameSandboxedDocument(
  rawHtml: string,
  origin: string,
  initialState: GameInitialBridgeState,
): string {
  const vendorBase = origin || window.location.origin;

  const importMap = `<script type="importmap">
{
  "imports": {
    "three": "${vendorBase}/vendor/three/build/three.module.js",
    "three/addons/": "${vendorBase}/vendor/three/addons/",
    "studylab/fps-kit": "${vendorBase}/vendor/studylab-game/fps-kit.js"
  }
}
</script>`;

  const serializedInitial = safeJsonForInlineScript(initialState);

  const sdkScript = `<script>
(function() {
  // Always keep preserveDrawingBuffer: true on WebGL contexts so screenshots & annotations work
  var origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function(type, attrs) {
    if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
      attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
    }
    return origGetContext.call(this, type, attrs);
  };

  var INITIAL_STATE = ${serializedInitial};
  window.__STUDY_GAME_INITIAL_STATE__ = INITIAL_STATE;

  var startedAtMs = Date.now();
  var liveCheckpoint = Object.assign(
    {
      playerPosition: [0, 0, 4],
      playerYaw: 0,
      playerPitch: 0,
      completedStageIds: [],
      inventory: [],
      score: 0,
      customState: {}
    },
    (INITIAL_STATE && INITIAL_STATE.checkpoint) || {}
  );
  var completedSet = new Set(Array.isArray(liveCheckpoint.completedStageIds) ? liveCheckpoint.completedStageIds : []);
  var manifestStageIds = Array.isArray(INITIAL_STATE && INITIAL_STATE.stages)
    ? INITIAL_STATE.stages.map(function(s) { return s.id; })
    : [];
  var finalTriggeredForVersion = false;
  var beforeReloadCallback = null;
  var lastCheckpointPostMs = 0;

  function elapsedSeconds() {
    return Math.round(((Date.now() - startedAtMs) / 1000) * 10) / 10;
  }

  function postToHost(payload) {
    try {
      window.parent.postMessage(payload, '*');
    } catch (_) {}
  }

  function reportError(msg) {
    postToHost({ type: 'STUDY_GAME_ERROR', message: String(msg || 'Oyun çalıştırma hatası') });
  }

  window.addEventListener('error', function(e) {
    reportError(e.message || 'Çalışma zamanı hatası');
  });
  window.addEventListener('unhandledrejection', function(e) {
    reportError(e.reason && e.reason.message ? e.reason.message : String(e.reason || 'Promise hatası'));
  });

  // Built-in clean Guidance HUD & Toast overlay (positioned bottom-left / bottom-center so top-right stays free for Evolution HUD)
  var hudMounted = false;
  var guidanceEl = null;
  var toastContainerEl = null;

  function ensureHud() {
    if (hudMounted || !document.body) return;
    hudMounted = true;
    var style = document.createElement('style');
    style.textContent = [
      '#studylab-game-guidance {',
      '  position: fixed; left: 16px; bottom: 16px; max-width: 380px;',
      '  padding: 12px 14px; border-radius: 14px;',
      '  background: rgba(15, 23, 42, 0.84);',
      '  border: 1px solid rgba(99, 102, 241, 0.42);',
      '  color: #f1f5f9; font: 400 12px/1.45 system-ui, -apple-system, sans-serif;',
      '  backdrop-filter: blur(10px); z-index: 880; pointer-events: none;',
      '  box-shadow: 0 10px 30px rgba(0,0,0,0.45); display: none;',
      '}',
      '#studylab-game-guidance .sg-head {',
      '  display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px;',
      '}',
      '#studylab-game-guidance .sg-title { font-weight: 700; color: #a5b4fc; font-size: 12px; }',
      '#studylab-game-guidance .sg-progress { font-size: 10px; font-weight: 600; color: #38bdf8; background: rgba(56,189,248,0.16); padding: 2px 7px; border-radius: 999px; }',
      '#studylab-game-guidance .sg-obj { color: #f8fafc; font-weight: 500; }',
      '#studylab-game-guidance .sg-hint { margin-top: 5px; color: #fde68a; font-size: 11px; }',
      '#studylab-game-guidance .sg-ctrl { margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(148,163,184,0.18); color: #94a3b8; font-size: 10.5px; }',
      '#studylab-game-toasts {',
      '  position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%);',
      '  display: flex; flex-direction: column; align-items: center; gap: 8px;',
      '  z-index: 950; pointer-events: none;',
      '}',
      '.sg-toast {',
      '  padding: 9px 16px; border-radius: 12px; font: 600 12.5px/1.35 system-ui, sans-serif;',
      '  color: #f8fafc; background: rgba(15, 23, 42, 0.92);',
      '  border: 1px solid rgba(99, 102, 241, 0.55);',
      '  box-shadow: 0 12px 28px rgba(0,0,0,0.48); backdrop-filter: blur(8px);',
      '  animation: sgToastIn 0.22s ease-out;',
      '}',
      '.sg-toast.success { border-color: rgba(16, 185, 129, 0.7); color: #d1fae5; }',
      '.sg-toast.warn { border-color: rgba(245, 158, 11, 0.75); color: #fef3c7; }',
      '@keyframes sgToastIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }'
    ].join('\\n');
    document.head.appendChild(style);

    guidanceEl = document.createElement('div');
    guidanceEl.id = 'studylab-game-guidance';
    document.body.appendChild(guidanceEl);

    toastContainerEl = document.createElement('div');
    toastContainerEl.id = 'studylab-game-toasts';
    document.body.appendChild(toastContainerEl);
  }

  function escapeText(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function mergeCheckpoint(partial) {
    if (!partial || typeof partial !== 'object') return liveCheckpoint;
    if (Array.isArray(partial.playerPosition) && partial.playerPosition.length >= 3) {
      liveCheckpoint.playerPosition = partial.playerPosition.slice(0, 3).map(Number);
    } else if (Array.isArray(partial.position) && partial.position.length >= 3) {
      liveCheckpoint.playerPosition = partial.position.slice(0, 3).map(Number);
    }
    if (typeof partial.playerYaw === 'number') liveCheckpoint.playerYaw = partial.playerYaw;
    else if (typeof partial.yaw === 'number') liveCheckpoint.playerYaw = partial.yaw;
    if (typeof partial.playerPitch === 'number') liveCheckpoint.playerPitch = partial.playerPitch;
    else if (typeof partial.pitch === 'number') liveCheckpoint.playerPitch = partial.pitch;
    if (Array.isArray(partial.completedStageIds)) {
      partial.completedStageIds.forEach(function(id) { if (id) completedSet.add(String(id)); });
    }
    if (Array.isArray(partial.inventory)) liveCheckpoint.inventory = partial.inventory.slice(0, 50);
    if (typeof partial.score === 'number') liveCheckpoint.score = partial.score;
    if (partial.customState && typeof partial.customState === 'object') {
      liveCheckpoint.customState = Object.assign({}, liveCheckpoint.customState || {}, partial.customState);
    }
    liveCheckpoint.completedStageIds = Array.from(completedSet);
    liveCheckpoint.updatedAt = new Date().toISOString();
    return liveCheckpoint;
  }

  function collectLatestCheckpoint() {
    if (typeof beforeReloadCallback === 'function') {
      try {
        var fresh = beforeReloadCallback();
        if (fresh && typeof fresh === 'object') mergeCheckpoint(fresh);
      } catch (_) {}
    }
    return Object.assign({}, liveCheckpoint, {
      completedStageIds: Array.from(completedSet),
      updatedAt: new Date().toISOString()
    });
  }

  var StudyGameSDK = {
    getInitialState: function() {
      return INITIAL_STATE;
    },

    onBeforeReload: function(cb) {
      if (typeof cb === 'function') beforeReloadCallback = cb;
    },

    saveCheckpoint: function(partial, immediate) {
      var cp = mergeCheckpoint(partial);
      var now = Date.now();
      if (immediate || now - lastCheckpointPostMs >= 1500) {
        lastCheckpointPostMs = now;
        postToHost({ type: 'STUDY_GAME_CHECKPOINT', checkpoint: cp });
      }
      return cp;
    },

    trackEvent: function(eventType, payload) {
      var p = payload || {};
      postToHost({
        type: 'STUDY_GAME_TELEMETRY',
        event: {
          type: String(eventType || 'interaction'),
          elapsedSeconds: elapsedSeconds(),
          stageId: p.stageId ? String(p.stageId) : undefined,
          concept: p.concept ? String(p.concept) : undefined,
          correct: typeof p.correct === 'boolean' ? p.correct : undefined,
          detail: p.detail ? String(p.detail).slice(0, 500) : undefined,
          data: p.data && typeof p.data === 'object' ? p.data : undefined
        }
      });
    },

    recordAttempt: function(info) {
      var p = info || {};
      postToHost({
        type: 'STUDY_GAME_TELEMETRY',
        event: {
          type: 'attempt',
          elapsedSeconds: elapsedSeconds(),
          stageId: p.stageId ? String(p.stageId) : undefined,
          concept: p.concept ? String(p.concept) : undefined,
          correct: Boolean(p.correct),
          detail: p.detail || p.prompt ? String(p.detail || p.prompt).slice(0, 500) : undefined,
          data: typeof p.durationSec === 'number' ? { durationSec: p.durationSec } : undefined
        }
      });
    },

    completeStage: function(stageId, opts) {
      var id = String(stageId || '');
      var o = opts || {};
      if (id) completedSet.add(id);
      var cp = collectLatestCheckpoint();
      postToHost({
        type: 'STUDY_GAME_STAGE_COMPLETE',
        stageId: id,
        concept: o.concept ? String(o.concept) : undefined,
        summary: o.summary ? String(o.summary) : undefined,
        elapsedSeconds: elapsedSeconds(),
        checkpoint: cp
      });

      var allManifestDone =
        manifestStageIds.length > 0 &&
        manifestStageIds.every(function(mid) { return completedSet.has(mid); });

      if (!finalTriggeredForVersion && (o.isFinalStage === true || allManifestDone)) {
        finalTriggeredForVersion = true;
        postToHost({
          type: 'STUDY_GAME_FINAL_STAGE_REACHED',
          stageId: id,
          reason: o.summary || 'Oyuncu mevcut son aşamayı tamamladı.',
          checkpoint: cp
        });
      }
    },

    triggerEvolution: function(reason) {
      if (finalTriggeredForVersion) return;
      finalTriggeredForVersion = true;
      var cp = collectLatestCheckpoint();
      postToHost({
        type: 'STUDY_GAME_FINAL_STAGE_REACHED',
        reason: String(reason || 'Yeni aşama ve özellikler istendi.'),
        checkpoint: cp
      });
    },

    setGuidance: function(info) {
      ensureHud();
      if (!guidanceEl) return;
      var g = info || {};
      var title = g.stageTitle || 'Aktif Görev';
      var obj = g.objective || '';
      var hint = g.hint || '';
      var ctrl = g.controlsHint || (INITIAL_STATE.customControls ? '' : 'WASD: Yürü • Fare: Bak (Tıkla kilitle / ESC bırak) • E: Etkileşim • Boşluk: Zıpla');
      var prog = g.progressText || (manifestStageIds.length > 0 ? (completedSet.size + '/' + manifestStageIds.length) : '');
      guidanceEl.innerHTML =
        '<div class="sg-head"><span class="sg-title">' + escapeText(title) + '</span>' +
        (prog ? '<span class="sg-progress">' + escapeText(prog) + '</span>' : '') +
        '</div>' +
        (obj ? '<div class="sg-obj">' + escapeText(obj) + '</div>' : '') +
        (hint ? '<div class="sg-hint">💡 ' + escapeText(hint) + '</div>' : '') +
        (ctrl ? '<div class="sg-ctrl">' + escapeText(ctrl) + '</div>' : '');
      guidanceEl.style.display = 'block';
    },

    showToast: function(text, kind) {
      ensureHud();
      if (!toastContainerEl || !text) return;
      var el = document.createElement('div');
      el.className = 'sg-toast ' + (kind === 'success' ? 'success' : kind === 'warn' ? 'warn' : '');
      el.textContent = String(text);
      toastContainerEl.appendChild(el);
      setTimeout(function() {
        el.style.transition = 'opacity 0.25s ease';
        el.style.opacity = '0';
        setTimeout(function() { el.remove(); }, 280);
      }, 4200);
    }
  };

  window.StudyGameSDK = StudyGameSDK;

  // Periodic checkpoint & resize management
  var lastW = -1, lastH = -1;
  function fireResize(force) {
    var w = window.innerWidth, h = window.innerHeight;
    if (!force && w === lastW && h === lastH) return;
    lastW = w; lastH = h;
    try { window.dispatchEvent(new Event('resize')); } catch (_) {}
  }

  window.addEventListener('load', function() {
    ensureHud();
    requestAnimationFrame(function() { fireResize(true); });
    [80, 300, 900].forEach(function(ms) { setTimeout(function() { fireResize(true); }, ms); });
    if (INITIAL_STATE && INITIAL_STATE.isEvolutionReload) {
      var feats = Array.isArray(INITIAL_STATE.addedFeatures) && INITIAL_STATE.addedFeatures.length > 0
        ? INITIAL_STATE.addedFeatures.slice(0, 2).join(' • ')
        : (INITIAL_STATE.evolutionSummary || 'Yeni özellikler ve bölümler eklendi!');
      StudyGameSDK.showToast('✨ Sürüm v' + INITIAL_STATE.version + ' yüklendi: ' + feats, 'success');
    }
  });

  if (typeof ResizeObserver !== 'undefined' && document.documentElement) {
    new ResizeObserver(function() { fireResize(false); }).observe(document.documentElement);
  }

  setInterval(function() {
    var cp = collectLatestCheckpoint();
    postToHost({ type: 'STUDY_GAME_CHECKPOINT', checkpoint: cp });
  }, 5000);

  window.addEventListener('message', function(event) {
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'STUDY_RESIZE') {
      fireResize(true);
      return;
    }
    if (data.type === 'STUDY_GAME_REQUEST_CHECKPOINT') {
      var cp = collectLatestCheckpoint();
      postToHost({
        type: 'STUDY_GAME_CHECKPOINT_REPLY',
        requestId: data.requestId,
        checkpoint: cp
      });
      return;
    }
    if (data.type === 'STUDY_CAPTURE_SNAPSHOT') {
      var reqId = data.requestId;
      try {
        var canvases = Array.from(document.querySelectorAll('canvas'));
        var best = null, bestArea = 0;
        for (var i = 0; i < canvases.length; i++) {
          var area = canvases[i].width * canvases[i].height;
          if (area > bestArea) { bestArea = area; best = canvases[i]; }
        }
        if (best) {
          postToHost({ type: 'STUDY_SNAPSHOT_RESULT', requestId: reqId, dataUrl: best.toDataURL('image/png') });
        } else {
          postToHost({ type: 'STUDY_SNAPSHOT_RESULT', requestId: reqId, dataUrl: null });
        }
      } catch (err) {
        postToHost({ type: 'STUDY_SNAPSHOT_RESULT', requestId: reqId, dataUrl: null, error: String(err) });
      }
    }
  });
})();
</script>`;

  // DOM games may be taller than the stage. Keep their controls reachable on short screens.
  const baseStyle = initialState.customControls
    ? '<style>html,body{width:100%;min-height:100vh;margin:0;background:#0b1120;box-sizing:border-box}</style>'
    : '<style>html,body{width:100%;height:100%;margin:0;overflow:hidden;background:#0b1120;}</style>';
  const trimmed = rawHtml.trim();
  const hasHtmlTag = /<html[\s>]/i.test(trimmed);
  let doc = hasHtmlTag
    ? trimmed
    : `<!doctype html><html lang="tr"><head><meta charset="utf-8" /></head><body>${trimmed}</body></html>`;

  if (/<head[\s>]/i.test(doc)) {
    doc = doc.replace(/<head([^>]*)>/i, `<head$1>\n${baseStyle}\n${importMap}\n${sdkScript}\n`);
  } else {
    doc = `${baseStyle}\n${importMap}\n${sdkScript}\n${doc}`;
  }

  return doc;
}
