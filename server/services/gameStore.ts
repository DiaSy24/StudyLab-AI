import fs from 'node:fs/promises';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type {
  GameCheckpointState,
  GameEvaluationRecord,
  GameManifest,
  GameProjectState,
  GameStageInfo,
  GameStatus,
  GameTelemetryEvent,
  GameTelemetrySummary,
} from '../../src/types/study.js';
import type { WorkspaceStore } from './workspaceStore.js';

const MAX_STORED_EVENTS = 600;

async function readJson<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function atomicReplace(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${uuidv4().slice(0, 8)}.tmp`;
  await fs.writeFile(tmpPath, content, 'utf-8');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
        await new Promise((r) => setTimeout(r, 35 * (attempt + 1)));
        continue;
      }
      // Windows NTFS fallback when indexer/concurrent read briefly locks rename
      if (code === 'EPERM' || code === 'EBUSY') {
        await fs.writeFile(filePath, content, 'utf-8');
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        return;
      }
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await atomicReplace(filePath, JSON.stringify(data, null, 2));
}

async function writeTextAtomic(filePath: string, text: string): Promise<void> {
  await atomicReplace(filePath, text);
}

export function createDefaultCheckpoint(): GameCheckpointState {
  return {
    playerPosition: [0, 0, 4],
    playerYaw: 0,
    playerPitch: 0,
    completedStageIds: [],
    inventory: [],
    score: 0,
    customState: {},
    updatedAt: new Date().toISOString(),
  };
}

export function createEmptyTelemetrySummary(): GameTelemetrySummary {
  return {
    totalPlaytimeSeconds: 0,
    totalInteractions: 0,
    totalAttempts: 0,
    correctAttempts: 0,
    wrongAttempts: 0,
    hintsUsed: 0,
    conceptStats: {},
  };
}

export class GameStore {
  private readonly writeQueues = new Map<string, Promise<unknown>>();

  constructor(private readonly workspaceStore: WorkspaceStore, readonly gameId = 'legacy') {
    if (gameId !== 'legacy' && !/^[a-f0-9-]{36}$/i.test(gameId)) throw new Error('Geçersiz oyun kimliği');
  }

  get folder() {
    return this.gameId === 'legacy' ? 'game' : 'games/' + this.gameId;
  }

  async rename(workspaceId: string, title: string) {
    return this.withWorkspaceLock(workspaceId, async () => {
      const existing = await this.getGameState(workspaceId);
      if (!existing) return null;
      const updated = { ...existing, title, customTitle: title };
      await writeJsonAtomic(this.getStatePath(workspaceId), updated);
      return updated;
    });
  }

  private withWorkspaceLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(workspaceId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.writeQueues.set(workspaceId, next);
    const cleanup = () => {
      if (this.writeQueues.get(workspaceId) === next) this.writeQueues.delete(workspaceId);
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  getGameDir(workspaceId: string): string {
    return path.join(this.workspaceStore.getWorkspaceDir(workspaceId), this.folder);
  }

  private getStatePath(workspaceId: string): string {
    return path.join(this.getGameDir(workspaceId), 'game.json');
  }

  private getCurrentHtmlPath(workspaceId: string): string {
    return path.join(this.getGameDir(workspaceId), 'current.html');
  }

  private getVersionHtmlPath(workspaceId: string, version: number): string {
    return path.join(this.getGameDir(workspaceId), 'versions', `v${version}.html`);
  }

  private getTelemetryPath(workspaceId: string): string {
    return path.join(this.getGameDir(workspaceId), 'telemetry.json');
  }

  private async ensureGameFolders(workspaceId: string): Promise<string> {
    const dir = this.getGameDir(workspaceId);
    await fs.mkdir(path.join(dir, 'versions'), { recursive: true });
    return dir;
  }

  async getGameState(workspaceId: string): Promise<GameProjectState | null> {
    const game = await readJson<GameProjectState | null>(this.getStatePath(workspaceId), null);
    return game && { ...game, gameId: this.gameId };
  }

  async getGameHtml(workspaceId: string, version?: number): Promise<string | null> {
    const target =
      typeof version === 'number' && version > 0
        ? this.getVersionHtmlPath(workspaceId, version)
        : this.getCurrentHtmlPath(workspaceId);
    try {
      return await fs.readFile(target, 'utf-8');
    } catch {
      return null;
    }
  }

  async listTelemetryEvents(workspaceId: string): Promise<GameTelemetryEvent[]> {
    return readJson<GameTelemetryEvent[]>(this.getTelemetryPath(workspaceId), []);
  }

  async setStatus(
    workspaceId: string,
    status: GameStatus,
    lastError?: string,
  ): Promise<GameProjectState | null> {
    return this.withWorkspaceLock(workspaceId, async () => {
      const existing = await this.getGameState(workspaceId);
      if (!existing) return null;
      const updated: GameProjectState = {
        ...existing,
        status,
        lastError,
        updatedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(this.getStatePath(workspaceId), updated);
      return updated;
    });
  }

  async saveNewVersion(
    workspaceId: string,
    input: {
      design?: GameProjectState['design'];
      html: string;
      manifest: GameManifest;
      evaluation: Omit<GameEvaluationRecord, 'version' | 'createdAt'>;
      preserveCheckpoint?: boolean;
    },
  ): Promise<GameProjectState> {
    return this.withWorkspaceLock(workspaceId, async () => {
    await this.ensureGameFolders(workspaceId);
    const existing = await this.getGameState(workspaceId);
    const now = new Date().toISOString();

    const nextVersion = existing ? Math.max(existing.version, ...existing.availableVersions) + 1 : 1;
    const prevCompletedSet = new Set(
      input.preserveCheckpoint && existing
        ? [
            ...existing.checkpoint.completedStageIds,
            ...existing.stages.filter((s) => s.completed).map((s) => s.id),
          ]
        : [],
    );

    const prevStageMap = new Map((existing?.stages || []).map((s) => [s.id, s]));

    const mergedStages: GameStageInfo[] = input.manifest.stages.map((st) => {
      const prev = prevStageMap.get(st.id);
      const completed = prevCompletedSet.has(st.id) || Boolean(prev?.completed);
      return {
        id: st.id,
        title: st.title,
        concept: st.concept,
        difficulty: st.difficulty,
        objective: st.objective,
        completed,
        completedAt: prev?.completedAt,
      };
    });

    const evalRecord: GameEvaluationRecord = {
      ...input.evaluation,
      version: nextVersion,
      createdAt: now,
    };

    const availableVersions = Array.from(
      new Set([...(existing?.availableVersions || []), nextVersion]),
    ).sort((a, b) => a - b);

    const checkpoint =
      input.preserveCheckpoint && existing
        ? {
            ...existing.checkpoint,
            completedStageIds: Array.from(prevCompletedSet),
            updatedAt: now,
          }
        : createDefaultCheckpoint();

    const nextState: GameProjectState = {
      workspaceId,
      version: nextVersion,
      availableVersions,
      gameId: this.gameId,
      customTitle: existing?.customTitle,
      title: existing?.customTitle || input.manifest.title,
      design: input.design && {
        ...input.design,
        instructions: input.design.instructions.filter(i => !i.stageId || !prevCompletedSet.has(i.stageId)),
      },
      environmentType: input.manifest.environmentType,
      environmentSummary: input.manifest.environmentSummary,
      difficultyLevel: input.manifest.difficultyLevel,
      status: 'ready',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      currentHtmlPath: this.folder + '/current.html',
      stages: mergedStages,
      evaluations: [...(existing?.evaluations || []), evalRecord],
      checkpoint,
      telemetrySummary: existing?.telemetrySummary || createEmptyTelemetrySummary(),
      lastError: undefined,
    };

    await Promise.all([
      writeTextAtomic(this.getVersionHtmlPath(workspaceId, nextVersion), input.html),
      writeJsonAtomic(this.getVersionHtmlPath(workspaceId, nextVersion) + '.json', {
        manifest: input.manifest, design: nextState.design,
      }),
      writeJsonAtomic(path.join(this.getGameDir(workspaceId), 'manifest.json'), {
        version: nextVersion,
        title: nextState.title,
        environmentType: nextState.environmentType,
        environmentSummary: nextState.environmentSummary,
        difficultyLevel: nextState.difficultyLevel,
        stages: nextState.stages,
        evaluations: nextState.evaluations,
      }),
    ]);

    await this.commitCurrent(workspaceId, nextState, input.html);
    return nextState;
    });
  }

  async recordTelemetryAndCheckpoint(
    workspaceId: string,
    payload: {
      events?: Array<Omit<GameTelemetryEvent, 'id' | 'timestamp'> & { id?: string; timestamp?: string }>;
      checkpoint?: Partial<GameCheckpointState>;
      playtimeDeltaSeconds?: number;
      completedStageIds?: string[];
    },
  ): Promise<GameProjectState | null> {
    return this.withWorkspaceLock(workspaceId, async () => {
    const existing = await this.getGameState(workspaceId);
    if (!existing) return null;

    const now = new Date().toISOString();
    const existingEvents = await this.listTelemetryEvents(workspaceId);

    const normalizedEvents: GameTelemetryEvent[] = (payload.events || []).map((ev) => ({
      id: ev.id || uuidv4(),
      timestamp: ev.timestamp || now,
      elapsedSeconds: Number.isFinite(ev.elapsedSeconds) ? ev.elapsedSeconds : 0,
      type: String(ev.type || 'interaction'),
      stageId: ev.stageId,
      concept: ev.concept,
      correct: typeof ev.correct === 'boolean' ? ev.correct : undefined,
      detail: ev.detail,
      data: ev.data,
    }));

    const summary: GameTelemetrySummary = {
      ...existing.telemetrySummary,
      conceptStats: { ...existing.telemetrySummary.conceptStats },
    };

    const deltaSec = Math.max(0, Math.min(3600, Number(payload.playtimeDeltaSeconds || 0)));
    if (deltaSec > 0) {
      summary.totalPlaytimeSeconds = Number((summary.totalPlaytimeSeconds + deltaSec).toFixed(1));
    }

    const completedSet = new Set(existing.checkpoint.completedStageIds);
    for (const stId of payload.completedStageIds || []) {
      if (stId) completedSet.add(stId);
    }
    for (const stId of payload.checkpoint?.completedStageIds || []) {
      if (stId) completedSet.add(stId);
    }

    for (const ev of normalizedEvents) {
      summary.lastEventAt = ev.timestamp;
      if (ev.type === 'stage_complete' && ev.stageId) {
        completedSet.add(ev.stageId);
      }
      if (ev.type === 'hint_used') {
        summary.hintsUsed += 1;
      } else if (ev.type === 'attempt' || typeof ev.correct === 'boolean') {
        summary.totalAttempts += 1;
        if (ev.correct) summary.correctAttempts += 1;
        else summary.wrongAttempts += 1;
      } else {
        summary.totalInteractions += 1;
      }

      const conceptKey = (ev.concept || '').trim();
      if (conceptKey) {
        const prevStat = summary.conceptStats[conceptKey] || {
          attempts: 0,
          correct: 0,
          wrong: 0,
          hintsUsed: 0,
          timeSeconds: 0,
        };
        const nextStat = { ...prevStat };
        if (ev.type === 'hint_used') {
          nextStat.hintsUsed += 1;
        } else if (ev.type === 'attempt' || typeof ev.correct === 'boolean') {
          nextStat.attempts += 1;
          if (ev.correct) nextStat.correct += 1;
          else nextStat.wrong += 1;
        }
        const evDur = Number(ev.data?.durationSec ?? 0);
        if (Number.isFinite(evDur) && evDur > 0) {
          nextStat.timeSeconds = Number((nextStat.timeSeconds + evDur).toFixed(1));
        }
        summary.conceptStats[conceptKey] = nextStat;
      }
    }

    const nextCheckpoint: GameCheckpointState = {
      ...existing.checkpoint,
      ...(payload.checkpoint?.playerPosition
        ? { playerPosition: payload.checkpoint.playerPosition }
        : {}),
      ...(typeof payload.checkpoint?.playerYaw === 'number'
        ? { playerYaw: payload.checkpoint.playerYaw }
        : {}),
      ...(typeof payload.checkpoint?.playerPitch === 'number'
        ? { playerPitch: payload.checkpoint.playerPitch }
        : {}),
      ...(Array.isArray(payload.checkpoint?.inventory)
        ? { inventory: payload.checkpoint.inventory }
        : {}),
      ...(typeof payload.checkpoint?.score === 'number'
        ? { score: payload.checkpoint.score }
        : {}),
      ...(payload.checkpoint?.customState && typeof payload.checkpoint.customState === 'object'
        ? {
            customState: {
              ...existing.checkpoint.customState,
              ...payload.checkpoint.customState,
            },
          }
        : {}),
      completedStageIds: Array.from(completedSet),
      updatedAt: now,
    };

    const nextStages: GameStageInfo[] = existing.stages.map((st) => {
      if (completedSet.has(st.id) && !st.completed) {
        return { ...st, completed: true, completedAt: now };
      }
      return st;
    });

    const mergedEvents = [...existingEvents, ...normalizedEvents].slice(-MAX_STORED_EVENTS);

    const updatedState: GameProjectState = {
      ...existing,
      design: existing.design && {
        ...existing.design,
        instructions: existing.design.instructions.filter(i => !i.stageId || !completedSet.has(i.stageId)),
      },
      stages: nextStages,
      checkpoint: nextCheckpoint,
      telemetrySummary: summary,
      updatedAt: now,
    };

    await Promise.all([
      writeJsonAtomic(this.getTelemetryPath(workspaceId), mergedEvents),
      writeJsonAtomic(this.getStatePath(workspaceId), updatedState),
    ]);

    return updatedState;
    });
  }

  /**
   * Writes clean JSON context files inside `game/` so a newly spawned `agy` agent
   * can read gameplay telemetry, current manifest, and current HTML with `view_file`.
   */
  async writeAgentContextFiles(workspaceId: string): Promise<{
    reportRelPath: string;
    manifestRelPath: string;
    htmlRelPath: string;
  }> {
    await this.ensureGameFolders(workspaceId);
    const [state, events] = await Promise.all([
      this.getGameState(workspaceId),
      this.listTelemetryEvents(workspaceId),
    ]);

    const recentEvents = events.slice(-120);
    const conceptAnalysis = Object.entries(state?.telemetrySummary.conceptStats || {}).map(
      ([concept, stat]) => {
        const accuracy =
          stat.attempts > 0 ? Math.round((stat.correct / stat.attempts) * 100) : null;
        return {
          concept,
          ...stat,
          accuracyPercent: accuracy,
          likelyMastered:
            stat.attempts > 0 && stat.correct >= stat.wrong && stat.hintsUsed <= 1,
          needsReinforcement: stat.wrong > stat.correct || stat.hintsUsed >= 2,
        };
      },
    );

    const report = {
      generatedAt: new Date().toISOString(),
      currentVersion: state?.version ?? 0,
      difficultyLevel: state?.difficultyLevel ?? 1,
      totalPlaytimeSeconds: state?.telemetrySummary.totalPlaytimeSeconds ?? 0,
      totals: {
        interactions: state?.telemetrySummary.totalInteractions ?? 0,
        attempts: state?.telemetrySummary.totalAttempts ?? 0,
        correct: state?.telemetrySummary.correctAttempts ?? 0,
        wrong: state?.telemetrySummary.wrongAttempts ?? 0,
        hintsUsed: state?.telemetrySummary.hintsUsed ?? 0,
      },
      stages: state?.stages ?? [],
      checkpoint: state?.checkpoint ?? createDefaultCheckpoint(),
      conceptAnalysis,
      previousEvaluations: (state?.evaluations || []).slice(-6),
      recentEvents,
    };

    await Promise.all([
      writeJsonAtomic(path.join(this.getGameDir(workspaceId), 'telemetry-report.json'), report),
      writeJsonAtomic(path.join(this.getGameDir(workspaceId), 'manifest.json'), {
        version: state?.version ?? 0,
        title: state?.title ?? '',
        environmentType: state?.environmentType ?? 'indoor',
        environmentSummary: state?.environmentSummary ?? '',
        difficultyLevel: state?.difficultyLevel ?? 1,
        stages: state?.stages ?? [],
        evaluations: state?.evaluations ?? [],
      }),
    ]);

    return {
      reportRelPath: this.folder + '/telemetry-report.json',
      manifestRelPath: this.folder + '/manifest.json',
      htmlRelPath: this.folder + '/current.html',
    };
  }

  private async commitCurrent(workspaceId: string, state: GameProjectState, html: string) {
    const previous = await this.getGameHtml(workspaceId);
    await writeTextAtomic(this.getCurrentHtmlPath(workspaceId), html);
    try {
      await writeJsonAtomic(this.getStatePath(workspaceId), state);
    } catch (err) {
      if (previous) await writeTextAtomic(this.getCurrentHtmlPath(workspaceId), previous);
      throw err;
    }
  }

  async rollbackVersion(workspaceId: string, targetVersion: number): Promise<GameProjectState | null> {
    return this.withWorkspaceLock(workspaceId, async () => {
    const existing = await this.getGameState(workspaceId);
    if (!existing) return null;
    if (!existing.availableVersions.includes(targetVersion)) return null;
    const html = await this.getGameHtml(workspaceId, targetVersion);
    if (!html) return null;

    const snapshot = await readJson<{ manifest: GameManifest; design?: GameProjectState['design'] } | null>(
      this.getVersionHtmlPath(workspaceId, targetVersion) + '.json', null,
    );
    const completed = new Set(existing.checkpoint.completedStageIds);
    const updated: GameProjectState = {
      ...existing,
      ...(snapshot && {
        title: existing.customTitle || snapshot.manifest.title,
        environmentType: snapshot.manifest.environmentType,
        environmentSummary: snapshot.manifest.environmentSummary,
        difficultyLevel: snapshot.manifest.difficultyLevel,
        stages: snapshot.manifest.stages.map(stage => ({ ...stage, completed: completed.has(stage.id) })),
        design: snapshot.design && {
          ...snapshot.design,
          instructions: snapshot.design.instructions.filter(i => !i.stageId || !completed.has(i.stageId)),
        },
      }),
      version: targetVersion,
      status: 'ready',
      lastError: undefined,
      updatedAt: new Date().toISOString(),
    };

    await this.commitCurrent(workspaceId, updated, html);

    return updated;
    });
  }

  async resetGame(workspaceId: string): Promise<void> {
    const dir = this.getGameDir(workspaceId);
    await this.withWorkspaceLock(workspaceId, () => fs.rm(dir, { recursive: true, force: true }));
  }
}
