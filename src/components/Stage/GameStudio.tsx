import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Clock,
  Compass,
  Cpu,
  Gamepad2,
  History,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Trees,
  Home,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import {
  buildGameSandboxedDocument,
  type GameInitialBridgeState,
} from '../../lib/gameSandboxBuilder';
import type {
  AgyStatus,
  GameActiveJobSnapshot,
  GameCheckpointState,
  GameEvaluationRecord,
  GameJobMode,
  GameProjectState,
  GameTelemetryEvent,
  Workspace,
} from '../../types/study';

export interface GameStudioHandle {
  captureSnapshot: () => Promise<string | null>;
}

interface GameStudioProps {
  workspace: Workspace;
  isActive: boolean;
  agyStatus: AgyStatus | null;
  selectedGameModel: string;
  selectedResourceIds: string[];
  onChangeGameModel: (model: string) => void;
  onStartAnnotate: () => void;
  onOpenAgySetup: () => void;
  onBackgroundBusyChange?: (busy: boolean) => void;
}

interface PendingEvolutionUpdate {
  game: GameProjectState;
  html: string;
  evaluation: GameEvaluationRecord | null;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m} dk ${rem} sn` : `${rem} sn`;
}

export const GameStudio = forwardRef<GameStudioHandle, GameStudioProps>(
  (
    {
      workspace,
      isActive,
      agyStatus,
      selectedGameModel,
      selectedResourceIds,
      onChangeGameModel,
      onStartAnnotate,
      onOpenAgySetup,
      onBackgroundBusyChange,
    },
    ref,
  ) => {
    const iframeRef = useRef<HTMLIFrameElement>(null);
    const frameContainerRef = useRef<HTMLDivElement>(null);
    const streamAbortRef = useRef<AbortController | null>(null);
    const autoStartedRef = useRef(false);
    const evolutionRequestedForVersionRef = useRef<number | null>(null);

    const [loadingInitial, setLoadingInitial] = useState(true);
    const [game, setGame] = useState<GameProjectState | null>(null);
    const [liveHtml, setLiveHtml] = useState<string | null>(null);
    const [iframeKey, setIframeKey] = useState(0);
    const [bridgeState, setBridgeState] = useState<GameInitialBridgeState | null>(null);

    const [activeJob, setActiveJob] = useState<GameActiveJobSnapshot | null>(null);
    const [jobElapsedSec, setJobElapsedSec] = useState(0);
    const [fatalError, setFatalError] = useState<string | null>(null);
    const [evolutionError, setEvolutionError] = useState<string | null>(null);
    const [runtimeError, setRuntimeError] = useState<string | null>(null);

    // Non-blocking pending evolution update + 3-second countdown
    const [pendingUpdate, setPendingUpdate] = useState<PendingEvolutionUpdate | null>(null);
    const [countdownSec, setCountdownSec] = useState<number | null>(null);
    const [countdownPaused, setCountdownPaused] = useState(false);
    const [reloadingFade, setReloadingFade] = useState(false);

    const [fullscreen, setFullscreen] = useState(false);
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [confirmReset, setConfirmReset] = useState(false);
    const toolbarRef = useRef<HTMLDivElement | null>(null);
    const [compactToolbar, setCompactToolbar] = useState(false);

    useEffect(() => {
      const el = toolbarRef.current;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const update = () => {
        const w = el.clientWidth;
        if (w > 0) setCompactToolbar(w < 780);
      };
      update();
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    // Live telemetry & checkpoint buffers
    const pendingEventsRef = useRef<
      Array<Omit<GameTelemetryEvent, 'id' | 'timestamp'> & { id?: string; timestamp?: string }>
    >([]);
    const latestCheckpointRef = useRef<GameCheckpointState | null>(null);
    const lastPlaytimeTickRef = useRef<number>(Date.now());
    const unsubmittedPlaytimeRef = useRef<number>(0);

    const workspaceId = workspace.id;
    const isBusy = Boolean(activeJob);

    useEffect(() => {
      onBackgroundBusyChange?.(isBusy || Boolean(pendingUpdate));
    }, [isBusy, pendingUpdate, onBackgroundBusyChange]);

    // Clean up SSE stream on unmount
    useEffect(() => {
      return () => {
        streamAbortRef.current?.abort();
        streamAbortRef.current = null;
      };
    }, []);

    // Elapsed timer for active background agent job
    useEffect(() => {
      if (!activeJob) {
        setJobElapsedSec(0);
        return;
      }
      const startMs = Date.parse(activeJob.startedAt) || Date.now();
      const tick = () => setJobElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
      tick();
      const timer = window.setInterval(tick, 1000);
      return () => window.clearInterval(timer);
    }, [activeJob]);

    const mountLiveGame = useCallback(
      (
        nextGame: GameProjectState,
        nextHtml: string,
        opts?: {
          isEvolutionReload?: boolean;
          checkpointOverride?: GameCheckpointState;
          evaluation?: GameEvaluationRecord | null;
        },
      ) => {
        const cp = opts?.checkpointOverride || nextGame.checkpoint;
        latestCheckpointRef.current = cp;
        setGame(nextGame);
        setLiveHtml(nextHtml);
        setRuntimeError(null);
        setFatalError(null);
        setEvolutionError(null);
        setBridgeState({
          version: nextGame.version,
          isEvolutionReload: Boolean(opts?.isEvolutionReload),
          evolutionSummary: opts?.evaluation?.summary,
          addedFeatures: opts?.evaluation?.addedFeatures,
          checkpoint: cp,
          stages: nextGame.stages,
        });
        setIframeKey((k) => k + 1);
      },
      [],
    );

    const requestLiveCheckpointFromIframe = useCallback((): Promise<GameCheckpointState | null> => {
      return new Promise((resolve) => {
        const win = iframeRef.current?.contentWindow;
        if (!win) {
          resolve(latestCheckpointRef.current);
          return;
        }
        const requestId = `cp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const timer = window.setTimeout(() => {
          window.removeEventListener('message', onReply);
          resolve(latestCheckpointRef.current);
        }, 450);

        const onReply = (event: MessageEvent) => {
          if (
            event.source === win &&
            event.data?.type === 'STUDY_GAME_CHECKPOINT_REPLY' &&
            event.data.requestId === requestId
          ) {
            window.clearTimeout(timer);
            window.removeEventListener('message', onReply);
            const cp = event.data.checkpoint as GameCheckpointState | undefined;
            if (cp) latestCheckpointRef.current = cp;
            resolve(cp || latestCheckpointRef.current);
          }
        };

        window.addEventListener('message', onReply);
        win.postMessage({ type: 'STUDY_GAME_REQUEST_CHECKPOINT', requestId }, '*');
      });
    }, []);

    const flushTelemetry = useCallback(
      async (extra?: { completedStageIds?: string[]; checkpoint?: GameCheckpointState }) => {
        if (!game) return;
        const events = pendingEventsRef.current.splice(0, pendingEventsRef.current.length);
        const playtimeDeltaSeconds = Number(unsubmittedPlaytimeRef.current.toFixed(1));
        unsubmittedPlaytimeRef.current = 0;
        const checkpoint = extra?.checkpoint || latestCheckpointRef.current || undefined;

        if (
          events.length === 0 &&
          playtimeDeltaSeconds <= 0 &&
          !checkpoint &&
          (!extra?.completedStageIds || extra.completedStageIds.length === 0)
        ) {
          return;
        }

        try {
          const res = await api.sendGameTelemetry(workspaceId, {
            playtimeDeltaSeconds: playtimeDeltaSeconds > 0 ? playtimeDeltaSeconds : undefined,
            completedStageIds: extra?.completedStageIds,
            checkpoint,
            events: events.length > 0 ? events : undefined,
          });
          setGame(res.game);
        } catch {
          // Re-queue events on transient failure
          if (events.length > 0) {
            pendingEventsRef.current = [...events, ...pendingEventsRef.current].slice(-200);
          }
          unsubmittedPlaytimeRef.current += playtimeDeltaSeconds;
        }
      },
      [game, workspaceId],
    );

    // Track active playtime while player is in the 3D world & periodically flush telemetry
    useEffect(() => {
      if (!isActive || !liveHtml || !game) return;
      lastPlaytimeTickRef.current = Date.now();

      const timer = window.setInterval(() => {
        const now = Date.now();
        const dtSec = Math.max(0, (now - lastPlaytimeTickRef.current) / 1000);
        lastPlaytimeTickRef.current = now;
        unsubmittedPlaytimeRef.current += Math.min(dtSec, 15);
        void flushTelemetry();
      }, 8000);

      return () => {
        window.clearInterval(timer);
        const now = Date.now();
        const dtSec = Math.max(0, (now - lastPlaytimeTickRef.current) / 1000);
        unsubmittedPlaytimeRef.current += Math.min(dtSec, 15);
        void flushTelemetry();
      };
    }, [isActive, liveHtml, game?.version, flushTelemetry]);

    const handleStreamHandlers = useCallback(
      (mode: GameJobMode) => ({
        onSnapshot: (snap: GameActiveJobSnapshot) => {
          setActiveJob(snap);
        },
        onStatus: (data: { jobId?: string; mode?: GameJobMode; message: string }) => {
          setActiveJob((prev) => ({
            jobId: data.jobId || prev?.jobId || 'job',
            mode: data.mode || prev?.mode || mode,
            statusMessage: data.message,
            startedAt: prev?.startedAt || new Date().toISOString(),
          }));
        },
        onSync: () => {
          void api.getGame(workspaceId).then((res) => {
            setActiveJob(res.activeJob);
            if (res.game && res.html) {
              mountLiveGame(res.game, res.html);
            }
          });
        },
        onDone: (data: {
          mode?: GameJobMode;
          game: GameProjectState;
          html: string;
          evaluation: GameEvaluationRecord | null;
        }) => {
          setActiveJob(null);
          const finishedMode = data.mode || mode;
          if (finishedMode === 'evolve' && liveHtml) {
            // Smooth 3-second countdown so the player keeps moving and then seamlessly transitions
            setEvolutionError(null);
            setPendingUpdate({
              game: data.game,
              html: data.html,
              evaluation: data.evaluation,
            });
            setCountdownPaused(false);
            setCountdownSec(3);
          } else {
            mountLiveGame(data.game, data.html, {
              isEvolutionReload: finishedMode === 'repair',
              evaluation: data.evaluation,
            });
          }
        },
        onError: (errMsg: string) => {
          setActiveJob(null);
          if (mode === 'evolve' && liveHtml) {
            setEvolutionError(errMsg);
            evolutionRequestedForVersionRef.current = null;
          } else {
            setFatalError(errMsg);
          }
        },
      }),
      [liveHtml, mountLiveGame, workspaceId],
    );

    const startGenerate = useCallback(() => {
      if (agyStatus && !agyStatus.available) {
        setFatalError(agyStatus.error || 'Antigravity CLI (agy) hazır değil.');
        return;
      }
      streamAbortRef.current?.abort();
      const controller = new AbortController();
      streamAbortRef.current = controller;

      setFatalError(null);
      setEvolutionError(null);
      setPendingUpdate(null);
      setCountdownSec(null);
      evolutionRequestedForVersionRef.current = null;

      setActiveJob({
        jobId: 'pending-gen',
        mode: 'generate',
        statusMessage: 'Yeni oyun ajanı başlatılıyor...',
        startedAt: new Date().toISOString(),
      });

      void api.generateGame(
        workspaceId,
        {
          model: selectedGameModel || undefined,
          selectedResourceIds,
        },
        handleStreamHandlers('generate'),
        controller.signal,
      );
    }, [agyStatus, handleStreamHandlers, selectedGameModel, selectedResourceIds, workspaceId]);

    const startEvolve = useCallback(
      async (reason?: string, checkpointFromEvent?: GameCheckpointState) => {
        if (activeJob || !game) return;
        if (agyStatus && !agyStatus.available) {
          setEvolutionError(agyStatus.error || 'Antigravity CLI (agy) hazır değil.');
          return;
        }
        streamAbortRef.current?.abort();
        const controller = new AbortController();
        streamAbortRef.current = controller;

        setEvolutionError(null);
        setPendingUpdate(null);
        setCountdownSec(null);

        const checkpoint =
          checkpointFromEvent || (await requestLiveCheckpointFromIframe()) || game.checkpoint;
        const events = pendingEventsRef.current.splice(0, pendingEventsRef.current.length);
        const playtimeDeltaSeconds = Number(unsubmittedPlaytimeRef.current.toFixed(1));
        unsubmittedPlaytimeRef.current = 0;

        setActiveJob({
          jobId: 'pending-evolve',
          mode: 'evolve',
          statusMessage: 'Oynanış analizi için yeni ajan oturumu açılıyor...',
          startedAt: new Date().toISOString(),
        });

        void api.evolveGame(
          workspaceId,
          {
            model: selectedGameModel || undefined,
            selectedResourceIds,
            reason: reason || 'Son aşama tamamlandı; oynanış değerlendirilip yeni özellikler ekleniyor.',
            checkpoint,
            playtimeDeltaSeconds: playtimeDeltaSeconds > 0 ? playtimeDeltaSeconds : undefined,
            events: events.length > 0 ? events : undefined,
          },
          handleStreamHandlers('evolve'),
          controller.signal,
        );
      },
      [
        activeJob,
        agyStatus,
        game,
        handleStreamHandlers,
        requestLiveCheckpointFromIframe,
        selectedGameModel,
        selectedResourceIds,
        workspaceId,
      ],
    );

    const startRepair = useCallback(() => {
      if (!runtimeError || activeJob) return;
      streamAbortRef.current?.abort();
      const controller = new AbortController();
      streamAbortRef.current = controller;

      setActiveJob({
        jobId: 'pending-repair',
        mode: 'repair',
        statusMessage: 'Onarım ajanı başlatılıyor...',
        startedAt: new Date().toISOString(),
      });

      void api.repairGame(
        workspaceId,
        {
          runtimeError,
          model: selectedGameModel || undefined,
        },
        handleStreamHandlers('repair'),
        controller.signal,
      );
    }, [activeJob, handleStreamHandlers, runtimeError, selectedGameModel, workspaceId]);

    const applyPendingUpdate = useCallback(async () => {
      if (!pendingUpdate) return;
      const update = pendingUpdate;
      setPendingUpdate(null);
      setCountdownSec(null);
      setCountdownPaused(false);

      // Grab the player's latest live position/yaw/pitch right before reloading
      const liveCp = await requestLiveCheckpointFromIframe();
      const mergedCheckpoint: GameCheckpointState = {
        ...update.game.checkpoint,
        ...(liveCp
          ? {
              playerPosition: liveCp.playerPosition,
              playerYaw: liveCp.playerYaw,
              playerPitch: liveCp.playerPitch,
              inventory: liveCp.inventory,
              score: Math.max(update.game.checkpoint.score, liveCp.score || 0),
              customState: {
                ...update.game.checkpoint.customState,
                ...liveCp.customState,
              },
              completedStageIds: Array.from(
                new Set([
                  ...update.game.checkpoint.completedStageIds,
                  ...(liveCp.completedStageIds || []),
                ]),
              ),
              updatedAt: new Date().toISOString(),
            }
          : {}),
      };

      // Persist the exact handoff position so a later refresh also preserves it
      void api
        .sendGameTelemetry(workspaceId, { checkpoint: mergedCheckpoint })
        .catch(() => {});

      setReloadingFade(true);
      window.setTimeout(() => {
        evolutionRequestedForVersionRef.current = null;
        mountLiveGame(
          { ...update.game, checkpoint: mergedCheckpoint },
          update.html,
          {
            isEvolutionReload: true,
            checkpointOverride: mergedCheckpoint,
            evaluation: update.evaluation,
          },
        );
        window.setTimeout(() => setReloadingFade(false), 260);
      }, 220);
    }, [mountLiveGame, pendingUpdate, requestLiveCheckpointFromIframe, workspaceId]);

    // 3-second auto-reload countdown effect
    useEffect(() => {
      if (!pendingUpdate || countdownPaused || countdownSec === null) return;
      if (countdownSec <= 0) {
        void applyPendingUpdate();
        return;
      }
      const timer = window.setTimeout(() => {
        setCountdownSec((prev) => (prev === null ? null : prev - 1));
      }, 1000);
      return () => window.clearTimeout(timer);
    }, [pendingUpdate, countdownPaused, countdownSec, applyPendingUpdate]);

    // Load game state on workspace change; auto-generate if user opened Oyun Modu and none exists
    useEffect(() => {
      let cancelled = false;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      autoStartedRef.current = false;
      evolutionRequestedForVersionRef.current = null;

      setLoadingInitial(true);
      setGame(null);
      setLiveHtml(null);
      setBridgeState(null);
      setActiveJob(null);
      setPendingUpdate(null);
      setCountdownSec(null);
      setFatalError(null);
      setEvolutionError(null);
      setRuntimeError(null);

      void api
        .getGame(workspaceId)
        .then((res) => {
          if (cancelled) return;
          setLoadingInitial(false);
          if (res.game && res.html) {
            mountLiveGame(res.game, res.html);
          } else if (res.game) {
            setGame(res.game);
          }

          if (res.activeJob) {
            setActiveJob(res.activeJob);
            const controller = new AbortController();
            streamAbortRef.current = controller;
            void api.attachGameStream(
              workspaceId,
              handleStreamHandlers(res.activeJob.mode),
              controller.signal,
            );
          }
        })
        .catch((err) => {
          if (cancelled) return;
          setLoadingInitial(false);
          setFatalError(err instanceof Error ? err.message : 'Oyun verileri yüklenemedi.');
        });

      return () => {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workspaceId]);

    // Trigger automatic first-time generation as soon as the Oyun Modu tab becomes active
    useEffect(() => {
      if (
        !isActive ||
        loadingInitial ||
        game ||
        liveHtml ||
        activeJob ||
        fatalError ||
        autoStartedRef.current
      ) {
        return;
      }
      if (agyStatus && !agyStatus.available) return;
      autoStartedRef.current = true;
      startGenerate();
    }, [isActive, loadingInitial, game, liveHtml, activeJob, fatalError, agyStatus, startGenerate]);

    // Listen to postMessage events from the sandboxed 3D game iframe
    useEffect(() => {
      const onMessage = (event: MessageEvent) => {
        if (event.source !== iframeRef.current?.contentWindow) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;

        if (data.type === 'STUDY_GAME_ERROR') {
          setRuntimeError(String(data.message || '3B oyun çalıştırma hatası'));
          return;
        }

        if (data.type === 'STUDY_GAME_CHECKPOINT' && data.checkpoint) {
          latestCheckpointRef.current = data.checkpoint as GameCheckpointState;
          return;
        }

        if (data.type === 'STUDY_GAME_TELEMETRY' && data.event) {
          pendingEventsRef.current.push(data.event);
          if (pendingEventsRef.current.length >= 15) {
            void flushTelemetry();
          }
          return;
        }

        if (data.type === 'STUDY_GAME_STAGE_COMPLETE') {
          const cp = data.checkpoint as GameCheckpointState | undefined;
          if (cp) latestCheckpointRef.current = cp;
          pendingEventsRef.current.push({
            type: 'stage_complete',
            elapsedSeconds: Number(data.elapsedSeconds || 0),
            stageId: data.stageId ? String(data.stageId) : undefined,
            concept: data.concept ? String(data.concept) : undefined,
            detail: data.summary ? String(data.summary) : undefined,
          });
          void flushTelemetry({
            completedStageIds: data.stageId ? [String(data.stageId)] : undefined,
            checkpoint: cp,
          });
          return;
        }

        if (data.type === 'STUDY_GAME_FINAL_STAGE_REACHED') {
          const currentVer = game?.version ?? 0;
          if (
            currentVer > 0 &&
            evolutionRequestedForVersionRef.current !== currentVer &&
            !activeJob
          ) {
            evolutionRequestedForVersionRef.current = currentVer;
            const cp = data.checkpoint as GameCheckpointState | undefined;
            if (cp) latestCheckpointRef.current = cp;
            void startEvolve(
              data.reason ? String(data.reason) : 'Son aşama tamamlandı.',
              cp,
            );
          }
        }
      };

      window.addEventListener('message', onMessage);
      return () => window.removeEventListener('message', onMessage);
    }, [activeJob, flushTelemetry, game?.version, startEvolve]);

    const notifyResize = useCallback(() => {
      iframeRef.current?.contentWindow?.postMessage({ type: 'STUDY_RESIZE' }, '*');
    }, []);

    useEffect(() => {
      const el = frameContainerRef.current;
      if (!el || typeof ResizeObserver === 'undefined') return;
      let raf = 0;
      const ro = new ResizeObserver(() => {
        window.cancelAnimationFrame(raf);
        raf = window.requestAnimationFrame(notifyResize);
      });
      ro.observe(el);
      return () => {
        window.cancelAnimationFrame(raf);
        ro.disconnect();
      };
    }, [notifyResize]);

    useEffect(() => {
      if (isActive) {
        window.setTimeout(notifyResize, 60);
      }
    }, [isActive, notifyResize]);

    useImperativeHandle(ref, () => ({
      captureSnapshot: () =>
        new Promise<string | null>((resolve) => {
          const win = iframeRef.current?.contentWindow;
          if (!win) {
            resolve(null);
            return;
          }
          const requestId = `gsnap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const timer = window.setTimeout(() => {
            window.removeEventListener('message', onReply);
            resolve(null);
          }, 2000);

          const onReply = (event: MessageEvent) => {
            if (event.data?.type === 'STUDY_SNAPSHOT_RESULT' && event.data.requestId === requestId) {
              window.clearTimeout(timer);
              window.removeEventListener('message', onReply);
              resolve(event.data.dataUrl || null);
            }
          };

          window.addEventListener('message', onReply);
          win.postMessage({ type: 'STUDY_CAPTURE_SNAPSHOT', requestId }, '*');
        }),
    }));

    const srcDoc = useMemo(() => {
      if (!liveHtml || !bridgeState) return '';
      return buildGameSandboxedDocument(liveHtml, window.location.origin, bridgeState);
    }, [liveHtml, bridgeState]);

    const handleRollback = async (version: number) => {
      try {
        const res = await api.rollbackGame(workspaceId, version);
        if (res.game && res.html) {
          evolutionRequestedForVersionRef.current = null;
          setPendingUpdate(null);
          setCountdownSec(null);
          mountLiveGame(res.game, res.html);
          setDrawerOpen(false);
        }
      } catch (err) {
        setEvolutionError(err instanceof Error ? err.message : 'Sürüme dönülemedi.');
      }
    };

    const handleResetAndRegenerate = async () => {
      setConfirmReset(false);
      streamAbortRef.current?.abort();
      await api.resetGame(workspaceId);
      setGame(null);
      setLiveHtml(null);
      setBridgeState(null);
      setPendingUpdate(null);
      setCountdownSec(null);
      autoStartedRef.current = true;
      startGenerate();
    };

    const handleAbort = async () => {
      streamAbortRef.current?.abort();
      await api.abortGameJob(workspaceId);
      setActiveJob(null);
      evolutionRequestedForVersionRef.current = null;
    };

    const completedCount = game ? game.stages.filter((s) => s.completed).length : 0;
    const totalStages = game ? game.stages.length : 0;
    const accuracyPct =
      game && game.telemetrySummary.totalAttempts > 0
        ? Math.round(
            (game.telemetrySummary.correctAttempts / game.telemetrySummary.totalAttempts) * 100,
          )
        : null;

    const envLabel =
      game?.environmentType === 'outdoor'
        ? 'Açık Alan'
        : game?.environmentType === 'hybrid'
          ? 'Karma Ortam'
          : 'Kapalı Alan';

    return (
      <div
        className={`flex h-full flex-col bg-slate-950 ${
          fullscreen ? 'fixed inset-0 z-50' : 'relative'
        }`}
      >
        {/* Top Game Studio Toolbar */}
        <div
          ref={toolbarRef}
          className="flex flex-nowrap items-center justify-between gap-2 overflow-hidden border-b border-slate-800/90 bg-slate-900/95 px-3 py-2"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/35">
              <Gamepad2 className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <h3 className="truncate text-xs font-bold text-slate-100">
                  {game?.title || `${workspace.title} — 3B Oyun Modu`}
                </h3>
                {game && (
                  <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-500/30">
                    v{game.version}
                  </span>
                )}
                {game && !compactToolbar && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-300">
                    {game.environmentType === 'outdoor' ? (
                      <Trees className="h-3 w-3 text-emerald-400" />
                    ) : game.environmentType === 'hybrid' ? (
                      <Compass className="h-3 w-3 text-cyan-400" />
                    ) : (
                      <Home className="h-3 w-3 text-indigo-400" />
                    )}
                    {envLabel}
                  </span>
                )}
                {game && totalStages > 0 && (
                  <span className="shrink-0 whitespace-nowrap rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-200 ring-1 ring-indigo-500/30">
                    {completedCount}/{totalStages}{compactToolbar ? '' : ' Görev'}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-nowrap items-center gap-1.5">
            {/* Independent Game AI Model Selector */}
            {agyStatus?.models && agyStatus.models.length > 0 && (
              <div
                className="flex shrink-0 items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/90 px-2 py-1"
                title="Oyun Modu için AI modeli (ana sohbetten bağımsız)"
              >
                <Cpu className="h-3 w-3 shrink-0 text-emerald-400" />
                <select
                  aria-label="Oyun Modu AI Modeli"
                  value={selectedGameModel}
                  onChange={(e) => onChangeGameModel(e.target.value)}
                  className={`${compactToolbar ? 'max-w-[105px]' : 'max-w-[145px]'} bg-transparent text-[11px] font-medium text-slate-200 focus:outline-none`}
                >
                  <option value="" className="bg-slate-900 text-slate-300">
                    Varsayılan Model
                  </option>
                  {agyStatus.models.map((m) => (
                    <option key={m.id} value={m.id} className="bg-slate-900 text-slate-100">
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {liveHtml && (
              <>
                <button
                  type="button"
                  disabled={Boolean(activeJob)}
                  onClick={() => void startEvolve('Kullanıcı yeni özellik ve bölüm genişletmesi istedi.')}
                  title="Oynanışını analiz ettirip oyuna yeni özellik/bölüm eklet (yeni arka plan ajanı)"
                  className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-emerald-500/20 text-xs font-semibold text-emerald-200 ring-1 ring-emerald-500/40 transition hover:bg-emerald-500/30 disabled:opacity-50 ${
                    compactToolbar ? 'p-1.5' : 'px-2.5 py-1.5'
                  }`}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {!compactToolbar && <span>Geliştir</span>}
                </button>

                <button
                  type="button"
                  onClick={() => setDrawerOpen((o) => !o)}
                  title="Oynanış Analizi & Ajan Değerlendirmeleri"
                  className={`flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border text-xs font-medium transition ${
                    compactToolbar ? 'p-1.5' : 'px-2.5 py-1.5'
                  } ${
                    drawerOpen
                      ? 'border-indigo-500/60 bg-indigo-500/20 text-indigo-100'
                      : 'border-slate-700/80 bg-slate-800/80 text-slate-200 hover:bg-slate-800'
                  }`}
                >
                  <BarChart3 className="h-3.5 w-3.5" />
                  {!compactToolbar && <span>Analiz</span>}
                </button>

                <button
                  type="button"
                  onClick={onStartAnnotate}
                  title="Bu 3B Sahneyi Dondur & Hızlı Chat'te İşaretle"
                  className="flex items-center gap-1 rounded-lg bg-rose-500/20 px-2 py-1.5 text-xs font-semibold text-rose-200 ring-1 ring-rose-500/40 transition hover:bg-rose-500/30"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>

                {confirmReset ? (
                  <div className="flex items-center gap-1 rounded-lg bg-rose-500/20 px-2 py-1 ring-1 ring-rose-500/40">
                    <span className="text-[11px] font-medium text-rose-200">Sıfırlansın mı?</span>
                    <button
                      type="button"
                      onClick={() => void handleResetAndRegenerate()}
                      className="rounded bg-rose-500 px-1.5 py-0.5 text-[10px] font-bold text-white hover:bg-rose-400"
                    >
                      Evet
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmReset(false)}
                      className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700"
                    >
                      Vazgeç
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(activeJob)}
                    onClick={() => setConfirmReset(true)}
                    title="Oyunu sıfırla ve baştan oluştur"
                    className="rounded-lg border border-slate-700/80 bg-slate-800/80 p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              title={fullscreen ? 'Küçült' : 'Tam Ekran'}
              onClick={() => setFullscreen((f) => !f)}
              className="rounded-lg border border-slate-700/80 bg-slate-800/80 p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
            >
              {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        {/* Runtime Error Recovery Bar */}
        {runtimeError && liveHtml && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
            <div className="flex min-w-0 items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
              <span className="truncate">3B oyun çalıştırma hatası: {runtimeError}</span>
            </div>
            <div className="flex items-center gap-2">
              {game && game.availableVersions.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    const prevVer =
                      [...game.availableVersions].filter((v) => v < game.version).pop() ??
                      game.availableVersions[0];
                    void handleRollback(prevVer);
                  }}
                  className="rounded-lg border border-amber-400/40 bg-slate-900/80 px-2.5 py-1 text-xs font-medium text-amber-200 hover:bg-slate-800"
                >
                  Önceki Sürüme Dön
                </button>
              )}
              <button
                type="button"
                disabled={Boolean(activeJob)}
                onClick={startRepair}
                className="flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" /> AI ile Otomatik Onar
              </button>
            </div>
          </div>
        )}

        {/* Main Viewport Area */}
        <div ref={frameContainerRef} className="relative flex-1 overflow-hidden bg-slate-950">
          {/* 1. Live 3D Game Iframe */}
          {liveHtml && srcDoc && (
            <iframe
              key={`${workspaceId}-${iframeKey}`}
              ref={iframeRef}
              title={game?.title || '3B Öğrenme Oyunu'}
              srcDoc={srcDoc}
              sandbox="allow-scripts allow-pointer-lock"
              onLoad={() => {
                notifyResize();
                window.setTimeout(notifyResize, 250);
              }}
              className={`h-full w-full border-0 bg-slate-950 transition-opacity duration-200 ${
                reloadingFade ? 'opacity-20' : 'opacity-100'
              }`}
            />
          )}

          {/* 2. Top-Right Floating Non-Blocking Evolution HUD */}
          {liveHtml && activeJob && (activeJob.mode === 'evolve' || activeJob.mode === 'repair') && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-auto absolute top-3 right-3 z-30 flex max-w-xs items-start gap-2.5 rounded-2xl border border-emerald-400/45 bg-slate-950/85 px-3.5 py-2.5 shadow-2xl shadow-emerald-950/50 backdrop-blur-md"
            >
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/40">
                <Loader2 className="h-4 w-4 animate-spin" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-emerald-200">
                    {activeJob.mode === 'repair'
                      ? 'Oyun onarılıyor…'
                      : 'Yeni özellikler ekleniyor…'}
                  </span>
                  <span className="text-[10px] font-mono text-slate-400">
                    {jobElapsedSec}s
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] leading-snug text-slate-300">
                  {activeJob.statusMessage}
                </p>
                <p className="mt-1 text-[10px] text-emerald-300/80">
                  Oynamaya ve keşfetmeye devam edebilirsin.
                </p>
              </div>
              <button
                type="button"
                title="Arka plan ajanını durdur"
                onClick={() => void handleAbort()}
                className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-rose-300"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* 2b. Top-Right 3-Second Auto-Reload Countdown HUD */}
          {liveHtml && pendingUpdate && (
            <div
              role="status"
              aria-live="assertive"
              className="pointer-events-auto absolute top-3 right-3 z-30 flex max-w-sm flex-col gap-2 rounded-2xl border border-emerald-400/60 bg-slate-950/92 px-4 py-3 shadow-2xl shadow-emerald-950/60 backdrop-blur-md"
            >
              <div className="flex items-center gap-2">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-emerald-500/25 text-emerald-300">
                  <Sparkles className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-emerald-200">
                    Yeni özellikler hazır! (v{pendingUpdate.game.version})
                  </div>
                  <div className="text-[11px] text-slate-300">
                    {countdownPaused
                      ? 'Yenileme bekletildi — hazır olunca devam et.'
                      : `${countdownSec ?? 0} sn içinde kaldığın yerden yenileniyor…`}
                  </div>
                </div>
              </div>
              {pendingUpdate.evaluation?.addedFeatures &&
                pendingUpdate.evaluation.addedFeatures.length > 0 && (
                  <p className="line-clamp-2 rounded-lg bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-100/90">
                    {pendingUpdate.evaluation.addedFeatures.slice(0, 2).join(' • ')}
                  </p>
                )}
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setCountdownPaused((p) => !p)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800"
                >
                  {countdownPaused ? 'Geri Sayımı Sürdür' : 'Beklet'}
                </button>
                <button
                  type="button"
                  onClick={() => void applyPendingUpdate()}
                  className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1 text-[11px] font-bold text-slate-950 hover:bg-emerald-400"
                >
                  <RefreshCw className="h-3 w-3" /> Şimdi Yenile
                </button>
              </div>
            </div>
          )}

          {/* 2c. Top-Right Non-Blocking Evolution Error Pill */}
          {liveHtml && evolutionError && !activeJob && !pendingUpdate && (
            <div className="pointer-events-auto absolute top-3 right-3 z-30 flex max-w-xs items-start gap-2 rounded-2xl border border-amber-500/50 bg-slate-950/90 px-3.5 py-2.5 shadow-xl backdrop-blur-md">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-amber-200">
                  Yeni özellik eklenemedi
                </div>
                <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-300">{evolutionError}</p>
                <button
                  type="button"
                  onClick={() => void startEvolve('Önceki geliştirme denemesi yinelendi.')}
                  className="mt-1.5 rounded-md bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-slate-950 hover:bg-amber-400"
                >
                  Tekrar Dene
                </button>
              </div>
              <button
                type="button"
                onClick={() => setEvolutionError(null)}
                className="rounded p-0.5 text-slate-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* 3. Initial Auto-Generation Loading View */}
          {!liveHtml && (loadingInitial || activeJob?.mode === 'generate') && (
            <div className="flex h-full flex-col items-center justify-center gap-5 p-8 text-center">
              <div className="relative flex h-20 w-20 items-center justify-center rounded-3xl bg-gradient-to-br from-emerald-500/25 via-indigo-500/20 to-cyan-500/25 ring-1 ring-emerald-400/40">
                <Gamepad2 className="h-10 w-10 text-emerald-300" />
                <span className="absolute -right-1.5 -bottom-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-slate-950 ring-2 ring-emerald-500/50">
                  <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                </span>
              </div>
              <div className="max-w-md space-y-2">
                <h3 className="text-base font-bold text-white">
                  {loadingInitial
                    ? 'Oyun Modu Yükleniyor...'
                    : '3B Öğrenme Dünyan Oluşturuluyor...'}
                </h3>
                <p className="text-xs leading-relaxed text-emerald-200/90">
                  {activeJob?.statusMessage ||
                    'Yeni bir yapay zeka ajanı ders kaynaklarını inceleyip birinci şahıs Three.js oyununu kurguluyor.'}
                </p>
                <p className="text-[11px] text-slate-400">
                  Kapalı oda veya açık alan seçimi, 3B fizik düzenekleri ve en temel ilk görevler konuya göre otomatik hazırlanır.
                </p>
              </div>
              {activeJob && (
                <div className="flex items-center gap-3">
                  <span className="flex items-center gap-1.5 rounded-full bg-slate-900 px-3 py-1 text-xs font-mono text-slate-300 ring-1 ring-slate-800">
                    <Clock className="h-3.5 w-3.5 text-emerald-400" />
                    {formatDuration(jobElapsedSec)}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleAbort()}
                    className="flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25"
                  >
                    <Square className="h-3 w-3" /> Durdur
                  </button>
                </div>
              )}
            </div>
          )}

          {/* 4. Error / Agy Not Ready Empty State */}
          {!liveHtml && !loadingInitial && !activeJob && (
            <div className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-indigo-500/15 text-indigo-300 ring-1 ring-indigo-500/35">
                <Gamepad2 className="h-8 w-8" />
              </div>
              <div className="max-w-md space-y-1.5">
                <h3 className="text-base font-bold text-white">
                  {fatalError ? 'Oyun Oluşturulamadı' : '3B Oyun Moduna Hazır'}
                </h3>
                <p className="text-xs leading-relaxed text-slate-400">
                  {fatalError ||
                    'Ders kaynaklarına göre birinci şahıs Three.js 3B oyunu hemen oluşturup deneyerek öğrenmeye başlayabilirsin.'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {agyStatus && !agyStatus.available ? (
                  <button
                    type="button"
                    onClick={onOpenAgySetup}
                    className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
                  >
                    Antigravity (agy) Kurulumunu Aç
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={startGenerate}
                    className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 shadow-lg shadow-emerald-500/20 hover:bg-emerald-400"
                  >
                    <Sparkles className="h-4 w-4" /> 3B Oyunu Oluştur
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 5. Progress & AI Agent Evaluation Drawer */}
          {drawerOpen && game && (
            <aside className="absolute top-0 right-0 bottom-0 z-40 flex w-80 max-w-full flex-col border-l border-slate-800 bg-slate-900/95 shadow-2xl backdrop-blur-md">
              <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
                <div className="flex items-center gap-2">
                  <BarChart3 className="h-4 w-4 text-emerald-400" />
                  <h4 className="text-xs font-bold text-white">Oynanış & Ajan Analizi</h4>
                </div>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
                {/* Summary metrics */}
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 text-center">
                    <div className="text-[10px] text-slate-400">Süre</div>
                    <div className="mt-0.5 font-bold text-slate-100">
                      {formatDuration(game.telemetrySummary.totalPlaytimeSeconds)}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 text-center">
                    <div className="text-[10px] text-slate-400">Doğruluk</div>
                    <div className="mt-0.5 font-bold text-emerald-300">
                      {accuracyPct !== null ? `%${accuracyPct}` : '—'}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-2.5 text-center">
                    <div className="text-[10px] text-slate-400">Zorluk</div>
                    <div className="mt-0.5 font-bold text-indigo-300">
                      Seviye {game.difficultyLevel}
                    </div>
                  </div>
                </div>

                {/* Stages */}
                <div>
                  <h5 className="mb-2 text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
                    Görevler ({completedCount}/{totalStages})
                  </h5>
                  <div className="space-y-1.5">
                    {game.stages.map((st) => (
                      <div
                        key={st.id}
                        className={`rounded-xl border p-2.5 ${
                          st.completed
                            ? 'border-emerald-500/30 bg-emerald-500/10'
                            : 'border-slate-800 bg-slate-950/60'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-100">{st.title}</span>
                          {st.completed ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          ) : (
                            <span className="text-[10px] text-slate-500">Sev.{st.difficulty}</span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] text-slate-400">{st.objective}</p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Background Agent Evaluations & Version History */}
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-slate-400 uppercase">
                    <History className="h-3.5 w-3.5" />
                    <span>Ajan Değerlendirme Geçmişi</span>
                  </div>
                  <div className="space-y-2">
                    {[...game.evaluations].reverse().map((ev) => (
                      <div
                        key={`${ev.version}-${ev.createdAt}`}
                        className="rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-emerald-300">
                            Sürüm v{ev.version}
                          </span>
                          {ev.version !== game.version &&
                            game.availableVersions.includes(ev.version) && (
                              <button
                                type="button"
                                onClick={() => void handleRollback(ev.version)}
                                className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-200 hover:bg-indigo-600"
                              >
                                Bu Sürüme Dön
                              </button>
                            )}
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-slate-300">
                          {ev.summary}
                        </p>
                        {ev.addedFeatures.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {ev.addedFeatures.map((f, idx) => (
                              <span
                                key={idx}
                                className="rounded-md bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-200"
                              >
                                + {f}
                              </span>
                            ))}
                          </div>
                        )}
                        {ev.weakConcepts.length > 0 && (
                          <div className="mt-1.5 text-[10px] text-amber-300">
                            Pekiştirilen: {ev.weakConcepts.join(', ')}
                          </div>
                        )}
                        {ev.agyConversationId && (
                          <div className="mt-1.5 font-mono text-[9.5px] text-slate-500">
                            Yeni Ajan Oturumu: {ev.agyConversationId.slice(0, 12)}…
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </aside>
          )}
        </div>
      </div>
    );
  },
);

GameStudio.displayName = 'GameStudio';
