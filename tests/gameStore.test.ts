import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GameStore } from '../server/services/gameStore.js';
import { WorkspaceStore } from '../server/services/workspaceStore.js';

const SAMPLE_HTML_V1 = `<!doctype html><html><body><script type="module">import * as THREE from "three"; console.log('v1', THREE);</script></body></html>`;
const SAMPLE_HTML_V2 = `<!doctype html><html><body><script type="module">import * as THREE from "three"; console.log('v2', THREE);</script></body></html>`;

describe('GameStore', () => {
  let tmpDir: string;
  let wsStore: WorkspaceStore;
  let gameStore: GameStore;
  let workspaceId: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'studylab-gamestore-'));
    wsStore = new WorkspaceStore(tmpDir);
    await wsStore.init(false);
    const ws = await wsStore.createWorkspace({ title: 'Fizik 101', subject: 'Fizik' });
    workspaceId = ws.id;
    gameStore = new GameStore(wsStore);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('saves versions atomically, preserves checkpoints across evolutions, and supports rollback', async () => {
    const v1 = await gameStore.saveNewVersion(workspaceId, {
      html: SAMPLE_HTML_V1,
      manifest: {
        title: 'Kuvvet Odası',
        environmentType: 'indoor',
        environmentSummary: 'Kapalı deney odası',
        difficultyLevel: 1,
        stages: [
          {
            id: 'stage-1',
            title: 'İlk Deney',
            concept: 'Newton 2. Yasa',
            difficulty: 1,
            objective: 'Kütleyi it ve ivmeyi ölç.',
          },
        ],
      },
      evaluation: {
        mode: 'generate',
        agyConversationId: 'conv-gen-1',
        summary: 'İlk sürüm oluşturuldu.',
        masteredConcepts: [],
        weakConcepts: [],
        addedFeatures: ['İlk deney masası'],
        difficultyDelta: 0,
      },
    });

    expect(v1.version).toBe(1);
    expect(v1.availableVersions).toEqual([1]);

    // Record telemetry + checkpoint
    const afterTel = await gameStore.recordTelemetryAndCheckpoint(workspaceId, {
      playtimeDeltaSeconds: 42.5,
      completedStageIds: ['stage-1'],
      checkpoint: {
        playerPosition: [3.5, 0, -2.1],
        playerYaw: 1.2,
        playerPitch: -0.1,
        inventory: ['anahtar'],
        score: 100,
        customState: { leverOpen: true },
      },
      events: [
        { type: 'attempt', elapsedSeconds: 12, stageId: 'stage-1', concept: 'Newton 2. Yasa', correct: false },
        { type: 'hint_used', elapsedSeconds: 20, stageId: 'stage-1', concept: 'Newton 2. Yasa' },
        { type: 'attempt', elapsedSeconds: 31, stageId: 'stage-1', concept: 'Newton 2. Yasa', correct: true },
      ],
    });

    expect(afterTel?.telemetrySummary.totalPlaytimeSeconds).toBe(42.5);
    expect(afterTel?.telemetrySummary.correctAttempts).toBe(1);
    expect(afterTel?.telemetrySummary.wrongAttempts).toBe(1);
    expect(afterTel?.telemetrySummary.hintsUsed).toBe(1);
    expect(afterTel?.stages[0].completed).toBe(true);
    expect(afterTel?.checkpoint.playerPosition).toEqual([3.5, 0, -2.1]);

    // Write agent context report files
    const ctx = await gameStore.writeAgentContextFiles(workspaceId);
    const reportRaw = await fs.readFile(
      path.join(wsStore.getWorkspaceDir(workspaceId), ctx.reportRelPath),
      'utf-8',
    );
    const report = JSON.parse(reportRaw);
    expect(report.totalPlaytimeSeconds).toBe(42.5);
    expect(report.conceptAnalysis[0].concept).toBe('Newton 2. Yasa');

    // Save v2 preserving checkpoint & completed stage
    const v2 = await gameStore.saveNewVersion(workspaceId, {
      html: SAMPLE_HTML_V2,
      preserveCheckpoint: true,
      manifest: {
        title: 'Kuvvet Odası',
        environmentType: 'indoor',
        environmentSummary: 'Genişletilmiş deney odası + sürtünme koridoru',
        difficultyLevel: 2,
        stages: [
          {
            id: 'stage-1',
            title: 'İlk Deney',
            concept: 'Newton 2. Yasa',
            difficulty: 1,
            objective: 'Kütleyi it ve ivmeyi ölç.',
          },
          {
            id: 'stage-v2-1',
            title: 'Sürtünme Koridoru',
            concept: 'Sürtünme Kuvveti',
            difficulty: 2,
            objective: 'Yüzey katsayısını ayarlayıp bloğu hedefte durdur.',
          },
        ],
      },
      evaluation: {
        mode: 'evolve',
        agyConversationId: 'conv-evo-2',
        summary: 'Sürtünme aşaması eklendi.',
        masteredConcepts: ['Newton 2. Yasa'],
        weakConcepts: [],
        addedFeatures: ['Sürtünme koridoru'],
        difficultyDelta: 1,
      },
    });

    expect(v2.version).toBe(2);
    expect(v2.availableVersions).toEqual([1, 2]);
    expect(v2.checkpoint.playerPosition).toEqual([3.5, 0, -2.1]);
    expect(v2.stages[0].completed).toBe(true);
    expect(v2.stages[1].completed).toBe(false);
    expect(await gameStore.getGameHtml(workspaceId)).toBe(SAMPLE_HTML_V2);

    // Rollback to v1
    const rolled = await gameStore.rollbackVersion(workspaceId, 1);
    expect(rolled?.version).toBe(1);
    expect(rolled?.stages).toHaveLength(1);
    expect(await gameStore.getGameHtml(workspaceId)).toBe(SAMPLE_HTML_V1);
  });
});
