import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/index.js';
import type { FreshGameAgentRunner } from '../server/services/gameOrchestrator.js';

function makeMockAgentResponse(versionNum: number): string {
  return `
\`\`\`study-game-manifest
{
  "title": "Elektrik Devresi Atölyesi",
  "environmentType": "indoor",
  "environmentSummary": "Etkileşimli 3B devre laboratuvarı",
  "difficultyLevel": ${versionNum},
  "pedagogicalEvaluation": "Sürüm v${versionNum} analizi tamamlandı.",
  "masteredConcepts": ${versionNum > 1 ? '["Ohm Yasası"]' : '[]'},
  "weakConcepts": [],
  "addedFeatures": ["Sürüm ${versionNum} mekaniği"],
  "stages": [
    {
      "id": "stage-1",
      "title": "Devreyi Tamamla",
      "concept": "Ohm Yasası",
      "difficulty": 1,
      "objective": "Direnci ayarlayarak lambayı yak."
    }${
      versionNum > 1
        ? `,
    {
      "id": "stage-v${versionNum}-1",
      "title": "Paralel Kollar",
      "concept": "Kirchhoff Akım Yasası",
      "difficulty": ${versionNum},
      "objective": "İki koldaki akımı dengele."
    }`
        : ''
    }
  ]
}
\`\`\`

\`\`\`study-game-html
<!doctype html>
<html lang="tr">
<head><meta charset="utf-8" /></head>
<body>
<script type="module">
import * as THREE from "three";
import { FirstPersonController } from "studylab/fps-kit";
const scene = new THREE.Scene();
window.StudyGameSDK.setGuidance({ stageTitle: "v${versionNum}", objective: "Test" });
console.log(scene, FirstPersonController);
</script>
</body>
</html>
\`\`\`
`;
}

describe('Game Mode API routes & fresh agent lifecycle', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'studylab-gameroutes-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('serves offline fps-kit vendor asset and runs generate -> telemetry -> evolve with fresh turnKeys', async () => {
    const invocations: Array<{ turnKey: string; prompt: string; model?: string }> = [];
    let callCount = 0;

    const mockRunner: FreshGameAgentRunner = async (turnKey, options) => {
      callCount += 1;
      invocations.push({ turnKey, prompt: options.prompt, model: options.model });
      options.onEvent({ type: 'init', conversationId: `fresh-conv-${callCount}` });
      options.onEvent({ type: 'status', statusMessage: 'Ders kaynakları inceleniyor...' });
      return {
        response: makeMockAgentResponse(callCount),
        conversationId: `fresh-conv-${callCount}`,
        durationSeconds: 1.2,
      };
    };

    const { app, store } = await createApp({
      dataDir: tmpDir,
      seedDemo: false,
      serveFrontend: false,
      gameAgentRunner: mockRunner,
    });

    // Offline fps-kit vendor asset is served cleanly
    const sdkRes = await request(app).get('/vendor/studylab-game/fps-kit.js');
    expect(sdkRes.status).toBe(200);
    expect(sdkRes.text).toContain('export class FirstPersonController');

    const ws = await store.createWorkspace({ title: 'Elektrik Devreleri', subject: 'Fizik' });

    // 1. Initially empty
    const initialGet = await request(app).get(`/api/workspaces/${ws.id}/game`);
    expect(initialGet.status).toBe(200);
    expect(initialGet.body.game).toBeNull();

    // 2. Generate v1 (SSE stream)
    const genRes = await request(app)
      .post(`/api/workspaces/${ws.id}/game/generate`)
      .send({ model: 'gemini-test-model' });
    expect(genRes.status).toBe(200);
    expect(genRes.text).toContain('event: done');
    expect(genRes.text).toContain('"version":1');

    // 3. Record gameplay telemetry & checkpoint
    const telRes = await request(app)
      .post(`/api/workspaces/${ws.id}/game/telemetry`)
      .send({
        playtimeDeltaSeconds: 35,
        completedStageIds: ['stage-1'],
        checkpoint: {
          playerPosition: [2, 0, -5],
          playerYaw: 0.75,
          playerPitch: 0,
        },
        events: [
          { type: 'attempt', elapsedSeconds: 14, stageId: 'stage-1', concept: 'Ohm Yasası', correct: true },
        ],
      });
    expect(telRes.status).toBe(200);
    expect(telRes.body.game.telemetrySummary.totalPlaytimeSeconds).toBe(35);

    // 4. Evolve to v2 (must spawn a brand-new fresh agent session with distinct turnKey & conversationId)
    const evoRes = await request(app)
      .post(`/api/workspaces/${ws.id}/game/evolve`)
      .send({
        reason: 'Son aşama tamamlandı.',
        checkpoint: { playerPosition: [2.5, 0, -5.2], playerYaw: 0.8, playerPitch: 0 },
      });
    expect(evoRes.status).toBe(200);
    expect(evoRes.text).toContain('event: done');
    expect(evoRes.text).toContain('"version":2');

    // Verify two completely distinct fresh agent invocations & conversation IDs
    expect(invocations).toHaveLength(2);
    expect(invocations[0].turnKey).not.toBe(invocations[1].turnKey);
    expect(invocations[1].prompt).toContain('game/telemetry-report.json');
    expect(invocations[1].prompt).toContain('game/current.html');

    const finalGet = await request(app).get(`/api/workspaces/${ws.id}/game`);
    expect(finalGet.status).toBe(200);
    expect(finalGet.body.game.version).toBe(2);
    expect(finalGet.body.game.checkpoint.playerPosition).toEqual([2.5, 0, -5.2]);
    expect(finalGet.body.game.evaluations).toHaveLength(2);
    expect(finalGet.body.game.evaluations[0].agyConversationId).toBe('fresh-conv-1');
    expect(finalGet.body.game.evaluations[1].agyConversationId).toBe('fresh-conv-2');

    // 5. Rollback to v1
    const rbRes = await request(app)
      .post(`/api/workspaces/${ws.id}/game/rollback`)
      .send({ version: 1 });
    expect(rbRes.status).toBe(200);
    expect(rbRes.body.game.version).toBe(1);

    // 6. Reset game
    const delRes = await request(app).delete(`/api/workspaces/${ws.id}/game`);
    expect(delRes.status).toBe(200);
    const afterDel = await request(app).get(`/api/workspaces/${ws.id}/game`);
    expect(afterDel.body.game).toBeNull();
  });

  it('isolates games, remembers design and expires only completed stage instructions', async () => {
    const prompts: string[] = [];
    let fail = false;
    const { app, store } = await createApp({
      dataDir: tmpDir, seedDemo: false,
      gameAgentRunner: async (_, options) => {
        prompts.push(options.prompt);
        const response = makeMockAgentResponse(2).replace('"environmentType"', '"genre":"Bulmaca","scope":"stage","stageId":"stage-1","environmentType"')
          .replace(/import \* as THREE[\s\S]*?<\/script>/, 'window.StudyGameSDK.getInitialState();</script>');
        return { response: fail ? 'invalid' : response, durationSeconds: 1 };
      },
    });
    const ws = await store.createWorkspace({ title: 'Ders başlığı', subject: 'Fizik' });
    const base = '/api/workspaces/' + ws.id + '/games';
    const client = request(app);
    const first = await client.post(base).send({ prompt: 'Ders dışı bir bulmaca' });
    expect(first.text).toContain('event: done');
    expect(prompts[0]).not.toContain('Ders başlığı');
    const second = await client.post(base).send({ prompt: 'Bulmaca' });
    expect(prompts[1]).toContain('Fizik');
    const a = base + '/' + first.headers['x-game-id'];
    const b = base + '/' + second.headers['x-game-id'];
    expect((await client.get(base)).body.games).toHaveLength(2);
    await client.patch(a).send({ title: 'Ada' }).expect(200);
    await client.post(a + '/evolve').send({ instruction: 'Ekonomi ekle', scope: 'persistent' });
    await client.post(a + '/evolve').send({ instruction: 'Sis olsun', scope: 'auto' });
    expect(prompts.at(-1)).toContain('Ekonomi ekle');
    expect(prompts.at(-1)).toContain('games/' + first.headers['x-game-id'] + '/current.html');
    expect((await client.get(a)).body.game.design.instructions).toHaveLength(2);
    await client.post(a + '/telemetry').send({ completedStageIds: ['stage-1'], checkpoint: { score: 90 } }).expect(200);
    fail = true;
    const repair = await client.post(a + '/repair').send({ runtimeError: 'test' });
    expect(repair.text).toContain('event: error');
    expect(prompts.at(-1)).not.toContain('Sis olsun');
    expect(prompts.at(-1)).toContain('Ekonomi ekle');
    expect((await client.get(a)).body.game).toMatchObject({ title: 'Ada', version: 3, checkpoint: { score: 90 } });
    expect((await client.get(b)).body.game).toMatchObject({ version: 1, checkpoint: { score: 0 } });
    await client.delete(a).expect(200);
    expect((await client.get(base)).body.games).toHaveLength(1);
    await client.get(b).expect(200);
  });

  it('keeps legacy saves visible and runs independent jobs while switching games', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const prompts: string[] = [];
    const { app, store } = await createApp({
      dataDir: tmpDir, seedDemo: false,
      gameAgentRunner: async (_, options) => {
        prompts.push(options.prompt);
        if (options.prompt.includes('Gece modu')) {
          started();
          await gate;
        }
        return { response: makeMockAgentResponse(1), durationSeconds: 1 };
      },
    });
    const ws = await store.createWorkspace({ title: 'Fizik', subject: 'Fizik' });
    const base = '/api/workspaces/' + ws.id + '/game';
    const client = request(app);
    await client.post(base + '/generate').send({});
    const created = await client.post(base + 's').send({ prompt: '  ' });
    expect(prompts[1]).toBe(prompts[0]);
    const current = base + 's/' + created.headers['x-game-id'];
    const job = client.post(current + '/evolve').send({ instruction: 'Gece modu' }).then(r => r.text);
    await running;
    try {
      expect((await client.get(base + 's')).body.games).toEqual(expect.arrayContaining([
        expect.objectContaining({ gameId: 'legacy', busy: false }),
        expect.objectContaining({ gameId: created.headers['x-game-id'], busy: true }),
      ]));
      await client.post(base + 's/legacy/telemetry').send({ checkpoint: { score: 50 } }).expect(200);
      await client.post(current + '/telemetry').send({ checkpoint: { score: 15 } }).expect(200);
      await client.post(base + 's/legacy/evolve').send({});
    } finally {
      release();
    }
    expect(await job).toContain('event: done');
    expect((await client.get(current)).body.game).toMatchObject({ version: 2, checkpoint: { score: 15 } });
    expect((await client.get(base)).body.game).toMatchObject({ version: 2, checkpoint: { score: 50 } });
  });
});
