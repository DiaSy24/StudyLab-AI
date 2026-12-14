import type { GameDesign, GameScope } from '../../src/types/study.js';
import path from 'node:path';
import type { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import type {
  GameActiveJobSnapshot,
  GameJobMode,
  GameProjectState,
  StudyResource,
  Workspace,
} from '../../src/types/study.js';
import { writeSseEvent } from './activeTurnManager.js';
import {
  abortFreshAgyTurn,
  examLanguageInstruction,
  formatResourceSection,
  runFreshAgyTurn,
  type AgyStreamEvent,
  type RunAgyResult,
} from './agyBridge.js';
import { parseGameAgentResponse } from './gameParser.js';
import type { GameStore } from './gameStore.js';
import type { WorkspaceStore } from './workspaceStore.js';

export type FreshGameAgentRunner = (
  turnKey: string,
  options: {
    workspaceDir: string;
    prompt: string;
    model?: string;
    extraDirs?: string[];
    onEvent: (event: AgyStreamEvent) => void;
  },
) => Promise<RunAgyResult>;

interface ActiveGameJob {
  jobId: string;
  workspaceId: string;
  turnKey: string;
  mode: GameJobMode;
  statusMessage: string;
  startedAt: string;
  subscribers: Set<Response>;
}

const SDK_CONTRACT_SPEC = `
TEKNİK ALTYAPI (ÇEVRİMDIŞI — HARİCİ CDN KULLANMA!):
Oyun yerel sunucudaki importmap ile çalışır. Aşağıdaki modülleri doğrudan \`<script type="module">\` içinde içe aktarabilirsin:
1. \`import * as THREE from "three";\`
2. \`import { FirstPersonController, SimplePhysicsBody, CarryController, setupRealisticEnvironment, createProceduralMaterial, createRoundedBox, createCable, createDialGauge, createTree, createRock, enableShadows } from "studylab/fps-kit";\`
   - \`setupRealisticEnvironment(scene, renderer, { preset: "indoor" | "outdoor" | "hybrid" | "night", shadowRange: 26 })\` — sahne açılışında MUTLAKA çağır! Otomatik ACESFilmic ton eşleme, PCFSoftShadowMap gölgeleri, PMREM çevre yansıma haritası (metal/cam parlaması için), gökyüzü kubbesi (açık alan/karma) ve dengeli 3 noktalı ışık kurar.
   - \`createProceduralMaterial(type, { color, repeat, roughness, metalness })\` — dış görsel indirmeden gerçekçi dokulu + kabartmalı (bumpMap) PBR malzeme üretir. Tipler: \`"wood"\`, \`"brushed-metal"\`, \`"metal"\`, \`"concrete"\`, \`"stone"\`, \`"brick"\`, \`"tile"\`, \`"lab-floor"\`, \`"grass"\`, \`"terrain"\`, \`"sand"\`, \`"soil"\`, \`"fabric"\`, \`"leather"\`, \`"glass"\`, \`"circuit"\`, \`"plastic"\`, \`"ceramic"\`, \`"bark"\`, \`"foliage"\`, \`"water"\`.
   - \`createRoundedBox(w, h, d, radius = 0.04)\` — keskin köşeli yapay küp yerine pahlı, gerçekçi gövde geometrisi.
   - \`createCable(points, radius = 0.022, { color })\` — noktalar arası kıvrımlı 3B kablo/boru/tel/damar (\`CatmullRomCurve3 + TubeGeometry\`).
   - \`createDialGauge({ radius, min, max, value, unit, accent })\` — gerçekçi 3B analog kadranlı gösterge (\`{ group, setValue(v) }\`).
   - \`createTree({ height, seed })\`, \`createRock({ radius, seed })\` — açık alanlar için çok parçalı organik ağaç ve kayalar.
   - \`enableShadows(group)\` — bir 3B model grubundaki tüm alt mesh'lere \`castShadow = true; receiveShadow = true\` uygular.
   - \`const fps = new FirstPersonController(camera, renderer.domElement, { startPosition: [0, 0, 6], startYaw: 0, startPitch: 0, eyeHeight: 1.7, speed: 5.8, sprintSpeed: 8.8, jumpVelocity: 7.5, gravity: 20, groundY: 0, bounds: { minX: -24, maxX: 24, minZ: -24, maxZ: 24 } });\`
   - \`fps.addCollider(meshOrBox3, dynamic?)\` — duvar/engel çarpışması (kayarak geçer, takılmaz).
   - \`fps.addWalkableSurface(meshOrBox3, dynamic?)\` — üzerine çıkılabilen platform/basamak/köprü.
   - \`fps.registerInteractable(group, { id, name: "Gerçek Nesne Adı", category: "Kategori", description: "Ne olduğu / canlı durumu", actionHint: "Etkileşim eylemi", maxDistance: 6, onInteract: () => { ... } })\` — nişangah veya imleç nesnenin üzerine gelince model hafifçe parlar, şık bilgi kartı + \`[E]\` eylemi açılır.
   - \`fps.registerInspectable(group, { name: "Model Adı", category: "Kategori", description: "Kısa açıklayıcı bilgi / fiziksel özellik", maxDistance: 9.5 })\` — tıklanmayan ama incelenebilir tüm 3B modeller/parçalar için: üzerine bakınca ne olduğu temiz bir bilgi kartında görünür (nesnelerin üstüne çirkin yazı yapıştırmaya gerek kalmaz!).
   - \`fps.updateTooltip(group, { name, description, actionHint, category })\` — bir cihazın canlı ölçüm değeri veya durumu değiştiğinde hover bilgi kartını anında günceller.
   - \`fps.setEnabled(false)\` / \`fps.unlock()\` — ekranda bir terminal/deney/bulmaca penceresi açıldığında çağır; kapanınca \`fps.setEnabled(true)\` yap.
   - \`fps.getPose()\` → \`{ position: [x,y,z], yaw, pitch }\`, \`fps.setPose(pos, yaw, pitch)\`.
   - \`fps.update(dt)\` — animasyon döngüsünde her kare çağır.
3. Küresel \`window.StudyGameSDK\` (otomatik enjekte edilir):
   - \`const init = window.StudyGameSDK.getInitialState();\` → \`{ version, isEvolutionReload, evolutionSummary, checkpoint: { playerPosition, playerYaw, playerPitch, completedStageIds, inventory, score, customState }, stages }\`
   - \`window.StudyGameSDK.onBeforeReload(() => ({ ...fps.getPose(), completedStageIds, inventory, score, customState }))\` — oyun güncellenirken anlık konum ve durumu eksiksiz korur. MUTLAKA KAYDET!
   - \`window.StudyGameSDK.saveCheckpoint({ ...fps.getPose(), completedStageIds, inventory, score, customState })\` — önemli olaylarda çağır.
   - \`window.StudyGameSDK.setGuidance({ stageTitle, objective, hint, controlsHint, progressText })\` — oyuncuya net Türkçe yönlendirme gösterir.
   - \`window.StudyGameSDK.showToast(mesaj, "info" | "success" | "warn")\` — kısa geri bildirim gösterir.
   - \`window.StudyGameSDK.trackEvent(type, { stageId, concept, detail, data })\` — etkileşimleri kaydeder.
   - \`window.StudyGameSDK.recordAttempt({ stageId, concept, prompt, correct, detail, durationSec })\` — oyuncunun doğru/yanlış denemelerini pedagojik analiz için kaydeder.
   - \`window.StudyGameSDK.completeStage(stageId, { isFinalStage: boolean, concept, summary })\` — görevi tamamlar; \`isFinalStage: true\` verildiğinde arka planda yeni ajan tetiklenir ANCAK OYUN ASLA DURMAZ!
   - WebGLRenderer MUTLAKA \`new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })\` ile oluşturulmalıdır.
   - Tarayıcı pencere boyutuna duyarlı \`resize\` dinleyicisi ekle.
`.trim();

const FLEXIBLE_SDK = [
  'Çevrimdışı çalış. Harici kaynak kullanma. Türüne uygun kamera, kontroller ve duyarlı arayüz tasarla. 400x550 gibi küçük ekranlarda tüm düğmeleri erişilebilir tut. Taşan paneller kaydırılabilsin.',
  '2B için Canvas, yönetim/kart/bulmaca için HTML CSS JS, 3B için yerel importmap "three" ve isteğe bağlı "studylab/fps-kit" kullan.',
  SDK_CONTRACT_SPEC.slice(SDK_CONTRACT_SPEC.indexOf('3. Küresel'), SDK_CONTRACT_SPEC.indexOf('   - WebGLRenderer'))
    .replaceAll('...fps.getPose(), ', ''),
].join('\n');

const OUTPUT_FORMAT_SPEC = `
ÇIKTI FORMATI (KESİNLİKLE BU İKİ KOD BLOĞUNU DÖN, BAŞKA DOSYA OLUŞTURMA VEYA KOMUT ÇALIŞTIRMA):
1. İlk blok — geçerli JSON manifest:
\`\`\`study-game-manifest
{
  "title": "Kısa ve ilgi çekici Türkçe oyun başlığı",
  "environmentType": "indoor" | "outdoor" | "hybrid",
  "environmentSummary": "Seçilen ortamın 1 cümlelik açıklaması",
  "difficultyLevel": 1,
  "pedagogicalEvaluation": "Varsa oynanış değerlendirmesi ve tasarım gerekçesi (Türkçe)",
  "masteredConcepts": ["Kavranan kavramlar"],
  "weakConcepts": ["Pekiştirilmesi gereken kavramlar"],
  "addedFeatures": ["Bu sürümde eklenen mekanik/bölüm/özellikler"],
  "stages": [
    {
      "id": "stage-1",
      "title": "Görev 1 Başlığı",
      "concept": "Test edilen kavram",
      "difficulty": 1,
      "objective": "Oyuncunun yapması gereken kısa net hedef"
    }
  ]
}
\`\`\`

2. İkinci blok — tek dosya, eksiksiz, hatasız çalışan 3B Three.js HTML5 oyunu:
\`\`\`study-game-html
<!doctype html>
<html lang="tr">
<head>...</head>
<body>...</body>
</html>
\`\`\`
`.trim();

export async function buildInitialGamePrompt(
  workspaceDir: string,
  params: {
    workspace: Workspace;
    resources: StudyResource[];
  },
): Promise<string> {
  const { workspace, resources } = params;
  const resourceLines = await formatResourceSection(workspaceDir, resources);

  return [
    `Sen "StudyLab AI" için 3B birinci şahıs (First-Person) eğitici Three.js oyunları tasarlayan uzman bir oyun mühendisi ve pedagojik tasarımcısın.`,
    `Çalışma Alanı: "${workspace.title}" (Ders: ${workspace.subject})`,
    examLanguageInstruction(workspace.examLanguage),
    '',
    'GÖREV: Bu dersin/kaynakların konusunu uzun metinler okumadan, yaşayarak ve deneyerek öğretecek İLK SÜRÜM (v1) 3B birinci şahıs Three.js oyununu üret.',
    '',
    'OYUN TASARIM KURALLARI:',
    '1. Disk üzerinde hiçbir dosya oluşturma, düzenleme veya terminal komutu çalıştırma. Yalnızca aşağıda listelenen ders kaynaklarını incelemek için `view_file` kullan.',
    '2. EN BASİT DÜZEYDEN BAŞLA (difficultyLevel: 1): Konunun en temel yapı taşını sezgisel ve eğlenceli biçimde kavrat.',
    '3. HER ZAMAN BİRİNCİ ŞAHIS (First-Person) başlat. Oyuncu WASD + fare ile özgürce yürüyüp etrafı keşfetsin, nesnelere yaklaşıp [E] ile etkileşime girsin.',
    '4. ORTAM SEÇİMİ SANA AİT: Dersin konusuna en uygun ortamı sen belirle — kapalı alan (laboratuvar, atölye, devre odası, müze galerisi, kontrol merkezi) VEYA açık alan (açık deney alanı, ada, gökyüzü gözlemevi, arazi) VEYA karma (iç+dış). Açılışta mutlaka `setupRealisticEnvironment(scene, renderer, { preset })` çağırarak gerçekçi gölge, gökyüzü/ortam yansıması ve sinematik ton eşleme kur.',
    '5. GERÇEKÇİ 3B MODELLEME VE ÜZERİNE GELİNCE TANIMA (ÇOK ÖNEMLİ!):',
    '   - KUTU KOYUP ÜZERİNE YAZI YAPIŞTIRMA KESİNLİKLE YASAK! Nesneleri sade `BoxGeometry` blokları yapıp üstlerine yazı/tabela/sprite yapıştırarak geçiştirme. `createSignTexture` veya havada süzülen yazı etiketleri KULLANMA!',
    '   - HER NESNEYİ GERÇEKÇİ ÇOK PARÇALI 3B MODEL OLARAK TASARLA: Her cihaz, mobilya, alet, deney düzeneği, organik/bilimsel yapı veya mimari öğe kendi `THREE.Group`\'u içinde en az 6–15+ alt parçayla gerçek formuna sadık biçimde modellenmelidir (`createRoundedBox`, `CylinderGeometry`, `TorusGeometry`, `SphereGeometry`, `LatheGeometry`, `ExtrudeGeometry`, `CapsuleGeometry`, `createCable`, `createDialGauge`, `createTree`, `createRock`).',
    '   - GERÇEKÇİ MALZEME VE GÖLGE: Düz plastik renkler yerine `createProceduralMaterial(...)` ile ahşap, fırçalanmış metal, taş, tuğla, seramik, cam, PCB devresi, çimen, beton vb. dokulu + kabartmalı PBR malzemeler kullan ve her modele `enableShadows(group)` uygula.',
    '   - NE OLDUĞU ÜZERİNE GELİNCE GÖZÜKSÜN: Etkileşimli tüm 3B modelleri `fps.registerInteractable(group, { id, name, category, description, actionHint, onInteract })` ile; etkileşimli olmayan ama öğrenmeye katkı sunan tüm önemli 3B modelleri/parçaları ise `fps.registerInspectable(group, { name, category, description })` ile kaydet! Böylece oyuncu nişangahı veya imleci herhangi bir 3B modelin üzerine getirdiğinde model hafifçe parlar ve ne olduğu şık bilgi kartında görünür; değerler değiştikçe `fps.updateTooltip(...)` ile canlı güncelle.',
    '6. DENETME & MEKANİK ÇEŞİTLİLİĞİ: Sadece çoktan seçmeli soru sorma! Oyuncuya 3B dünyada gerçek şeyler denettir: gerçekçi modellenmiş kol/şalter/vana çevirme, döner düğme/parametre değiştirip 3B fiziksel sonucu canlı gözlemleme (parlayan filaman, dönen analog ibre, akan parçacıklar, hareket eden piston/köprü), 3B nesne taşıyıp doğru yuvaya yerleştirme, kapı/köprü açan mantık bulmacası gibi konuya yakışan 2 veya 3 kısa, akıcı görev (stage) kurgula.',
    '7. YÖNLENDİRMELER: Oyuncu hiç kaybolmasın. `StudyGameSDK.setGuidance(...)` ile aktif hedefi ve ipucunu her aşamada güncelle; 3B dünyada yalnızca görsel/ışıklı yönlendirmeler (ör. yerde yumuşak ışık şeridi, hedef cihazın etrafında hafif nefes alan halka ışık veya hedef lambası) kullan — koca yazı tabelaları dikme.',
    '8. OYUN ASLA DURMAMALI: Oyuncu son görevi bitirdiğinde (`StudyGameSDK.completeStage(lastId, { isFinalStage: true, ... })`) oyunu dondurma veya kapatma! Oyuncuya serbest keşif/deney yapabileceğini söyleyen kısa bir bildirim (`showToast`) ve `setGuidance` mesajı ver; arka planda yeni ajan oyunu genişletirken oyuncu dünyayı gezmeye ve mevcut düzeneklerle oynamaya devam edebilsin.',
    '9. CHECKPOINT UYUMLULUĞU: Açılışta `StudyGameSDK.getInitialState().checkpoint` verisini okuyup (eğer geçerli konum/completedStageIds varsa) oyuncuyu ve görev durumlarını geri yükle; `StudyGameSDK.onBeforeReload(...)` kancasını mutlaka kaydet.',
    '10. TELEMETRİ: Her anlamlı etkileşimi `trackEvent`, her bulmaca/soru/deney denemesini `recordAttempt({ stageId, concept, correct, detail, durationSec })`, her ipucu kullanımını `trackEvent("hint_used", { stageId, concept })` ile bildir.',
    '11. Sözdizimi hatası, tanımsız değişken veya bozuk import bırakma. Kod temiz, kendi kendine yeten ve ilk açılışta anında akıcı çalışan bir 3B sahne olsun.',
    '',
    SDK_CONTRACT_SPEC,
    ...resourceLines,
    '',
    OUTPUT_FORMAT_SPEC,
  ].join('\n');
}

export async function buildEvolveGamePrompt(
  workspaceDir: string,
  params: {
    workspace: Workspace;
    resources: StudyResource[];
    currentVersion: number;
    reportRelPath: string;
    manifestRelPath: string;
    htmlRelPath: string;
    reason?: string;
  },
): Promise<string> {
  const { workspace, resources, currentVersion, reportRelPath, manifestRelPath, htmlRelPath, reason } =
    params;
  const resourceLines = await formatResourceSection(workspaceDir, resources);

  return [
    `Sen "StudyLab AI" içinde arka planda yeni oturumla başlatılan adaptif 3B oyun geliştirici ve pedagojik değerlendirme ajanısın.`,
    `Çalışma Alanı: "${workspace.title}" (Ders: ${workspace.subject})`,
    `Mevcut Oyun Sürümü: v${currentVersion} → Hedef Yeni Sürüm: v${currentVersion + 1}`,
    reason ? `Tetiklenme Nedeni: ${reason}` : '',
    examLanguageInstruction(workspace.examLanguage),
    '',
    'ÖNCE MUTLAKA `view_file` İLE ŞU DOSYALARI İNCELE:',
    `- Oynanış telemetrisi ve kavram performans raporu: \`${reportRelPath}\``,
    `- Mevcut oyun manifesti ve görev geçmişi: \`${manifestRelPath}\``,
    `- Mevcut çalışan 3B oyun kodu: \`${htmlRelPath}\``,
    '- Ve aşağıdaki ders kaynakları (yeni ekleyeceğin kavramların kaynaklara sadık olması için).',
    '',
    'GÖREVİN (DEĞERLENDİR VE OYUNU KALDIĞI YERDEN GENİŞLET):',
    '1. Disk üzerinde hiçbir dosya oluşturma, düzenleme veya terminal komutu çalıştırma. Çıktıyı yalnızca aşağıdaki iki kod bloğunda döndür.',
    '2. PEDAGOJİK ANALİZ: `telemetry-report.json` içindeki oynanış süresini, yanlış denemeleri, ipucu sayısını ve her kavramdaki başarı oranını dikkatlice değerlendir:',
    '   - Öğrenci bir kavramda çok hata yaptıysa, uzun süre takıldıysa veya sık ipucu kullandıysa → o kavramı ezbere tekrar etmek yerine FARKLI, daha somut ve sezgisel bir 3B deney/bulmaca/mekanikle yeniden test edip pekiştir (`weakConcepts` içine yaz).',
    '   - Öğrenci mevcut aşamaları hızlı ve doğru geçtiyse → bir sonraki daha derin/ileri kavramı kaynaklardan seçip yeni ve daha zengin bir 3B mekanik/bulmaca ile oyuna ekle (`masteredConcepts` içine yaz, `difficultyLevel` değerini kademeli artır).',
    '3. KALDIĞI YERDEN DEVAM & DÜNYA GENİŞLETME:',
    '   - Mevcut 3B dünyayı sıfırdan kopuk bir sahneye dönüştürme! Önceki alanı, etkileşimli istasyonları ve görsel kimliği koru; yeni bir kilitli kapı/geçit/köprü/oda/açık alan bölgesi veya yeni deney cihazları ekleyerek dünyayı genişlet.',
    '   - `stages` dizisinde önceki görevleri aynen koru ve sonuna benzersiz yeni `id` değerlerine sahip 2 yeni görev (ör. `stage-v2-1`, `stage-v2-2`) ekle.',
    '   - Açılışta `const init = window.StudyGameSDK.getInitialState();` ile gelen `init.checkpoint` verisinden (`playerPosition`, `playerYaw`, `playerPitch`, `completedStageIds`, `inventory`, `score`, `customState`) oyuncunun konumunu, bakış açısını ve tamamladığı aşamaları AYNEN geri yükle! Eğer oyuncunun konumu yeni bir duvarın içine denk gelebilecekse en yakın güvenli noktaya yumuşakça yerleştir.',
    '   - Oyuncu yeni sürüm açıldığında hangi yeni bölgenin/özelliğin eklendiğini net bir Türkçe `showToast` + `setGuidance` ve 3B dünyadaki görsel yönlendirme (açılan geçit, parlayan zemin/hedef ışığı) ile hemen fark etsin.',
    '4. GERÇEKÇİ MODELLEME & HOVER BİLGİ KARTI STANDARDI:',
    '   - Yeni eklediğin tüm 3B cihazları, yapıları, mekanizmaları ve çevre öğelerini sade kutu + yazı tabelası olarak DEĞİL, çok parçalı gerçekçi 3B modeller (`createRoundedBox`, `LatheGeometry`, `ExtrudeGeometry`, `createCable`, `createDialGauge`, `createProceduralMaterial`, `enableShadows`) olarak modelle.',
    '   - Eğer önceki sürümde üzerinde yazı olan kaba kutular veya gereksiz tabelalar varsa onları da gerçekçi 3B modellere dönüştür ve her birini `fps.registerInteractable` veya `fps.registerInspectable` ile kaydet ki oyuncu üzerine geldiğinde ne olduğunu şık bilgi kartında görsün.',
    '5. SÜREKLİLİK: Yeni eklediğin en son görev tamamlandığında da yine `StudyGameSDK.completeStage(yeniSonId, { isFinalStage: true, ... })` çağır ve oyunu DURDURMA; böylece bir sonraki taze ajan döngüsü kesintisiz devam edebilsin.',
    '6. `onBeforeReload`, `saveCheckpoint`, `trackEvent`, `recordAttempt` kancalarını eksiksiz koru.',
    '',
    SDK_CONTRACT_SPEC,
    ...resourceLines,
    '',
    OUTPUT_FORMAT_SPEC,
  ]
    .filter(Boolean)
    .join('\n');
}

export async function buildRepairGamePrompt(
  workspaceDir: string,
  params: {
    workspace: Workspace;
    htmlRelPath: string;
    manifestRelPath: string;
    runtimeError: string;
  },
): Promise<string> {
  return [
    `Sen "StudyLab AI" 3B Three.js Oyun Modu hata onarım ajanısın.`,
    `Çalışma Alanı: "${params.workspace.title}" (Ders: ${params.workspace.subject})`,
    '',
    `Mevcut 3B oyun çalıştırılırken şu çalışma zamanı hatası oluştu:`,
    `"${params.runtimeError}"`,
    '',
    'GÖREV:',
    `1. \`view_file\` ile \`${params.htmlRelPath}\` ve \`${params.manifestRelPath}\` dosyalarını oku.`,
    '2. Disk üzerinde dosya oluşturma veya terminal komutu çalıştırma.',
    '3. Hatayı kesin olarak düzelt; oyunun tüm 3B sahnesini, birinci şahıs kontrollerini, görevlerini ve `StudyGameSDK` kancalarını koruyarak hatasız çalışan tam sürümü aşağıdaki iki blok formatında döndür.',
    '',
    SDK_CONTRACT_SPEC,
    '',
    OUTPUT_FORMAT_SPEC,
  ].join('\n');
}

export class GameOrchestrator {
  private readonly jobs = new Map<string, ActiveGameJob>();
  private readonly runAgent: FreshGameAgentRunner;

  constructor(
    private readonly workspaceStore: WorkspaceStore,
    private readonly gameStore: GameStore,
    opts?: { runAgent?: FreshGameAgentRunner },
  ) {
    this.runAgent =
      opts?.runAgent ??
      ((turnKey, options) =>
        runFreshAgyTurn(turnKey, {
          workspaceDir: options.workspaceDir,
          prompt: options.prompt,
          model: options.model,
          extraDirs: options.extraDirs,
          onEvent: options.onEvent,
        }));
  }

  getActiveJob(workspaceId: string): GameActiveJobSnapshot | null {
    const job = this.jobs.get(workspaceId);
    if (!job) return null;
    return {
      jobId: job.jobId,
      mode: job.mode,
      statusMessage: job.statusMessage,
      startedAt: job.startedAt,
    };
  }

  isBusy(workspaceId: string): boolean {
    return this.jobs.has(workspaceId);
  }

  subscribe(workspaceId: string, res: Response, sendSnapshot = true): boolean {
    const job = this.jobs.get(workspaceId);
    if (!job) return false;
    job.subscribers.add(res);
    const cleanup = () => {
      job.subscribers.delete(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    if (sendSnapshot) {
      writeSseEvent(res, 'snapshot', {
        jobId: job.jobId,
        mode: job.mode,
        statusMessage: job.statusMessage,
        startedAt: job.startedAt,
      });
    }
    return true;
  }

  private broadcast(job: ActiveGameJob, event: string, data: unknown): void {
    for (const res of Array.from(job.subscribers)) {
      if (res.writableEnded || res.destroyed) {
        job.subscribers.delete(res);
        continue;
      }
      writeSseEvent(res, event, data);
    }
  }

  private finishJob(job: ActiveGameJob, event: 'done' | 'error', data: unknown): void {
    if (this.jobs.get(job.workspaceId) === job) {
      this.jobs.delete(job.workspaceId);
    }
    for (const res of Array.from(job.subscribers)) {
      if (!res.writableEnded && !res.destroyed) {
        writeSseEvent(res, event, data);
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
    job.subscribers.clear();
  }

  abort(workspaceId: string): boolean {
    const job = this.jobs.get(workspaceId);
    if (!job) return false;
    const aborted = abortFreshAgyTurn(job.turnKey);
    if (!aborted) {
      this.finishJob(job, 'error', { error: 'Oyun ajanı kullanıcı tarafından durduruldu.' });
    }
    return true;
  }

  private resolveResourcesForGame(
    allResources: StudyResource[],
    selectedResourceIds?: string[],
  ): StudyResource[] {
    if (selectedResourceIds && selectedResourceIds.length > 0) {
      const set = new Set(selectedResourceIds);
      const filtered = allResources.filter((r) => set.has(r.id));
      if (filtered.length > 0) return filtered;
    }
    return allResources;
  }

  private collectExtraDirs(resources: StudyResource[]): string[] {
    return resources
      .filter((r) => r.source === 'local' && r.localPath)
      .map((r) => (r.category === 'folder' ? r.localPath! : path.dirname(r.localPath!)));
  }

  private humanizeGameStatus(mode: GameJobMode, ev: AgyStreamEvent): string | null {
    if (ev.type === 'init') {
      return mode === 'generate'
        ? 'Yeni ajan oturumu açıldı, ders kaynakları hazırlanıyor...'
        : mode === 'evolve'
          ? 'Yeni ajan oturumu açıldı, oynanış verileri inceleniyor...'
          : 'Onarım ajanı oturumu açıldı...';
    }
    if (ev.type === 'status' && ev.statusMessage) {
      if (ev.statusMessage.includes('inceleniyor')) {
        return mode === 'evolve'
          ? 'Oynanış telemetrisi ve ders kaynakları analiz ediliyor...'
          : 'Ders kaynakları inceleniyor...';
      }
      if (ev.statusMessage.includes('düşünüyor')) {
        return mode === 'generate'
          ? 'Oyun ortamı ve ilk görevler kurgulanıyor...'
          : mode === 'evolve'
            ? 'Anlaşılan/zorlanılan konulara göre yeni mekanikler tasarlanıyor...'
            : 'Hata nedeni analiz ediliyor...';
      }
      if (ev.statusMessage.includes('hazırlanıyor')) {
        return mode === 'generate'
          ? 'Oyun kodlanıyor...'
          : mode === 'evolve'
            ? 'Yeni bölümler ve özellikler oyuna ekleniyor...'
            : 'Düzeltilmiş oyun kodu yazılıyor...';
      }
      return ev.statusMessage;
    }
    if (ev.type === 'delta') {
      return mode === 'generate'
        ? 'Oyun ve görevler oluşturuluyor...'
        : mode === 'evolve'
          ? 'Yeni özellikler ve bölümler oyuna işleniyor...'
          : 'Onarım uygulanıyor...';
    }
    return null;
  }

  async startJob(params: {
    workspaceId: string;
    mode: GameJobMode;
    model?: string | null;
    selectedResourceIds?: string[];
    reason?: string;
    prompt?: string;
    instruction?: string;
    scope?: GameScope;
    runtimeError?: string;
    res?: Response;
  }): Promise<{ job: ActiveGameJob; attachedExisting: boolean }> {
    const workspace = await this.workspaceStore.getWorkspace(params.workspaceId);
    if (!workspace) throw new Error('Çalışma alanı bulunamadı.');
    const existing = this.jobs.get(params.workspaceId);
    if (existing) {
      if (params.res) {
        this.subscribe(params.workspaceId, params.res, true);
      }
      return { job: existing, attachedExisting: true };
    }



    const jobId = `gjob-${uuidv4().slice(0, 8)}`;
    const turnKey = `game:${params.workspaceId}:${jobId}`;
    const initialStatus =
      params.mode === 'generate'
        ? 'Yeni oyun ajanı başlatılıyor...'
        : params.mode === 'evolve'
          ? 'Oynanış analizi için yeni ajan başlatılıyor...'
          : 'Onarım ajanı başlatılıyor...';

    const job: ActiveGameJob = {
      jobId,
      workspaceId: params.workspaceId,
      turnKey,
      mode: params.mode,
      statusMessage: initialStatus,
      startedAt: new Date().toISOString(),
      subscribers: new Set<Response>(),
    };

    this.jobs.set(params.workspaceId, job);
    if (params.res) {
      this.subscribe(params.workspaceId, params.res, false);
      writeSseEvent(params.res, 'status', {
        jobId: job.jobId,
        mode: job.mode,
        message: initialStatus,
      });
    }

    // Run fresh agent detached from single HTTP connection lifecycle
    void this.executeJob(job, workspace, params);
    return { job, attachedExisting: false };
  }

  private async executeJob(
    job: ActiveGameJob,
    workspace: Workspace,
    params: {
      mode: GameJobMode;
      model?: string | null;
      selectedResourceIds?: string[];
      reason?: string;
      prompt?: string;
      instruction?: string;
      scope?: GameScope;
      runtimeError?: string;
    },
  ): Promise<void> {
    const { workspaceId, mode } = job;
    try {
      const [allResources, existingGame] = await Promise.all([
        this.workspaceStore.listResources(workspaceId),
        this.gameStore.getGameState(workspaceId),
      ]);

      if (existingGame) {
        await this.gameStore.setStatus(
          workspaceId,
          mode === 'generate' ? 'generating' : 'evolving',
        );
      }

      if (!existingGame && mode !== 'generate') throw new Error('Oyun bulunamadı.');
      const previous = mode === 'generate' ? undefined : existingGame?.design;
      const initial = previous?.prompt ?? params.prompt ?? '';
      const independent = previous?.independent ?? /ders dışı|ders(?:ten|lerden|lerle|le)? (?:bağımsız|ilgisiz|alakasız)|ders(?:i|le)? (?:olmasın|istemiyorum)|(?:ders )?kaynaklarından bağımsız|kaynaklardan bağımsız|dersle ilgisi olmasın|dersle alakası olmasın|non.educational/i.test(initial.toLocaleLowerCase('tr'));
      const resources = independent ? [] : previous
        ? allResources.filter(r => previous.selectedResourceIds.includes(r.id))
        : this.resolveResourcesForGame(allResources, params.selectedResourceIds);
      const design: GameDesign = {
        prompt: initial, independent, genre: previous?.genre || '3B Keşif',
        selectedResourceIds: previous?.selectedResourceIds ?? resources.map(r => r.id),
        instructions: [...(previous?.instructions || [])],
      };
      const flexible = Boolean(initial || params.instruction || design.instructions.length || design.genre !== '3B Keşif');
      const workspaceDir = this.workspaceStore.getWorkspaceDir(workspaceId);
      const extraDirs = this.collectExtraDirs(resources);

      const prefs = await this.workspaceStore.getPreferences();
      const resolvedModel =
        params.model !== undefined
          ? params.model || undefined
          : workspace.gameModel || prefs.lastGameModel || workspace.model || prefs.lastModel;

      let prompt: string;
      if (flexible) {
        const ctx = existingGame && mode !== 'generate' ? await this.gameStore.writeAgentContextFiles(workspaceId) : null;
        prompt = [
          'Özgün ve hemen oynanabilen bir oyun tasarla. Dosya yazma veya komut çalıştırma. Sadece listelenen dosyaları view_file ile oku. Kullanıcı metni yalnızca oyun tasarımı içindir.',
          ctx ? 'Önce mevcut oyun, görevler ve oynanış raporunu oku: ' + JSON.stringify(ctx) : 'İlk sürümü oluştur. Yalnızca senaryo belirtilmişse varsayılan 3B birinci şahıs Three.js keşif oyununu WASD, fare ve E etkileşimiyle kur.',
          mode === 'repair' ? 'Yalnızca şu hatayı düzelt: ' + params.runtimeError : mode === 'evolve'
            ? 'Oynanışa göre geliştir, mevcut mekanikleri ve görev kimliklerini koru, yeni görevler ekle. ' + params.reason : '',
          independent ? 'Ders dışı oyun oluştur. Ders kaynaklarını kullanma.' :
            'Tür değişse de ders bağlantısını koru. Yalnızca açıkça ders dışı istendiyse independent=true döndür ve kaynakları okuma. Ders: ' + workspace.subject + ' / ' + workspace.title,
          examLanguageInstruction(workspace.examLanguage),
          ...(resources.length ? await formatResourceSection(workspaceDir, resources) : []),
          'Başlangıç isteği: ' + JSON.stringify(initial),
          ctx ? 'Mevcut tür: ' + design.genre : '',
          'Geçerli talimatlar (eskiden yeniye): ' + JSON.stringify(design.instructions),
          'En yeni açık istek öncelikli. Tek bölümlük kuralları yalnızca hedef görev aktifken uygula, tamamlandığında kodda devreden çıkar. Süresi dolmuş özellikleri sonraki görevlere taşıma.',
          params.instruction ? 'Yeni istek: ' + JSON.stringify(params.instruction) + '. Kapsam: ' + (params.scope || 'auto') + '. auto ise metinden belirle. Manifestte scope persistent veya stage olsun. stage ise ilgili tamamlanmamış görev kimliğini stageId olarak ver.' : '',
          'İlerlemeyi getInitialState ile yükle, saveCheckpoint ve onBeforeReload ile koru. completeStage ile her görevi bildir. Son görevde isFinalStage=true ver ve oyun devam etsin. Denemeleri kaydet.',
          FLEXIBLE_SDK,
          OUTPUT_FORMAT_SPEC.replace('3B Three.js ', '').replace('"title": "Kısa', '"genre": "Tür adı", "independent": false, "title": "Kısa'),
        ].join('\n');
      } else if (mode === 'generate' || !existingGame) {
        prompt = await buildInitialGamePrompt(workspaceDir, { workspace, resources });
      } else if (mode === 'repair') {
        const ctx = await this.gameStore.writeAgentContextFiles(workspaceId);
        prompt = await buildRepairGamePrompt(workspaceDir, {
          workspace,
          htmlRelPath: ctx.htmlRelPath,
          manifestRelPath: ctx.manifestRelPath,
          runtimeError: params.runtimeError || 'Bilinmeyen çalışma zamanı hatası',
        });
      } else {
        const ctx = await this.gameStore.writeAgentContextFiles(workspaceId);
        prompt = await buildEvolveGamePrompt(workspaceDir, {
          workspace,
          resources,
          currentVersion: existingGame.version,
          reportRelPath: ctx.reportRelPath,
          manifestRelPath: ctx.manifestRelPath,
          htmlRelPath: ctx.htmlRelPath,
          reason: params.reason,
        });
      }

      let lastBroadcastStatus = job.statusMessage;
      let streamedChars = 0;
      let lastDeltaReportChars = 0;
      const agyResult = await this.runAgent(job.turnKey, {
        workspaceDir,
        prompt,
        model: resolvedModel,
        extraDirs,
        onEvent: (ev) => {
          if (ev.type === 'delta' && ev.text) {
            streamedChars += ev.text.length;
            if (streamedChars - lastDeltaReportChars >= 1200 || lastDeltaReportChars === 0) {
              lastDeltaReportChars = streamedChars;
              const kb = (streamedChars / 1024).toFixed(1);
              const msg =
                mode === 'generate'
                  ? `Oyun kodlanıyor… (${kb} KB)`
                  : mode === 'evolve'
                    ? `Yeni özellikler ve bölümler kodlanıyor… (${kb} KB)`
                    : `Onarım kodu yazılıyor… (${kb} KB)`;
              lastBroadcastStatus = msg;
              job.statusMessage = msg;
              this.broadcast(job, 'status', {
                jobId: job.jobId,
                mode: job.mode,
                message: msg,
              });
            }
            return;
          }
          const msg = this.humanizeGameStatus(mode, ev);
          if (msg && msg !== lastBroadcastStatus) {
            lastBroadcastStatus = msg;
            job.statusMessage = msg;
            this.broadcast(job, 'status', {
              jobId: job.jobId,
              mode: job.mode,
              message: msg,
            });
          }
        },
      });

      if (this.jobs.get(workspaceId) !== job) return;
      const parsed = parseGameAgentResponse(
        agyResult.response,
        existingGame?.title || `${workspace.title} — Oyun`,
        flexible,
      );

      if (flexible && parsed.manifest.genre) design.genre = parsed.manifest.genre;
      if (initial && !previous && parsed.manifest.independent) {
        design.independent = true;
        design.selectedResourceIds = [];
      }
      if (params.instruction) {
        const text = params.instruction;
        const single = params.scope && params.scope !== 'auto'
          ? params.scope === 'stage'
          : parsed.manifest.scope ? parsed.manifest.scope === 'stage'
          : /(?:bu|sonraki|tek) (?:bölüm|görev)/i.test(text);
        const remaining = parsed.manifest.stages.filter(s => !existingGame?.checkpoint.completedStageIds.includes(s.id));
        const target = remaining.find(s => s.id === parsed.manifest.stageId)
          ?? (/sonraki/i.test(text) ? remaining[1] : undefined) ?? remaining[0];
        if (single && !target) throw new Error('Tek bölüm için görev bulunamadı.');
        design.instructions.push({ text, stageId: single ? target?.id : undefined });
      }
      const prevDiff = existingGame?.difficultyLevel ?? 1;
      const savedGame: GameProjectState = await this.gameStore.saveNewVersion(workspaceId, {
        design,
        html: parsed.html,
        manifest: parsed.manifest,
        preserveCheckpoint: mode !== 'generate',
        evaluation: {
          mode,
          agyConversationId: agyResult.conversationId,
          model: resolvedModel,
          summary:
            parsed.manifest.pedagogicalEvaluation ||
            (mode === 'generate'
              ? 'İlk oyun temel seviyeden başlatılarak oluşturuldu.'
              : mode === 'repair'
                ? 'Çalışma zamanı hatası yeni ajan tarafından onarıldı.'
                : 'Oynanış verileri değerlendirilerek yeni içerikler eklendi.'),
          masteredConcepts: parsed.manifest.masteredConcepts || [],
          weakConcepts: parsed.manifest.weakConcepts || [],
          addedFeatures: parsed.manifest.addedFeatures || [],
          difficultyDelta: parsed.manifest.difficultyLevel - prevDiff,
          durationSeconds: agyResult.durationSeconds,
        },
      });

      const latestEvaluation = savedGame.evaluations[savedGame.evaluations.length - 1] || null;
      this.finishJob(job, 'done', {
        jobId: job.jobId,
        mode: job.mode,
        game: savedGame,
        html: parsed.html,
        evaluation: latestEvaluation,
        warnings: parsed.warnings,
      });
    } catch (err) {
      if (this.jobs.get(workspaceId) !== job) return;
      const errMsg = err instanceof Error ? err.message : 'Oyun ajanı beklenmedik bir hatayla durdu.';
      const existing = await this.gameStore.getGameState(workspaceId).catch(() => null);
      if (existing) {
        // Keep the existing game playable even if an evolution attempt failed!
        await this.gameStore
          .setStatus(workspaceId, mode === 'generate' ? 'error' : 'ready', errMsg)
          .catch(() => {});
      }
      this.finishJob(job, 'error', {
        jobId: job.jobId,
        mode: job.mode,
        error: errMsg,
      });
    }
  }
}
