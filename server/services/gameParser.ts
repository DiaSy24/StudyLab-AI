import type { GameEnvironmentType, GameManifest } from '../../src/types/study.js';

export interface ParsedGameOutput {
  manifest: GameManifest;
  html: string;
  warnings: string[];
}

function extractFencedBlock(raw: string, tagRegex: RegExp): string | null {
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const openMatch = lines[i].match(/^(`{3,})\s*(.*)$/);
    if (!openMatch) continue;
    const fence = openMatch[1];
    const info = openMatch[2].trim();
    if (!tagRegex.test(info)) continue;

    const closeRe = new RegExp(`^\\s*${fence}\\s*$`);
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !closeRe.test(lines[j])) {
      body.push(lines[j]);
      j++;
    }
    return body.join('\n').trim();
  }
  return null;
}

function tryParseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    const first = raw.indexOf('{');
    const last = raw.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(raw.slice(first, last + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Rewrites accidental external CDN Three.js imports to local offline importmap specifiers
 * (`three` and `three/addons/...`) so generated games always run offline inside StudyLab AI.
 */
export function sanitizeGameHtml(rawHtml: string): { html: string; warnings: string[] } {
  const warnings: string[] = [];
  let html = rawHtml.trim();

  // Rewrite CDN ES module imports for three addons first, then core three
  const addonCdnRe =
    /(["'])https?:\/\/(?:unpkg\.com|cdn\.jsdelivr\.net|esm\.sh|cdnjs\.cloudflare\.com)\/[^"']*three[^"']*\/(?:examples\/jsm|addons)\/([^"']+)\1/gi;
  if (addonCdnRe.test(html)) {
    warnings.push('Harici Three.js addons CDN bağlantısı yerel /vendor yoluna çevrildi.');
    html = html.replace(addonCdnRe, '"three/addons/$2"');
  }

  const coreCdnRe =
    /(["'])https?:\/\/(?:unpkg\.com|cdn\.jsdelivr\.net|esm\.sh|cdnjs\.cloudflare\.com)\/[^"']*three(?:\.module)?(?:\.min)?\.js(?:\?[^"']*)?\1/gi;
  if (coreCdnRe.test(html)) {
    warnings.push('Harici Three.js CDN bağlantısı yerel "three" modülüne çevrildi.');
    html = html.replace(coreCdnRe, '"three"');
  }

  // Strip external <script src="http..."> CDN tags for three.js
  const externalScriptTagRe =
    /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\/[^"']*three[^"']*["'][^>]*>\s*<\/script>/gi;
  if (externalScriptTagRe.test(html)) {
    warnings.push('Harici Three.js <script> etiketi kaldırıldı (yerel importmap kullanılıyor).');
    html = html.replace(externalScriptTagRe, '');
  }

  // Remove duplicate importmap if the model accidentally emitted one pointing to a CDN
  const cdnImportMapRe = /<script\s+type=["']importmap["'][^>]*>[\s\S]*?https?:\/\/[\s\S]*?<\/script>/gi;
  if (cdnImportMapRe.test(html)) {
    warnings.push('Harici CDN importmap bloğu kaldırıldı.');
    html = html.replace(cdnImportMapRe, '');
  }

  return { html, warnings };
}

function normalizeEnvironmentType(value: unknown): GameEnvironmentType {
  if (value === 'indoor' || value === 'outdoor' || value === 'hybrid') return value;
  return 'indoor';
}

function normalizeManifest(
  raw: Record<string, unknown> | null,
  fallbackTitle: string,
): GameManifest {
  const title =
    typeof raw?.title === 'string' && raw.title.trim() ? raw.title.trim() : fallbackTitle;
  const environmentType = normalizeEnvironmentType(raw?.environmentType);
  const environmentSummary =
    typeof raw?.environmentSummary === 'string' && raw.environmentSummary.trim()
      ? raw.environmentSummary.trim()
      : '3B etkileşimli öğrenme alanı';
  const difficultyLevel = Math.max(
    1,
    Math.min(10, Math.round(Number(raw?.difficultyLevel) || 1)),
  );

  const rawStages = Array.isArray(raw?.stages) ? raw.stages : [];
  const stages = rawStages
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    .map((s, idx) => ({
      id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `stage-${idx + 1}`,
      title:
        typeof s.title === 'string' && s.title.trim()
          ? s.title.trim()
          : `Görev ${idx + 1}`,
      concept:
        typeof s.concept === 'string' && s.concept.trim() ? s.concept.trim() : title,
      difficulty: Math.max(1, Math.min(10, Math.round(Number(s.difficulty) || difficultyLevel))),
      objective:
        typeof s.objective === 'string' && s.objective.trim()
          ? s.objective.trim()
          : 'Görevi tamamla ve etkileşimli nesneleri keşfet.',
    }));

  const safeStages =
    stages.length > 0
      ? stages
      : [
          {
            id: 'stage-1',
            title: 'Temel Keşif',
            concept: title,
            difficulty: difficultyLevel,
            objective: 'Çevredeki etkileşimli istasyonları keşfedip ilk görevi tamamla.',
          },
        ];

  const strList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.map((x) => String(x || '').trim()).filter(Boolean)
      : [];

  return {
    title,
    genre: typeof raw?.genre === 'string' ? raw.genre.trim().slice(0, 60) : undefined,
    independent: raw?.independent === true,
    scope: raw?.scope === 'stage' || raw?.scope === 'persistent' ? raw.scope : undefined,
    stageId: typeof raw?.stageId === 'string' ? raw.stageId : undefined,
    environmentType,
    environmentSummary,
    difficultyLevel,
    pedagogicalEvaluation:
      typeof raw?.pedagogicalEvaluation === 'string' && raw.pedagogicalEvaluation.trim()
        ? raw.pedagogicalEvaluation.trim()
        : undefined,
    masteredConcepts: strList(raw?.masteredConcepts),
    weakConcepts: strList(raw?.weakConcepts),
    addedFeatures: strList(raw?.addedFeatures),
    stages: safeStages,
  };
}

/**
 * Extracts and validates `study-game-manifest` and `study-game-html` blocks
 * from an AI agent's raw response.
 */
export function parseGameAgentResponse(
  rawResponse: string,
  fallbackTitle = '3B Öğrenme Dünyası',
  flexible = false,
): ParsedGameOutput {
  const warnings: string[] = [];

  const manifestRaw =
    extractFencedBlock(rawResponse, /^study-game-manifest\b/i) ??
    extractFencedBlock(rawResponse, /^json\b/i);

  const htmlRaw =
    extractFencedBlock(rawResponse, /^study-game-html\b/i) ??
    extractFencedBlock(rawResponse, /^study-artifact\b.*3d-scene/i) ??
    extractFencedBlock(rawResponse, /^html\b/i) ??
    (() => {
      const idx = rawResponse.search(/<!doctype\s+html|<html[\s>]/i);
      if (idx !== -1) {
        const end = rawResponse.lastIndexOf('</html>');
        return end !== -1 ? rawResponse.slice(idx, end + 7) : rawResponse.slice(idx);
      }
      return null;
    })();

  if (!htmlRaw || htmlRaw.length < 120) {
    throw new Error(
      'Yapay zeka geçerli bir oyun HTML çıktısı (`study-game-html`) üretmedi.',
    );
  }

  const sanitized = sanitizeGameHtml(htmlRaw);
  warnings.push(...sanitized.warnings);

  if (!/<script\b/i.test(sanitized.html)) {
    throw new Error('Üretilen oyun dosyasında çalıştırılabilir `<script>` bloğu bulunamadı.');
  }
  if (!flexible && !/three/i.test(sanitized.html)) {
    throw new Error('Üretilen oyun Three.js içermiyor.');
  }

  if (flexible && !/StudyGameSDK/.test(sanitized.html)) {
    throw new Error('Oyun kayıt bağlantısı (StudyGameSDK) eksik.');
  }
  const parsedManifestObj = manifestRaw ? tryParseJson<Record<string, unknown>>(manifestRaw) : null;
  if (!parsedManifestObj) {
    warnings.push('Oyun manifest JSON bloğu ayrıştırılamadı; varsayılan görev listesi kullanıldı.');
  }
  const manifest = normalizeManifest(parsedManifestObj, fallbackTitle);

  return {
    manifest,
    html: sanitized.html,
    warnings,
  };
}
