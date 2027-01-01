import type { Recipe, TextItem } from "./recipe.js";
import { fontPath } from "./recipe.js";
import type { SourceInfo } from "./probe.js";
import { popScale, type EffectOf } from "./effects.js";
import { buildEffectsStage } from "./effects-graph.js";

export const AUDIO_RATE = 48000;

export interface BuildOptions {
  lossless?: boolean;
  preset?: "veryfast" | "superfast" | "ultrafast";
  /** Fils de l'encodeur (défaut : X264_THREADS ; 1 pour les tronçons rendus en parallèle). */
  threads?: number;
  /** Frames [a, b) à produire (défaut : toute la vidéo). */
  range?: { a: number; b: number };
  /** `video` : flux H.264 brut du tronçon, sans audio ; `audio` : piste AAC seule ; `both` : un seul fichier MP4 (défaut). */
  part?: "video" | "audio" | "both";
  /**
   * Tronçon de la vidéo : chaque source est lue à partir d'une seconde ENTIÈRE avant son premier besoin (au lieu d'être décodée depuis le
   * début), en gardant ses horodatages d'origine ; la sélection des frames se fait alors par temps. Même frames que le rendu d'un seul tenant.
   */
  seek?: boolean;
}
/** Encodage de production : veryfast (mesuré : 0,04/255 d'écart moyen avec medium, 3 à 4× plus rapide), 4 fils fixes. */
export const X264_PRESET = "veryfast";
export const X264_THREADS = 4;

export interface BuiltCommand {
  /** Arguments ffmpeg complets (sans le chemin de sortie). */
  args: string[];
  /** Fichiers texte à écrire avant de lancer ffmpeg : chemin → contenu. */
  textFiles: Map<string, string>;
}

/** Échappement d'une valeur d'option de filtre (niveau filtre). */
function esc(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/** Easing sur p ∈ [0,1], sous forme d'expression ffmpeg. */
function easeExpr(easing: string, p: string): string {
  switch (easing) {
    case "ease_in":
      return `(${p})*(${p})`;
    case "ease_out":
      return `(1-(1-(${p}))*(1-(${p})))`;
    case "ease_in_out":
      return `if(lt(${p},0.5),2*(${p})*(${p}),1-pow(-2*(${p})+2,2)/2)`;
    default:
      return `(${p})`;
  }
}

const num = (x: number) => String(Number(x.toFixed(6)));

export function textFilter(t: TextItem, idx: number, textFile: string, opacity = 1): string {
  const font = fontPath(t.font)!;
  const x = t.anchor === "left" ? `${t.x}` : t.anchor === "right" ? `${t.x}-text_w` : `${t.x}-text_w/2`;
  const opts = [
    `fontfile='${esc(font)}'`,
    `textfile='${esc(textFile)}'`,
    "expansion=none",
    `fontsize=${t.size_px}`,
    `fontcolor=0x${t.color.slice(1)}${opacity < 1 ? `@${num(opacity)}` : ""}`,
    `x='${x}'`,
    `y='${t.y}-text_h/2'`,
    `enable='between(n,${t.start_frame},${t.end_frame - 1})'`,
  ];
  if (t.stroke_px > 0) {
    opts.push(`borderw=${t.stroke_px}`, `bordercolor=0x${(t.stroke_color ?? "#000000").slice(1)}${opacity < 1 ? `@${num(opacity)}` : ""}`);
  }
  if (t.shadow_px && t.shadow_px > 0) {
    opts.push(`shadowx=${t.shadow_px}`, `shadowy=${t.shadow_px}`, `shadowcolor=0x000000@${num(0.55 * opacity)}`);
  }
  void idx;
  return `drawtext=${opts.join(":")}`;
}

/** Découpe un texte en morceaux : apparition animée (text_pop) frame par frame, fondu de sortie, puis le reste tel quel. */
function textPieces(t: TextItem, pops: EffectOf<"text_pop">[]): { item: TextItem; opacity: number }[] {
  if (!pops.length) return [{ item: t, opacity: 1 }];
  const per = new Map<number, { scale: number; opacity: number }>();
  for (const e of pops) {
    for (let f = Math.max(e.start_frame, t.start_frame); f < Math.min(e.end_frame, t.end_frame); f++) {
      const rel = f - e.start_frame;
      const scale = popScale(e, rel);
      const fadeFrames = Math.min(e.fade_out_frames, e.end_frame - e.start_frame);
      const k = f - (e.end_frame - fadeFrames) + 1;
      const opacity = fadeFrames > 0 && k > 0 ? Math.max(0, 1 - k / (fadeFrames + 1)) : 1;
      if (scale !== 1 || opacity !== 1) per.set(f, { scale, opacity });
    }
  }
  const out: { item: TextItem; opacity: number }[] = [];
  let run: number | null = null;
  const flush = (end: number) => {
    if (run !== null && end > run) out.push({ item: { ...t, start_frame: run, end_frame: end }, opacity: 1 });
    run = null;
  };
  for (let f = t.start_frame; f < t.end_frame; f++) {
    const v = per.get(f);
    if (!v) {
      run ??= f;
      continue;
    }
    flush(f);
    out.push({
      item: { ...t, start_frame: f, end_frame: f + 1, size_px: Math.max(1, Math.round(t.size_px * v.scale)), stroke_px: Math.round(t.stroke_px * v.scale) },
      opacity: v.opacity,
    });
  }
  flush(t.end_frame);
  return out;
}

/**
 * Construit l'unique appel ffmpeg. Pure : même recette + mêmes infos de sources → mêmes arguments.
 * Les chemins de fichiers texte sont fournis par l'appelant (dossier temporaire).
 */
export function buildCommand(
  recipe: Recipe,
  sourcePaths: Record<string, string>,
  infos: Record<string, SourceInfo>,
  textDir: string,
  opts: BuildOptions = {},
): BuiltCommand {
  const { fps, width: W, height: H, duration_frames: N } = recipe;
  const part = opts.part ?? "both";
  // Tronçon : seules les frames [A, B) sont produites ; tout ce qui dépend du numéro de frame (zoom, texte, effets, graine) garde
  // ses valeurs ABSOLUES, donc la frame produite est la même que dans un rendu d'un seul tenant.
  const A = opts.range?.a ?? 0;
  const B = opts.range?.b ?? N;
  const inputs: string[][] = [];
  // Nombre de fils FIXE partout (décodeurs, graphe de filtres, swscale) : par défaut ffmpeg lance un fil par cœur VU, pour chaque
  // décodeur et chaque filtre scale. Sur Railway, la machine montre des dizaines de cœurs : un tronçon ZOOX (vignettes, autocollants)
  // dépassait la limite de fils du conteneur → « Failed to configure output pad on Parsed_scale_… Resource temporarily unavailable »
  // (reproduit en local avec une limite de 40 fils ; voir DECISIONS.md).
  const nThreads = String(opts.threads ?? 1);
  const inputIndex = new Map<string, number>();
  const input = (name: string): number => {
    let i = inputIndex.get(name);
    if (i === undefined) {
      i = inputs.length;
      inputs.push(["-threads", nThreads, "-reinit_filter", "0", "-i", sourcePaths[name]!]);
      inputIndex.set(name, i);
    }
    return i;
  };
  // Tronçon de rendu : une entrée par plan, ouverte juste avant son début. Une entrée partagée par plusieurs plans oblige ffmpeg à garder
  // en mémoire toutes les images décodées entre le plan le plus tôt et le plus tard de la source (mesuré : 3 Go pour un gameplay de 10 min).
  // Même découpe (trim sur le temps absolu, -copyts) : mêmes images. Décodage sur le même nombre de fils que l'encodage.
  const segmentInput = (name: string, at: number): number => {
    const seek = Math.max(0, Math.floor(at) - 1);
    // -reinit_filter 0 : ffmpeg ne reconstruit jamais le graphe en cours de route si une entrée change de propriétés
    // (ffmpeg 5.1 de production : « Error reinitializing filters », puis échec du tronçon)
    inputs.push(["-threads", nThreads, "-reinit_filter", "0", ...(seek > 0 ? ["-ss", String(seek)] : []), "-copyts", "-start_at_zero", "-i", sourcePaths[name]!]);
    return inputs.length - 1;
  };

  const chains: string[] = [];
  const labels: string[] = [];

  if (part !== "audio") recipe.video.forEach((seg, i) => {
    const lo = Math.max(seg.start_frame, A);
    const hi = Math.min(seg.end_frame, B);
    if (hi <= lo) return;
    const len = hi - lo;
    const off = lo - seg.start_frame; // frames déjà écoulées dans ce plan avant le début du tronçon
    const whole = seg.end_frame - seg.start_frame;
    const out = `v${i}`;
    labels.push(`[${out}]`);
    if (seg.type === "black") {
      chains.push(`color=c=black:s=${W}x${H}:r=${fps},trim=end_frame=${len},setpts=N/${fps}/TB,format=yuv420p,setsar=1[${out}]`);
      return;
    }
    const info = infos[seg.source]!;
    const k = Math.max(W / info.width, H / info.height); // cover
    const cw = Math.ceil(info.width * k);
    const ch = Math.ceil(info.height * k);
    const srcIn = seg.src_in_frame + off;
    const parts =
      seg.motion === "freeze"
        ? [
            // image figée : toujours la PREMIÈRE image du plan (même dans un tronçon qui commence au milieu du plan)
            `fps=${fps}`,
            `tpad=stop_mode=clone:stop=3`,
            opts.seek ? `trim=start=${num((seg.src_in_frame + 0.25) / fps)}:end=${num((seg.src_in_frame + 0.75) / fps)}` : `trim=start_frame=${seg.src_in_frame}:end_frame=${seg.src_in_frame + 1}`,
            `loop=loop=${len - 1}:size=1:start=0`,
            `setpts=N/${fps}/TB`,
          ]
        : seg.speed !== undefined && seg.speed !== 1
          ? (() => {
              // accéléré / ralenti : la frame k du plan (absolue) montre la frame source src_in + floor(k × speed). La source m (relative à
              // src_in) apparaît pour la première fois à la frame ceil(m / speed) : chaque image gardée reçoit cet horodatage (relatif au
              // tronçon), puis fps remplit les répétitions. Formules sur les numéros absolus : mêmes images en tronçons et d'un seul tenant.
              const sp = seg.speed;
              const J0 = Math.floor(off * sp);
              const j0 = seg.src_in_frame + J0;
              const j1 = seg.src_in_frame + Math.floor((off + len - 1) * sp) + 1;
              const m = `(PTS+${J0})`;
              const first = `ceil(${m}/${num(sp)}-0.000001)`;
              return [
                `fps=${fps}`,
                `tpad=stop_mode=clone:stop=${Math.ceil(3 * sp) + 3}`,
                opts.seek ? `trim=start=${num((j0 + 0.25) / fps)}:end=${num((j1 - 0.25) / fps)}` : `trim=start_frame=${j0}:end_frame=${j1}`,
                "setpts=N",
                ...(sp > 1 ? [`select='eq(floor(ceil((n+${J0})/${num(sp)}-0.000001)*${num(sp)}+0.000001)\\,n+${J0})'`] : []),
                `setpts='max(0\\,${first}-${off})'`,
                `fps=${fps}:start_time=0`,
                `tpad=stop_mode=clone:stop=${Math.ceil(1 / Math.min(1, sp)) + 1}`,
                `trim=end_frame=${len}`,
                `setpts=N/${fps}/TB`,
              ];
            })()
        : [
            `fps=${fps}`,
            `tpad=stop_mode=clone:stop=3`,
            opts.seek ? `trim=start=${num((srcIn + 0.25) / fps)}:end=${num((srcIn + len - 0.25) / fps)}` : `trim=start_frame=${srcIn}:end_frame=${srcIn + len}`,
            `setpts=N/${fps}/TB`,
          ];
    if (seg.motion === "stutter") {
      // saccade : une image sur `step` est gardée (phase calée sur le début du plan) puis répétée jusqu'à la suivante
      const step = Math.max(1, Math.round(fps / (seg.stutter_fps ?? 2)));
      const phase = (step - (off % step)) % step;
      parts.push(`select='not(mod(n+${step - phase}\\,${step}))'`, `fps=${fps}:start_time=0`, `tpad=stop_mode=clone:stop=${step}`, `trim=end_frame=${len}`, `setpts=N/${fps}/TB`);
    }
    const src = `${opts.seek && part === "video" ? segmentInput(seg.source, (seg.motion === "freeze" ? seg.src_in_frame : seg.speed !== undefined && seg.speed !== 1 ? seg.src_in_frame + Math.floor(off * seg.speed) : srcIn) / fps) : input(seg.source)}:v`;
    if (seg.layout === "card") {
      // Accroche : carte carrée (80 % de la largeur, liseré blanc) qui monte du bas avec un rebond (0,4 s), sur un fond bleu clair
      // à rayons blancs qui tournent lentement. Tailles fixes (pas de scale image par image) ; position calculée image par image.
      const full = seg.card_fit === "full";
      const side = 2 * Math.floor((W * (full ? 0.9 : 0.8)) / 2);
      const border = Math.max(2, 2 * Math.round(W / 135));
      const sq = 2 * Math.floor(Math.min(info.width, info.height) / 2);
      const cropW = full ? 2 * Math.floor(info.width / 2) : sq;
      const cropH = full ? 2 * Math.floor(info.height / 2) : sq;
      const sideH = full ? 2 * Math.round((side * cropH) / cropW / 2) : side;
      const sx = full ? 0 : 2 * Math.floor(Math.max(0, Math.min(info.width - sq, info.width * (seg.center_x ?? 0.5) - sq / 2)) / 2);
      const sy = full ? 0 : 2 * Math.floor((info.height - sq) / 4);
      const y0 = 2 * Math.floor(((H - sideH - 2 * border) / 2 - H * 0.04) / 2);
      const T = Math.max(1, Math.round(0.4 * fps));
      // la carte a déjà un peu monté : dès la première image (miniature du short), on la voit
      const K = Math.round(T * 0.1);
      const t = seg.card_enter === false ? "1" : `min(1,(n+${off + K})/${T})`;
      // easeOutBack : dépasse un peu sa place puis s'y pose
      const back = `(1+2.70158*pow(${t}-1,3)+1.70158*pow(${t}-1,2))`;
      const R = 320;
      const ray = `clip((sin(12*atan2(Y-${R},X-${R}))-0.15)*3,0,1)`;
      chains.push(
        `[${src}]${parts.join(",")},crop=${cropW}:${cropH}:${sx}:${sy},scale=${side}:${sideH}:flags=bicubic,pad=${side + 2 * border}:${sideH + 2 * border}:${border}:${border}:color=white,format=yuv420p[${out}fg]`,
        `color=c=0xC8DAFF:s=${2 * R}x${2 * R}:r=${fps},trim=end_frame=1,geq=r='200+44*${ray}':g='218+30*${ray}':b='255',loop=loop=${len - 1}:size=1:start=0,setpts=N/${fps}/TB,` +
          `rotate=a='(n+${off})*${num(0.25 / fps)}':fillcolor=0xC8DAFF,crop=${Math.round((R * 2 * 9) / 16)}:${2 * R},scale=${W}:${H}:flags=bilinear,format=yuv420p[${out}bg]`,
        `[${out}bg][${out}fg]overlay=x=${(W - side - 2 * border) / 2}:y='${y0}+${H - y0}*(1-${back})':eval=frame,format=yuv420p,setsar=1[${out}]`,
      );
      return;
    }
    if (seg.layout === "inset") {
      // Vignette : image source entière (90 % de la largeur, liseré blanc), centrée un peu au-dessus du milieu,
      // sur un fond = la même image recadrée 9:16, réduite, floutée et assombrie. Cadre fixe (pas de zoom) : rapide et stable.
      const fw = 2 * Math.floor((W * 0.9) / 2);
      const fh = 2 * Math.round((fw * info.height) / info.width / 2);
      const border = Math.max(2, 2 * Math.round(W / 270));
      const oy = 2 * Math.floor(((H - fh - 2 * border) / 2 - H * 0.04) / 2);
      const bw = 2 * Math.floor(Math.min(info.width, (info.height * W) / H) / 2);
      const bx = 2 * Math.floor(Math.max(0, Math.min(info.width - bw, info.width * (seg.center_x ?? 0.5) - bw / 2)) / 2);
      chains.push(
        `[${src}]${parts.join(",")},split=2[${out}a][${out}b]`,
        `[${out}a]crop=${bw}:${info.height}:${bx}:0,scale=${W / 4}:${H / 4}:flags=bilinear,gblur=sigma=6,scale=${W}:${H}:flags=bilinear,eq=brightness=-0.16:saturation=0.85[${out}bg]`,
        `[${out}b]scale=${fw}:${fh}:flags=bicubic,pad=${fw + 2 * border}:${fh + 2 * border}:${border}:${border}:color=white[${out}fg]`,
        `[${out}bg][${out}fg]overlay=${(W - fw - 2 * border) / 2}:${oy}:eval=init,format=yuv420p,setsar=1[${out}]`,
      );
      return;
    }
    const still = !seg.zoom || seg.zoom.from === seg.zoom.to;
    if (seg.layout === "fill" && seg.zoom && !still) {
      // layout « fill » explicite (ZOOX) avec zoom animé : on rogne D'ABORD dans la source la zone visible au zoom le plus faible,
      // puis on agrandit image par image à partir de cette petite zone (au lieu d'agrandir toute l'image 16:9 à chaque frame).
      const zmin = Math.min(seg.zoom.from, seg.zoom.to);
      const k0 = Math.max(W / info.width, H / info.height) * zmin;
      const w0 = Math.min(info.width, 2 * Math.floor(W / k0 / 2));
      const h0 = Math.min(info.height, 2 * Math.floor(H / k0 / 2));
      const x0 = 2 * Math.floor(Math.max(0, Math.min(info.width - w0, info.width * (seg.center_x ?? 0.5) - w0 / 2)) / 2);
      const y0 = 2 * Math.floor((info.height - h0) / 4);
      const p = whole > 1 ? (off ? `(n+${off})/${whole - 1}` : `n/${whole - 1}`) : "0";
      const z = `((${num(seg.zoom.from)}+(${num(seg.zoom.to)}-${num(seg.zoom.from)})*${easeExpr(seg.zoom.easing, p)})/${num(zmin)})`;
      const sw = `max(${W},2*ceil(${W}*${z}/2))`;
      const sh = `max(${H},2*ceil(${H}*${z}/2))`;
      parts.push(
        `crop=${w0}:${h0}:${x0}:${y0}`,
        `scale=w='${sw}':h='${sh}':eval=frame:flags=bicubic`,
        `crop=${W}:${H}:x='2*floor((${sw}-${W})/4)':y='2*floor((${sh}-${H})/4)'`,
        "format=yuv420p",
        "setsar=1",
      );
      chains.push(`[${src}]${parts.join(",")}[${out}]`);
      return;
    }
    if (still && recipe.version === 2) {
      // version 2, cadre fixe : même cadre que « agrandir puis rogner », mais rogné DANS la source puis agrandi directement
      // à la taille de sortie (une source 16:9 n'est plus agrandie en 3413×1920 à chaque image)
      const z = seg.zoom?.from ?? 1;
      const sw = Math.max(W, 2 * Math.ceil((cw * z) / 2));
      const sh = Math.max(H, 2 * Math.ceil((ch * z) / 2));
      const x = seg.center_x === undefined ? 2 * Math.floor((sw - W) / 4) : 2 * Math.floor(Math.max(0, Math.min(sw - W, sw * seg.center_x - W / 2)) / 2);
      const y = 2 * Math.floor((sh - H) / 4);
      const fx = info.width / sw;
      const fy = info.height / sh;
      const r = (v: number) => Number(v.toFixed(3));
      parts.push(`crop=w=${r(W * fx)}:h=${r(H * fy)}:x=${r(x * fx)}:y=${r(y * fy)}:exact=1`, `scale=${W}:${H}:flags=bicubic`);
    } else if (seg.zoom && seg.zoom.from === seg.zoom.to && seg.zoom.from !== 1) {
      // zoom constant : mêmes tailles et même centre que le chemin image par image, calculés une seule fois (bien plus rapide)
      const sw = Math.max(W, 2 * Math.ceil((cw * seg.zoom.from) / 2));
      const sh = Math.max(H, 2 * Math.ceil((ch * seg.zoom.from) / 2));
      const x = seg.center_x === undefined ? 2 * Math.floor((sw - W) / 4) : 2 * Math.floor(Math.max(0, Math.min(sw - W, sw * seg.center_x - W / 2)) / 2);
      parts.push(`scale=${sw}:${sh}:flags=bicubic`, `crop=${W}:${H}:${x}:${2 * Math.floor((sh - H) / 4)}`);
    } else if (seg.zoom && (seg.zoom.from !== 1 || seg.zoom.to !== 1)) {
      const p = whole > 1 ? (off ? `(n+${off})/${whole - 1}` : `n/${whole - 1}`) : "0";
      const z = `(${num(seg.zoom.from)}+(${num(seg.zoom.to)}-${num(seg.zoom.from)})*${easeExpr(seg.zoom.easing, p)})`;
      // Taille paire, bornée au cover. crop évalue iw/ih une seule fois : on recalcule donc la taille ici
      // pour centrer à chaque frame (x/y pairs pour ne pas osciller sur le sous-échantillonnage chroma).
      const sw = `max(${W},2*ceil(${cw}*${z}/2))`;
      const sh = `max(${H},2*ceil(${ch}*${z}/2))`;
      // center_x (version 2) : le recadrage suit ce centre horizontal, borné à l'image
      const x = seg.center_x === undefined ? `2*floor((${sw}-${W})/4)` : `2*floor(max(0,min(${sw}-${W},${sw}*${num(seg.center_x)}-${W / 2}))/2)`;
      parts.push(
        `scale=w='${sw}':h='${sh}':eval=frame:flags=bicubic`,
        `crop=${W}:${H}:x='${x}':y='2*floor((${sh}-${H})/4)'`,
      );
    } else if (seg.center_x !== undefined) {
      const x = 2 * Math.floor(Math.max(0, Math.min(cw - W, cw * seg.center_x - W / 2)) / 2);
      parts.push(`scale=${cw}:${ch}:flags=bicubic`, `crop=${W}:${H}:${x}:${2 * Math.floor((ch - H) / 4)}`);
    } else {
      parts.push(`scale=${cw}:${ch}:flags=bicubic`, `crop=${W}:${H}`);
    }
    parts.push("format=yuv420p", "setsar=1");
    chains.push(`[${src}]${parts.join(",")}[${out}]`);
  });

  const textFiles = new Map<string, string>();
  if (part !== "audio") {
    const textChain = recipe.text.flatMap((t, i) => {
      const file = `${textDir}/text${i}.txt`;
      const pops = recipe.effects.filter(
        (e): e is EffectOf<"text_pop"> => e.type === "text_pop" && (e.text === undefined ? e.start_frame === t.start_frame : e.text === i),
      );
      // rebond porté par le texte lui-même (sous-titres ZOOX, timeline éditable : pas d'index d'effet à maintenir)
      if (t.pop) {
        const pf = Math.min(t.pop_frames ?? 4, t.end_frame - t.start_frame);
        if (pf > 0) pops.push({ type: "text_pop", start_frame: t.start_frame, end_frame: t.start_frame + pf, pop_frames: pf, start_scale: t.pop_scale ?? 0.7, overshoot: 1.12, fade_out_frames: 0 });
      }
      return textPieces(t, pops).flatMap((p) => {
        const s0 = Math.max(p.item.start_frame, A);
        const e0 = Math.min(p.item.end_frame, B);
        if (e0 <= s0) return [];
        textFiles.set(file, t.text);
        return [textFilter({ ...p.item, start_frame: s0 - A, end_frame: e0 - A }, i, file, p.opacity)];
      });
    });
    const stage = buildEffectsStage(recipe, "[vcat]", "[veff]", { a: A, b: B });
    const tail = [...textChain, "format=yuv420p"].join(",");
    // autocollants (suites PNG) : superposés après les effets, sous le texte ; temps relatifs au tronçon
    const stickers = recipe.effects.flatMap((e) => (e.type === "sticker" && e.end_frame > A && e.start_frame < B ? [e] : []));
    if (stickers.length) {
      if (stage) chains.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0,setpts=N/${fps}/TB[vcat]`, ...stage);
      else chains.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0,setpts=N/${fps}/TB[veff]`);
      let cur = "veff";
      stickers.forEach((e, k) => {
        const skip = Math.max(0, A - e.start_frame);
        inputs.push(["-threads", nThreads, "-reinit_filter", "0", "-framerate", String(fps), "-start_number", String(skip), "-i", `${sourcePaths[e.source]!}/%04d.png`]);
        const idx = inputs.length - 1;
        const at = Math.max(0, e.start_frame - A);
        const len = Math.min(e.end_frame, B) - Math.max(e.start_frame, A);
        chains.push(`[${idx}:v]trim=end_frame=${len},format=rgba,setpts=PTS-STARTPTS+${num(at / fps)}/TB[stk${k}]`);
        chains.push(`[${cur}][stk${k}]overlay=x=${e.x - Math.floor(e.width / 2)}:y=${e.y - Math.floor(e.height / 2)}:eof_action=pass:repeatlast=0:format=auto,format=yuv420p[vst${k}]`);
        cur = `vst${k}`;
      });
      chains.push(`[${cur}]${tail}[vout]`);
    } else if (stage) {
      chains.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0,setpts=N/${fps}/TB[vcat]`, ...stage, `[veff]${tail}[vout]`);
    } else {
      chains.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0,${["setpts=N/" + fps + "/TB", tail].join(",")}[vout]`);
    }
  }

  // Audio : silence de base (garantit une piste de durée exacte) + chaque élément placé à sa frame.
  if (part !== "video") buildAudio();
  function buildAudio(): void {
  const total = Math.round((N * AUDIO_RATE) / fps);
  const samples = (f: number) => Math.round((f * AUDIO_RATE) / fps);
  const mixIn = ["[a_base]"];
  chains.push(`anullsrc=r=${AUDIO_RATE}:cl=stereo,atrim=end_sample=${total},asetpts=N/SR/TB[a_base]`);
  recipe.audio.forEach((a, i) => {
    const s0 = samples(a.src_in_frame);
    const len = samples(a.end_frame) - samples(a.start_frame);
    const delay = samples(a.start_frame);
    // Mono → stéréo : ffmpeg applique par défaut -3 dB (mixage du canal central) ; on duplique le canal pour garder le niveau.
    const mono = infos[a.source]?.audioChannels === 1;
    const parts = [
      ...(mono ? ["pan=stereo|c0=c0|c1=c0"] : []),
      `aformat=sample_fmts=fltp:sample_rates=${AUDIO_RATE}:channel_layouts=stereo`,
      `atrim=start_sample=${s0}:end_sample=${s0 + len}`,
      "asetpts=PTS-STARTPTS",
      `volume=${num(a.volume)}`,
    ];
    if (delay > 0) parts.push(`adelay=${delay}S:all=1`);
    chains.push(`[${input(a.source)}:a]${parts.join(",")}[a${i}]`);
    mixIn.push(`[a${i}]`);
  });
  const sfx = recipe.effects.flatMap((e) => (e.type === "sfx" ? [e] : []));
  let mixed = mixIn.join("");
  let mixedCount = mixIn.length;
  if (sfx.length) {
    // Voix/musique d'abord (mixées, puis baissées de duck_db pendant chaque son), puis les sons d'effets par-dessus.
    chains.push(`${mixIn.join("")}amix=inputs=${mixIn.length}:duration=longest:normalize=0:dropout_transition=0[a_main]`);
    let cur = "a_main";
    sfx.forEach((e, i) => {
      if (e.duck_db <= 0) return;
      const next = `a_duck${i}`;
      const gain = num(Math.pow(10, -e.duck_db / 20));
      chains.push(`[${cur}]volume=${gain}:enable='between(t,${num(e.start_frame / fps)},${num(e.end_frame / fps)})'[${next}]`);
      cur = next;
    });
    const labels = [`[${cur}]`];
    sfx.forEach((e, i) => {
      const s0 = samples(e.src_in_frame);
      const len = samples(e.end_frame) - samples(e.start_frame);
      const delay = samples(e.start_frame);
      const parts = [
        ...(infos[e.source]?.audioChannels === 1 ? ["pan=stereo|c0=c0|c1=c0"] : []),
        `aformat=sample_fmts=fltp:sample_rates=${AUDIO_RATE}:channel_layouts=stereo`,
        `atrim=start_sample=${s0}:end_sample=${s0 + len}`,
        "asetpts=PTS-STARTPTS",
        `volume=${num(e.volume)}`,
      ];
      if (delay > 0) parts.push(`adelay=${delay}S:all=1`);
      chains.push(`[${input(e.source)}:a]${parts.join(",")}[sfx${i}]`);
      labels.push(`[sfx${i}]`);
    });
    mixed = labels.join("");
    mixedCount = labels.length;
  }
  chains.push(
    `${mixed}amix=inputs=${mixedCount}:duration=longest:normalize=0:dropout_transition=0,` +
      // limiteur (version 2) : délai d'anticipation compensé, pas de remise à niveau automatique
      (recipe.master ? `alimiter=limit=${num(Math.pow(10, recipe.master.limit_db / 20))}:attack=5:release=50:level=false:latency=true,` : "") +
      `apad=whole_len=${total},atrim=end_sample=${total},aformat=sample_fmts=fltp:channel_layouts=stereo[aout]`,
  );
  }

  const args = ["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-filter_complex_threads", nThreads];
  for (const f of inputs) args.push(...f);
  // Le graphe est écrit dans un fichier : sur la ligne de commande, une vidéo de plus d'une minute avec beaucoup de textes et
  // d'effets dépasse la taille maximale des arguments (erreur E2BIG).
  const graphFile = `${textDir}/graph.txt`;
  textFiles.set(graphFile, chains.join(";"));
  args.push("-filter_complex_script", graphFile);
  const videoOpts = [
    "-frames:v", String(B - A),
    "-r", String(fps), "-fps_mode", "cfr",
    "-c:v", "libx264", "-preset", opts.preset ?? X264_PRESET, "-crf", opts.lossless ? "0" : "16", "-pix_fmt", "yuv420p",
    // nombre de fils FIXE (pas « un par cœur ») : même recette → même fichier sur toutes les machines
    "-threads", String(opts.threads ?? X264_THREADS),
    // sans anticipation synchronisée : avec elle, x264 multi-fils n'est pas reproductible d'un rendu à l'autre (mesuré : 4 rendus sur 8 différents)
    "-x264-params", "sync-lookahead=0",
  ];
  const audioOpts = ["-c:a", "aac", "-b:a", "192k", "-ar", String(AUDIO_RATE)];
  const bitexact = ["-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact"];
  // tronçons : pas d'images B (le réordonnancement des flux bruts recollés perdait des frames en bout de tronçon)
  if (part === "video") args.push("-map", "[vout]", ...videoOpts, "-bf", "0", ...bitexact, "-f", "h264");
  else if (part === "audio") args.push("-map", "[aout]", ...audioOpts, ...bitexact, "-movflags", "+faststart");
  else args.push("-map", "[vout]", "-map", "[aout]", ...videoOpts, ...audioOpts, ...bitexact, "-movflags", "+faststart");
  return { args, textFiles };
}
