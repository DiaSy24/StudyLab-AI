import { Router, type Response } from 'express';
import { z } from 'zod';
import { writeSseEvent } from '../services/activeTurnManager.js';
import type { FreshGameAgentRunner } from '../services/gameOrchestrator.js';
import { GameOrchestrator } from '../services/gameOrchestrator.js';
import { GameStore } from '../services/gameStore.js';
import type { WorkspaceStore } from '../services/workspaceStore.js';

function initSseHeaders(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
}

const generateSchema = z.object({
  model: z.string().max(120).nullable().optional(),
  selectedResourceIds: z.array(z.string()).optional(),
});

const evolveSchema = z.object({
  model: z.string().max(120).nullable().optional(),
  selectedResourceIds: z.array(z.string()).optional(),
  reason: z.string().max(300).optional(),
  checkpoint: z
    .object({
      playerPosition: z.tuple([z.number(), z.number(), z.number()]).optional(),
      playerYaw: z.number().optional(),
      playerPitch: z.number().optional(),
      completedStageIds: z.array(z.string()).optional(),
      inventory: z.array(z.string()).optional(),
      score: z.number().optional(),
      customState: z.record(z.unknown()).optional(),
    })
    .optional(),
  playtimeDeltaSeconds: z.number().min(0).max(3600).optional(),
  events: z
    .array(
      z.object({
        id: z.string().optional(),
        timestamp: z.string().optional(),
        elapsedSeconds: z.number().optional().default(0),
        type: z.string().min(1).max(80),
        stageId: z.string().max(120).optional(),
        concept: z.string().max(160).optional(),
        correct: z.boolean().optional(),
        detail: z.string().max(600).optional(),
        data: z.record(z.unknown()).optional(),
      }),
    )
    .max(200)
    .optional(),
});

const telemetrySchema = z.object({
  playtimeDeltaSeconds: z.number().min(0).max(3600).optional(),
  completedStageIds: z.array(z.string()).optional(),
  checkpoint: z
    .object({
      playerPosition: z.tuple([z.number(), z.number(), z.number()]).optional(),
      playerYaw: z.number().optional(),
      playerPitch: z.number().optional(),
      completedStageIds: z.array(z.string()).optional(),
      inventory: z.array(z.string()).optional(),
      score: z.number().optional(),
      customState: z.record(z.unknown()).optional(),
    })
    .optional(),
  events: z
    .array(
      z.object({
        id: z.string().optional(),
        timestamp: z.string().optional(),
        elapsedSeconds: z.number().optional().default(0),
        type: z.string().min(1).max(80),
        stageId: z.string().max(120).optional(),
        concept: z.string().max(160).optional(),
        correct: z.boolean().optional(),
        detail: z.string().max(600).optional(),
        data: z.record(z.unknown()).optional(),
      }),
    )
    .max(200)
    .optional(),
});

const repairSchema = z.object({
  runtimeError: z.string().min(1).max(2000),
  model: z.string().max(120).nullable().optional(),
});

const rollbackSchema = z.object({
  version: z.number().int().positive(),
});

export function createGameRouter(
  workspaceStore: WorkspaceStore,
  opts?: { runAgent?: FreshGameAgentRunner },
): { router: Router; gameStore: GameStore; orchestrator: GameOrchestrator } {
  const router = Router();
  const gameStore = new GameStore(workspaceStore);
  const orchestrator = new GameOrchestrator(workspaceStore, gameStore, {
    runAgent: opts?.runAgent,
  });

  // Get current game state, HTML, and any active background job
  router.get('/workspaces/:id/game', async (req, res, next) => {
    try {
      const workspaceId = String(req.params.id);
      const ws = await workspaceStore.getWorkspace(workspaceId);
      if (!ws) {
        res.status(404).json({ error: 'Çalışma alanı bulunamadı.' });
        return;
      }
      const [game, html] = await Promise.all([
        gameStore.getGameState(workspaceId),
        gameStore.getGameHtml(workspaceId),
      ]);
      res.json({
        game,
        html,
        activeJob: orchestrator.getActiveJob(workspaceId),
      });
    } catch (err) {
      next(err);
    }
  });

  // Re-attach to an in-progress generation / evolution / repair job via SSE
  router.get('/workspaces/:id/game/stream', async (req, res) => {
    const workspaceId = String(req.params.id);
    const ws = await workspaceStore.getWorkspace(workspaceId);
    if (!ws) {
      res.status(404).json({ error: 'Çalışma alanı bulunamadı.' });
      return;
    }
    initSseHeaders(res);
    const attached = orchestrator.subscribe(workspaceId, res, true);
    if (!attached) {
      writeSseEvent(res, 'sync', { needReload: true });
      res.end();
    }
  });

  // Generate initial 3D first-person game (fresh agent session)
  router.post('/workspaces/:id/game/generate', async (req, res) => {
    const workspaceId = String(req.params.id);
    const ws = await workspaceStore.getWorkspace(workspaceId);
    if (!ws) {
      res.status(404).json({ error: 'Çalışma alanı bulunamadı.' });
      return;
    }
    const parsed = generateSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Geçersiz oyun isteği.' });
      return;
    }

    initSseHeaders(res);
    try {
      await orchestrator.startJob({
        workspaceId,
        mode: 'generate',
        model: parsed.data.model,
        selectedResourceIds: parsed.data.selectedResourceIds,
        res,
      });
    } catch (err) {
      writeSseEvent(res, 'error', {
        error: err instanceof Error ? err.message : 'Oyun üretimi başlatılamadı.',
      });
      res.end();
    }
  });

  // Save gameplay telemetry and player checkpoint
  router.post('/workspaces/:id/game/telemetry', async (req, res, next) => {
    try {
      const workspaceId = String(req.params.id);
      const ws = await workspaceStore.getWorkspace(workspaceId);
      if (!ws) {
        res.status(404).json({ error: 'Çalışma alanı bulunamadı.' });
        return;
      }
      const parsed = telemetrySchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Geçersiz telemetri.' });
        return;
      }
      const updated = await gameStore.recordTelemetryAndCheckpoint(workspaceId, parsed.data);
      if (!updated) {
        res.status(404).json({ error: 'Bu çalışma alanında henüz oluşturulmuş bir oyun yok.' });
        return;
      }
      res.json({ game: updated });
    } catch (err) {
      next(err);
    }
  });

  // Trigger a fresh background agent to evaluate gameplay and evolve the game seamlessly
  router.post('/workspaces/:id/game/evolve', async (req, res) => {
    const workspaceId = String(req.params.id);
    const ws = await workspaceStore.getWorkspace(workspaceId);
    if (!ws) {
      res.status(404).json({ error: 'Çalışma alanı bulunamadı.' });
      return;
    }
    const parsed = evolveSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Geçersiz geliştirme isteği.' });
      return;
    }

    const existing = await gameStore.getGameState(workspaceId);
    if (!existing) {
      res.status(404).json({ error: 'Geliştirilecek mevcut oyun bulunamadı.' });
      return;
    }

    // Flush latest telemetry + checkpoint before spawning the fresh evaluation agent
    if (
      parsed.data.checkpoint ||
      (parsed.data.events && parsed.data.events.length > 0) ||
      parsed.data.playtimeDeltaSeconds
    ) {
      await gameStore.recordTelemetryAndCheckpoint(workspaceId, {
        checkpoint: parsed.data.checkpoint,
        events: parsed.data.events,
        playtimeDeltaSeconds: parsed.data.playtimeDeltaSeconds,
      });
    }

    initSseHeaders(res);
    try {
      await orchestrator.startJob({
        workspaceId,
        mode: 'evolve',
        model: parsed.data.model,
        selectedResourceIds: parsed.data.selectedResourceIds,
        reason: parsed.data.reason,
        res,
      });
    } catch (err) {
      writeSseEvent(res, 'error', {
        error: err instanceof Error ? err.message : 'Oyun geliştirme başlatılamadı.',
      });
      res.end();
    }
  });

  // Repair runtime JS/WebGL error with a fresh agent session
  router.post('/workspaces/:id/game/repair', async (req, res) => {
    const workspaceId = String(req.params.id);
    const ws = await workspaceStore.getWorkspace(workspaceId);
    if (!ws) {
      res.status(404).json({ error: 'Çalışma alanı bulunamadı.' });
      return;
    }
    const parsed = repairSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Geçersiz onarım isteği.' });
      return;
    }

    initSseHeaders(res);
    try {
      await orchestrator.startJob({
        workspaceId,
        mode: 'repair',
        model: parsed.data.model,
        runtimeError: parsed.data.runtimeError,
        res,
      });
    } catch (err) {
      writeSseEvent(res, 'error', {
        error: err instanceof Error ? err.message : 'Oyun onarımı başlatılamadı.',
      });
      res.end();
    }
  });

  // Abort active game agent job
  router.post('/workspaces/:id/game/abort', async (req, res) => {
    const workspaceId = String(req.params.id);
    const aborted = orchestrator.abort(workspaceId);
    res.json({ aborted });
  });

  // Rollback to a previous saved version
  router.post('/workspaces/:id/game/rollback', async (req, res, next) => {
    try {
      const workspaceId = String(req.params.id);
      const parsed = rollbackSchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({ error: 'Geçerli bir sürüm numarası gerekli.' });
        return;
      }
      const game = await gameStore.rollbackVersion(workspaceId, parsed.data.version);
      if (!game) {
        res.status(404).json({ error: 'İstenen oyun sürümü bulunamadı.' });
        return;
      }
      const html = await gameStore.getGameHtml(workspaceId);
      res.json({ game, html });
    } catch (err) {
      next(err);
    }
  });

  // Reset / delete game data for this workspace
  router.delete('/workspaces/:id/game', async (req, res, next) => {
    try {
      const workspaceId = String(req.params.id);
      const ws = await workspaceStore.getWorkspace(workspaceId);
      if (!ws) {
        res.status(404).json({ error: 'Çalışma alanı bulunamadı.' });
        return;
      }
      orchestrator.abort(workspaceId);
      await gameStore.resetGame(workspaceId);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return { router, gameStore, orchestrator };
}
