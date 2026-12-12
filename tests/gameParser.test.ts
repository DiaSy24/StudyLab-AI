import { describe, expect, it } from 'vitest';
import { parseGameAgentResponse, sanitizeGameHtml } from '../server/services/gameParser.js';

describe('gameParser', () => {
  it('extracts study-game-manifest and study-game-html blocks cleanly', () => {
    const raw = `
Harika bir başlangıç ortamı hazırladım!

\`\`\`study-game-manifest
{
  "title": "Lorentz Laboratuvarı",
  "environmentType": "indoor",
  "environmentSummary": "Manyetik alan bobinleriyle dolu 3B fizik laboratuvarı",
  "difficultyLevel": 1,
  "pedagogicalEvaluation": "Temel sağ el kuralı ile başlandı.",
  "masteredConcepts": [],
  "weakConcepts": [],
  "addedFeatures": ["3B bobin istasyonu", "Yön bulmacası"],
  "stages": [
    {
      "id": "stage-1",
      "title": "Manyetik Alanı Gözlemle",
      "concept": "Lorentz Kuvveti",
      "difficulty": 1,
      "objective": "Bobin anahtarını aç ve parçacığın sapma yönünü incele."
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
window.StudyGameSDK.setGuidance({ stageTitle: "Görev 1", objective: "Başla" });
console.log(scene, FirstPersonController);
</script>
</body>
</html>
\`\`\`
`;

    const parsed = parseGameAgentResponse(raw, 'Fallback');
    expect(parsed.manifest.title).toBe('Lorentz Laboratuvarı');
    expect(parsed.manifest.environmentType).toBe('indoor');
    expect(parsed.manifest.difficultyLevel).toBe(1);
    expect(parsed.manifest.stages).toHaveLength(1);
    expect(parsed.manifest.stages[0].id).toBe('stage-1');
    expect(parsed.html).toContain('import * as THREE from "three"');
    expect(parsed.warnings).toHaveLength(0);
  });

  it('rewrites accidental CDN Three.js imports to local offline importmap specifiers', () => {
    const html = `<!doctype html><html><head>
<script type="importmap">{"imports":{"three":"https://unpkg.com/three@0.176.0/build/three.module.js"}}</script>
</head><body>
<script type="module">
import * as THREE from "https://unpkg.com/three@0.176.0/build/three.module.js";
import { OrbitControls } from "https://cdn.jsdelivr.net/npm/three@0.176.0/examples/jsm/controls/OrbitControls.js";
console.log(THREE, OrbitControls);
</script></body></html>`;

    const res = sanitizeGameHtml(html);
    expect(res.html).toContain('from "three"');
    expect(res.html).toContain('from "three/addons/controls/OrbitControls.js"');
    expect(res.html).not.toContain('unpkg.com');
    expect(res.html).not.toContain('jsdelivr.net');
    expect(res.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects output missing executable Three.js HTML', () => {
    expect(() => parseGameAgentResponse('Sadece düz metin yanıtı')).toThrow(/HTML/i);
    expect(() =>
      parseGameAgentResponse('```study-game-html\n<!doctype html><html><body><p>no script</p></body></html>\n```'),
    ).toThrow(/HTML|script/i);
  });
});
