import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { split, type SplitResult } from "../../src/split.js";
import { LocalWhisperTranscriber } from "../../src/restyle/transcript.js";
import { alignWords } from "../../src/split/align.js";
import { ff } from "../brique1/helpers.js";
import { decodeAudio, makeLong, pixelAt, probeClip, rms, writeWords, type LongTruth, type TWord } from "./helpers.js";
import { TSX_CLI } from "../tsx.js";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "brique7-"));
const tmpBefore = new Set(readdirSync(tmpdir()).filter((f) => f.startsWith("split-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cli = (...args: string[]) => spawnSync(process.execPath, [TSX_CLI, join(root, "src/split.ts"), ...args], { encoding: "utf8", cwd: root });
const sec = (r: SplitResult, k: string) => r.timings[k] ?? 0;

// ───────────────────────── sources partagées ─────────────────────────
let s10: LongTruth;
let s10words: string;
let r10: SplitResult;
let s30: LongTruth;
let r30: SplitResult;
let analysis30 = 0;
let render30 = 0;

beforeAll(async () => {
  // 10 min, 5 passages plantés
  s10 = makeLong(dir, "s10", { duration: 600, planted: [40, 150, 260, 370, 480], plantedLen: 32 });
  s10words = writeWords(join(dir, "s10.json"), s10.words);
  r10 = await split(s10.file, join(dir, "out10"), { clips: 8, transcript: s10words });
  // 30 min, 15 passages plantés
  s30 = makeLong(dir, "s30", { duration: 1800, planted: Array.from({ length: 15 }, (_, k) => 40 + k * 118), plantedLen: 32, seed: 2 });
  const w30 = writeWords(join(dir, "s30.json"), s30.words);
  const t = Date.now();
  r30 = await split(s30.file, join(dir, "out30"), { clips: 15, transcript: w30, log: (l) => console.log(l) });
  void t;
  analysis30 = ["version réduite", "analyse audio et mouvement", "transcription", "sélection"].reduce((a, k) => a + sec(r30, k), 0);
  render30 = sec(r30, "rendu des clips");
}, 3_000_000);

// ───────────────────────── 1. aucune coupe dans un mot ─────────────────────────
describe("brique 7 — 1. aucune coupe dans un mot", () => {
  it("débuts et fins à ≥ 2 frames de toute frontière de mot, sur des phrases entières, son coupé net", () => {
    const fps = s10.fps;
    const bounds = s10.words.flatMap((w) => [w.start_s, w.end_s]);
    expect(r10.manifest.clips.length).toBe(8);
    for (const c of r10.manifest.clips) {
      const a = c.start_frame / fps;
      const b = c.end_frame / fps;
      for (const x of bounds) {
        expect(Math.abs(a - x), `${c.file} début ${a} / frontière ${x}`).toBeGreaterThanOrEqual(2 / fps - 1e-9);
        expect(Math.abs(b - x), `${c.file} fin ${b} / frontière ${x}`).toBeGreaterThanOrEqual(2 / fps - 1e-9);
      }
      const first = s10.words.findIndex((w) => w.start_s >= a);
      const last = s10.words.reduce((acc, w, i) => (w.end_s <= b ? i : acc), -1);
      expect(s10.sentenceStarts, `${c.file} ne commence pas sur le 1er mot d'une phrase (mot ${first})`).toContain(first);
      expect(s10.sentenceEnds, `${c.file} ne finit pas sur le dernier mot d'une phrase (mot ${last})`).toContain(last);
      // aucun mot entre le début du clip et son premier mot / son dernier mot et la fin (ce serait un mot tronqué)
      expect(s10.words.filter((w) => w.start_s < a && w.end_s > a)).toEqual([]);
      expect(s10.words.filter((w) => w.start_s < b && w.end_s > b)).toEqual([]);
      // vrai son du clip : silencieux pendant les 2 premières et les 2 dernières frames
      const audio = decodeAudio(join(r10.outDir, c.file));
      const n = Math.round((2 / fps) * 16000);
      expect(rms(audio, 0, n), `${c.file} : son dans les 2 premières frames`).toBeLessThan(0.01);
      expect(rms(audio, audio.length - n), `${c.file} : son dans les 2 dernières frames`).toBeLessThan(0.01);
    }
  });
});

// ───────────────────────── 2, 3, 4, 6, 12 : source de 30 min ─────────────────────────
describe("brique 7 — source synthétique de 30 min, 15 clips", () => {
  it("2. 15 clips, chacun dans [min, max]", () => {
    expect(r30.manifest.clips).toHaveLength(15);
    for (const c of r30.manifest.clips) {
      expect(c.duration_s).toBeGreaterThanOrEqual(20);
      expect(c.duration_s).toBeLessThanOrEqual(60);
      const info = probeClip(join(r30.outDir, c.file));
      expect(Math.abs(info.duration - c.duration_s)).toBeLessThan(0.1);
    }
    expect(r30.manifest.warnings).toEqual([]);
  });

  it("3. intervalles disjoints, écart ≥ 2 s, ordre chronologique", () => {
    const cs = r30.manifest.clips;
    for (let i = 1; i < cs.length; i++) {
      expect(cs[i]!.start_s, `${cs[i]!.file} chevauche ${cs[i - 1]!.file}`).toBeGreaterThanOrEqual(cs[i - 1]!.end_s + 2 - 1e-6);
      expect(cs[i]!.file > cs[i - 1]!.file).toBe(true);
    }
  });

  it("4. ≥ 80 % des clips recouvrent un passage planté à plus de 70 %", () => {
    let good = 0;
    const lines: string[] = [];
    for (const c of r30.manifest.clips) {
      const cover = s30.planted.reduce((acc, [a, b]) => acc + Math.max(0, Math.min(b, c.end_s) - Math.max(a, c.start_s)), 0) / c.duration_s;
      lines.push(`${c.file} ${(cover * 100).toFixed(0)} %`);
      if (cover > 0.7) good++;
    }
    console.log(`Qualité de la sélection : ${good}/15 clips sur un passage planté (${lines.join(", ")})`);
    expect(good / 15).toBeGreaterThanOrEqual(0.8);
  });

  it("6. 1080×1920, bon fps, audio présent, source 16:9 recadrée « cover » (repère central)", () => {
    for (const c of r30.manifest.clips.slice(0, 5)) {
      const info = probeClip(join(r30.outDir, c.file));
      expect([info.width, info.height]).toEqual([1080, 1920]);
      expect(info.fps).toBeCloseTo(25, 3);
      expect(info.hasAudio).toBe(true);
      expect(info.vcodec).toBe("h264");
      // le carré rouge de 20 px au centre de la source (16:9) est agrandi par le « cover » et reste au centre du clip vertical
      const [r, g, b] = pixelAt(join(r30.outDir, c.file), 30, 540, 960);
      expect(r, `${c.file} centre ${[r, g, b]}`).toBeGreaterThan(180);
      expect(g).toBeLessThan(90);
      expect(b).toBeLessThan(90);
      // 16:9 → 9:16 : 1080 px de large couvrent environ 31 % de la source ; le carré (20 px) mesure ≈ 107 px une fois agrandi
      const left = pixelAt(join(r30.outDir, c.file), 30, 540 - 80, 960)[0];
      const right = pixelAt(join(r30.outDir, c.file), 30, 540 + 80, 960)[0];
      expect(left < 120 || right < 120, "le repère ne doit pas couvrir 160 px de large").toBe(true);
    }
  });

  it("12. temps : analyse < 5 min, rendu de 15 clips < 10 min ; fichiers temporaires supprimés", () => {
    console.log(`TEMPS source 30 min : analyse ${analysis30.toFixed(1)} s (réduit ${sec(r30, "version réduite").toFixed(1)} + audio/mouvement ${sec(r30, "analyse audio et mouvement").toFixed(1)} + sélection ${sec(r30, "sélection").toFixed(1)}), rendu des 15 clips ${render30.toFixed(1)} s`);
    expect(analysis30).toBeLessThan(300);
    expect(render30).toBeLessThan(600);
    const left = readdirSync(tmpdir()).filter((f) => f.startsWith("split-") && !tmpBefore.has(f));
    expect(left, "dossiers temporaires oubliés").toEqual([]);
  });
});

// ───────────────────────── 5. synchro image / son ─────────────────────────
describe("brique 7 — 5. synchro image et son", () => {
  it("chaque clip montre l'image et joue le son du même instant, à ±1 frame", async () => {
    const fps = 30;
    const dur = 150;
    const sr = 16000;
    const pcm = Buffer.alloc(dur * sr * 2);
    for (let k = 1; k < dur; k++) for (let i = 0; i < 0.02 * sr; i++) pcm.writeInt16LE(Math.round(0.8 * 32767 * Math.sin((2 * Math.PI * 1000 * i) / sr)), (k * sr + i) * 2);
    const hdr = Buffer.alloc(44);
    hdr.write("RIFF", 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write("WAVEfmt ", 8); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(sr, 24); hdr.writeUInt32LE(sr * 2, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34); hdr.write("data", 36); hdr.writeUInt32LE(pcm.length, 40);
    writeFileSync(join(dir, "sync.wav"), Buffer.concat([hdr, pcm]));
    ff([
      "-f", "lavfi", "-i", `color=c=0x303030:s=640x360:r=${fps}:d=${dur}`, "-i", join(dir, "sync.wav"),
      "-vf", "drawbox=x=300:y=20:w=40:h=40:color=white:t=fill:enable='eq(mod(n,30),0)',drawbox=x=310:y=170:w=20:h=20:color=red:t=fill,format=yuv420p",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-g", "30", "-c:a", "aac", "-b:a", "96k", join(dir, "sync.mp4"),
    ]);
    // transcript régulier : phrases de 8 mots, pause de 1 s
    const words: TWord[] = [];
    let t = 0.4;
    for (let i = 0; i < 400 && t < dur - 3; i++) {
      words.push({ text: `m${i}`, start_s: Number(t.toFixed(3)), end_s: Number((t + 0.3).toFixed(3)) });
      t += 0.3 + ((i + 1) % 8 === 0 ? 1.0 : 0.2);
    }
    const r = await split(join(dir, "sync.mp4"), join(dir, "outsync"), { clips: 3, min: 10, max: 14, transcript: writeWords(join(dir, "sync.json"), words) });
    expect(r.manifest.clips.length).toBe(3);
    for (const c of r.manifest.clips) {
      const file = join(r.outDir, c.file);
      // image : frames blanches du repère (une par seconde de source, toutes les 30 frames)
      const v = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-vf", "crop=100:100:450:150,scale=1:1,format=gray", "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 }).stdout;
      const flashes = [...v].flatMap((x, i) => (x > 150 ? [i] : []));
      const wantFlash: number[] = [];
      for (let F = Math.ceil(c.start_frame / 30) * 30; F < c.end_frame; F += 30) wantFlash.push(F - c.start_frame);
      expect(flashes.length, `${c.file} flashes ${flashes} attendus ${wantFlash}`).toBe(wantFlash.length);
      flashes.forEach((f, i) => expect(Math.abs(f - wantFlash[i]!), `${c.file} image : flash ${f} attendu ${wantFlash[i]}`).toBeLessThanOrEqual(1));
      // son : début de chaque bip de 1 kHz (une par seconde de source)
      const a = decodeAudio(file);
      const win = 80;
      const onsets: number[] = [];
      for (let i = win; i + win < a.length; i += 1) {
        if (Math.abs(a[i]!) > 0.3 && (onsets.length === 0 || i - onsets[onsets.length - 1]! > sr * 0.5)) {
          // recule jusqu'au vrai début (premier échantillon > 0.05 avant ce pic)
          let j = i;
          while (j > 0 && Math.abs(a[j - 1]!) > 0.02) j--;
          onsets.push(j);
        }
      }
      const wantBeep: number[] = [];
      for (let k = Math.ceil(c.start_s); k < c.end_s - 0.05; k++) wantBeep.push(k - c.start_frame / fps);
      expect(onsets.length, `${c.file} bips ${onsets.length} attendus ${wantBeep.length}`).toBe(wantBeep.length);
      onsets.forEach((o, i) => expect(Math.abs(o / sr - wantBeep[i]!) * fps, `${c.file} son : bip ${i}`).toBeLessThanOrEqual(1));
    }
  }, 900_000);
});

// ───────────────────────── 7. déterminisme ─────────────────────────
describe("brique 7 — 7. déterminisme", () => {
  const frames = (f: string) => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", f, "-map", "0:v:0", "-f", "framemd5", "-"], { encoding: "utf8", maxBuffer: 1 << 28 }).stdout.split("\n").filter((l) => !l.startsWith("#")).map((l) => l.split(",").pop()).join("");
  it("deux exécutions identiques : même manifest, mêmes frames ; deux graines : même choix (aucune égalité de score)", async () => {
    const again = await split(s10.file, join(dir, "out10b"), { clips: 8, transcript: s10words });
    expect(JSON.stringify(again.manifest.clips)).toBe(JSON.stringify(r10.manifest.clips));
    for (const c of r10.manifest.clips.slice(0, 3)) expect(frames(join(again.outDir, c.file))).toBe(frames(join(r10.outDir, c.file)));
    const seeded = await split(s10.file, join(dir, "out10c"), { clips: 8, transcript: s10words, seed: 5 });
    expect(seeded.manifest.clips.map((c) => [c.start_frame, c.end_frame])).toEqual(r10.manifest.clips.map((c) => [c.start_frame, c.end_frame]));
  }, 900_000);
});

// ───────────────────────── 8. pas assez de matière ─────────────────────────
describe("brique 7 — 8. pas assez de matière", () => {
  let s90: LongTruth;
  beforeAll(() => {
    s90 = makeLong(dir, "s90", { duration: 90, planted: [10], plantedLen: 30, seed: 3 });
    writeWords(join(dir, "s90.json"), s90.words);
  });
  it("90 s avec --clips 15 : moins de clips et un avertissement clair, code 0", () => {
    const r = cli(s90.file, join(dir, "out90"), "--clips", "15", "--transcript", join(dir, "s90.json"));
    expect(r.status, r.stderr).toBe(0);
    const m = JSON.parse(readFileSync(join(dir, "out90/manifest.json"), "utf8"));
    expect(m.clips.length).toBeGreaterThan(0);
    expect(m.clips.length).toBeLessThan(15);
    expect(r.stderr).toMatch(/ATTENTION : Seulement \d+ clip\(s\) valide\(s\) sur 15/);
  });
  it("avec --strict : code ≠ 0 et message clair", () => {
    const r = cli(s90.file, join(dir, "out90s"), "--clips", "15", "--transcript", join(dir, "s90.json"), "--strict");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Seulement \d+ clip\(s\) valide\(s\) sur 15.*--strict/);
  });
  it("sans voix : erreur claire, ou découpe avec --allow-no-speech", () => {
    // 120 s, pas de piste audio, un changement de couleur toutes les 20 s
    const f = join(dir, "muet.mp4");
    ff(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=120", "-vf", "hue=h=t*18,format=yuv420p", "-an", "-c:v", "libx264", "-preset", "ultrafast", f]);
    const no = cli(f, join(dir, "outmuet"), "--clips", "3", "--min", "10", "--max", "30");
    expect(no.status).not.toBe(0);
    expect(no.stderr).toMatch(/Aucune voix.*--allow-no-speech/);
    // audio présent mais bouts de sons : pas de voix non plus (transcript vide)
    writeFileSync(join(dir, "vide.json"), "[]");
    const vide = cli(s90.file, join(dir, "outvide"), "--transcript", join(dir, "vide.json"));
    expect(vide.status).not.toBe(0);
    expect(vide.stderr).toMatch(/Aucune voix/);
    const ok = cli(s90.file, join(dir, "outvide2"), "--transcript", join(dir, "vide.json"), "--allow-no-speech", "--clips", "2", "--min", "10", "--max", "30");
    expect(ok.status, ok.stderr).toBe(0);
    const m = JSON.parse(readFileSync(join(dir, "outvide2/manifest.json"), "utf8"));
    expect(m.clips.length).toBeGreaterThan(0);
    expect(m.warnings.join(" ")).toMatch(/Aucune voix/);
  }, 600_000);
});

// ───────────────────────── 10. reprise ─────────────────────────
describe("brique 7 — 10. reprise", () => {
  it("relancer sans rien changer ne refait aucun clip (< 10 % du temps) ; changer --clips invalide la reprise", async () => {
    const out = join(dir, "outresume");
    let t = Date.now();
    const first = await split(s10.file, out, { clips: 4, transcript: s10words });
    const t1 = Date.now() - t;
    const mt = first.manifest.clips.map((c) => statSync(join(out, c.file)).mtimeMs);
    t = Date.now();
    const second = await split(s10.file, out, { clips: 4, transcript: s10words });
    const t2 = Date.now() - t;
    console.log(`REPRISE : premier passage ${(t1 / 1000).toFixed(1)} s, second ${(t2 / 1000).toFixed(2)} s (${((100 * t2) / t1).toFixed(1)} %)`);
    expect(second.resumed).toBe(true);
    expect(t2).toBeLessThan(t1 * 0.1);
    expect(second.manifest.clips.map((c) => statSync(join(out, c.file)).mtimeMs)).toEqual(mt);
    const third = await split(s10.file, out, { clips: 3, transcript: s10words });
    expect(third.resumed).toBe(false);
    expect(third.manifest.clips).toHaveLength(3);
    expect(third.manifest.requested_clips).toBe(3);
    expect(existsSync(join(out, "clip_04.mp4"))).toBe(false);
  }, 900_000);

  it("un clip supprimé est refait, les autres sont gardés (reprise après interruption)", async () => {
    const out = join(dir, "outresume2");
    const first = await split(s10.file, out, { clips: 3, transcript: s10words });
    const keep = statSync(join(out, "clip_01.mp4")).mtimeMs;
    rmSync(join(out, "clip_02.mp4"));
    const again = await split(s10.file, out, { clips: 3, transcript: s10words });
    expect(existsSync(join(out, "clip_02.mp4"))).toBe(true);
    expect(statSync(join(out, "clip_01.mp4")).mtimeMs).toBe(keep);
    expect(again.manifest.clips).toEqual(first.manifest.clips);
  }, 900_000);
});

// ───────────────────────── 11. erreurs ─────────────────────────
describe("brique 7 — 11. erreurs", () => {
  const bad = (name: string, args: string[], re: RegExp) =>
    it(name, () => {
      const r = cli(...args);
      expect(r.status, r.stdout + r.stderr).not.toBe(0);
      expect(r.stderr).toMatch(re);
      expect(r.stderr).not.toMatch(/at .*\.ts:\d+/); // pas de trace d'appels
    });
  bad("fichier absent", [join(dir, "nexiste-pas.mp4"), join(dir, "o1")], /Fichier introuvable/);
  bad("fichier qui n'est pas une vidéo", [join(dir, "s10.json"), join(dir, "o2")], /pas une vidéo/);
  bad("transcript JSON illisible", [join(dir, "s90.mp4"), join(dir, "o3"), "--transcript", join(dir, "s10.wav")], /Transcript invalide/);
  bad("transcript de forme invalide", [join(dir, "s90.mp4"), join(dir, "o4"), "--transcript", (() => { writeFileSync(join(dir, "mauvais.json"), JSON.stringify([{ text: "a", start_s: 2, end_s: 1 }])); return join(dir, "mauvais.json"); })()], /Transcript invalide.*finit/);
  bad("transcript absent du disque", [join(dir, "s90.mp4"), join(dir, "o5"), "--transcript", join(dir, "rien.json")], /Transcript introuvable/);
  bad("--min plus grand que --max", [join(dir, "s90.mp4"), join(dir, "o6"), "--min", "40", "--max", "20"], /--min .* plus grand que --max/);
  bad("--clips invalide", [join(dir, "s90.mp4"), join(dir, "o7"), "--clips", "0"], /--clips/);
  bad("option inconnue", [join(dir, "s90.mp4"), join(dir, "o8"), "--nimporte"], /Option inconnue/);
  bad("dossier de sortie non inscriptible", [join(dir, "s90.mp4"), join(dir, "s10.json", "sous-dossier"), "--transcript", join(dir, "s90.json")], /non inscriptible/);
  bad("style inconnu pour --restyle", [join(dir, "s90.mp4"), join(dir, "o9"), "--transcript", join(dir, "s90.json"), "--restyle", "style-qui-n-existe-pas"], /Style inconnu/);
});

// ───────────────────────── 9. chaînage avec la brique 6 ─────────────────────────
describe("brique 7 — 9. chaînage --restyle", () => {
  it("5 clips stylisés valides, de la durée du clip à ±0,5 s ; temps de chaque étape affiché", async () => {
    const src = makeLong(dir, "s300", { duration: 300, planted: [20, 80, 140, 200, 250], plantedLen: 16, seed: 4 });
    const words = writeWords(join(dir, "s300.json"), src.words);
    const lines: string[] = [];
    const t = Date.now();
    const r = await split(src.file, join(dir, "out300"), { clips: 5, min: 8, max: 14, transcript: words, restyle: join(root, "styles/demo-rapide/style.json"), log: (l) => (lines.push(l), console.log(l)) });
    const total = (Date.now() - t) / 1000;
    console.log(`CHAÎNAGE : durée totale ${total.toFixed(1)} s ; étapes ${JSON.stringify(Object.fromEntries(Object.entries(r.timings).map(([k, v]) => [k, Number(v.toFixed(1))])))}`);
    expect(r.manifest.clips).toHaveLength(5);
    expect(r.styled).toHaveLength(5);
    for (const [i, c] of r.manifest.clips.entries()) {
      const info = probeClip(r.styled[i]!);
      expect([info.width, info.height]).toEqual([1080, 1920]);
      expect(info.hasAudio).toBe(true);
      expect(info.nbFrames).toBeGreaterThan(0);
      expect(Math.abs(info.duration - c.duration_s), `${c.file} stylisé ${info.duration} s pour un clip de ${c.duration_s} s`).toBeLessThanOrEqual(0.5);
    }
    expect(Object.keys(r.timings).some((k) => k.startsWith("stylisation clip_"))).toBe(true);
    expect(lines.join("\n")).toMatch(/stylisé en/);
  }, 3_000_000);
});

// ───────────────────────── 14. vraie voix (optionnel) ─────────────────────────
describe("brique 7 — 14. vraie voix", () => {
  const mp3 = join(root, "tests/golden/shorts-audio.mp3");
  const truth = join(root, "tests/golden/shorts-audio.words.json");
  const ready = existsSync(mp3) && existsSync(truth) && LocalWhisperTranscriber.moduleAvailable();
  if (!existsSync(truth)) console.warn("SKIPPED vraie voix : tests/golden/shorts-audio.words.json absent (à relire et fournir par Felix, jamais inventé par l'agent ; proposition : shorts-audio.words.draft.json).");
  it.skipIf(!ready)("la transcription locale retrouve ≥ 90 % des mots exacts", async () => {
    const want = (JSON.parse(readFileSync(truth, "utf8")) as { text: string }[] | { words: { text: string }[] });
    const list = Array.isArray(want) ? want : want.words;
    const dur = Number(spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3], { encoding: "utf8" }).stdout);
    const heard = await new LocalWhisperTranscriber(dur).transcribe(mp3);
    const a = alignWords(list.map((w) => w.text), heard.map((w) => w.text));
    console.log(`Vraie voix : ${a.exact}/${list.length} mots exacts (${(a.rate * 100).toFixed(1)} %)`);
    expect(a.rate).toBeGreaterThanOrEqual(0.9);
  }, 600_000);
});
void mkdirSync;
