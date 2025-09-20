// src/index.ts
import { Command } from "commander";
import { parse } from "csv-parse";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import pLimit from "p-limit";
import prettyMs from "pretty-ms";
import chalk from "chalk";
import cliProgress from "cli-progress";
import { createRequire } from "node:module";
import { ensureDir, buildFilename } from "./util.js";

/* ---------------- Types ---------------- */

type Row = Record<string, string>;

type DownsampleOpts = {
  format: "jpeg" | "png" | "webp" | "avif";
  quality: number;
  maxWidth: number;
  maxHeight: number;
  noEnlarge: boolean;
  stripMeta: boolean;
  verbose: boolean;
};

type DeckInstance = {
  addMedia(name: string, data: Buffer | Uint8Array | ArrayBuffer): void;
  addCard(front: string, back: string): void;
  save(): Promise<Uint8Array | Buffer | string>;
};
type DeckFactory = (name: string) => DeckInstance;

/* ---------------- FS helpers ---------------- */

async function fileExists(p: string) {
  try {
    await fsp.access(p, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function readCsv(file: string): Promise<Row[]> {
  const rows: Row[] = [];
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(file)
      .pipe(parse({ columns: true, skip_empty_lines: true, bom: true, trim: true }))
      .on("data", (r: Row) => rows.push(r))
      .on("end", () => resolve())
      .on("error", reject);
  });
  return rows;
}

/* ---------------- Image downsampling ---------------- */

async function downsampleAndWrite(src: string, dest: string, opts: DownsampleOpts) {
  let sharp: any;
  try {
    const mod = await import("sharp");
    sharp = (mod as any).default ?? mod;
  } catch {
    console.warn(
      chalk.yellow("⚠ sharp not available; copying image without downsampling. Install with: pnpm add sharp")
    );
    await fsp.copyFile(src, dest);
    return;
  }

  const pipeline = sharp(src, { failOnError: false }).rotate();
  pipeline.resize({
    width: opts.maxWidth,
    height: opts.maxHeight,
    fit: "inside",
    withoutEnlargement: opts.noEnlarge,
  });

  switch (opts.format) {
    case "jpeg":
      pipeline.jpeg({ quality: opts.quality, mozjpeg: true, progressive: true });
      break;
    case "png":
      pipeline.png();
      break;
    case "webp":
      pipeline.webp({ quality: opts.quality });
      break;
    case "avif":
      pipeline.avif({ quality: opts.quality });
      break;
  }

  if (!opts.stripMeta) pipeline.withMetadata();

  if (opts.verbose) {
    try {
      const meta = await sharp(src).metadata();
      console.log(
        chalk.dim(
          `downsample: ${path.basename(src)} ${meta.width}x${meta.height} -> ${opts.maxWidth}x${opts.maxHeight} ${opts.format}@${opts.quality}`
        )
      );
    } catch {}
  }

  await pipeline.toFile(dest);
}

function extForFormat(fmt: DownsampleOpts["format"]) {
  switch (fmt) {
    case "jpeg":
      return ".jpg";
    case "png":
      return ".png";
    case "webp":
      return ".webp";
    case "avif":
      return ".avif";
  }
}

/* ---------------- anki-apkg-export resolver (force WASM sql.js + require hook) ---------------- */

const requireCjs = createRequire(import.meta.url);

function purgeRequireCache(request: string) {
  try {
    const id = requireCjs.resolve(request);
    const visited = new Set<string>();
    (function drop(modId: string) {
      if (visited.has(modId)) return;
      visited.add(modId);
      const m = requireCjs.cache[modId];
      if (!m) return;
      if (Array.isArray(m.children)) {
        for (const ch of m.children) {
          if (ch && ch.id) drop(ch.id);
        }
      }
      delete requireCjs.cache[modId];
    })(id);
  } catch {
    // ignore if not resolvable
  }
}

function locateSqlWasmPaths() {
  const initPath = requireCjs.resolve("sql.js/dist/sql-wasm.js");
  const wasmPath = requireCjs.resolve("sql.js/dist/sql-wasm.wasm");
  return { initPath, wasmPath };
}

/** Initialize sql.js WASM with a large heap and return the ready SQL object. */
async function initSqlJsWasm(sqlMemoryMB: number, verbose = false) {
  purgeRequireCache("sql.js");
  purgeRequireCache("sql.js/js/sql.js");
  purgeRequireCache("sql.js/dist/sql-wasm.js");

  const { initPath, wasmPath } = locateSqlWasmPaths();

  // ✅ Use ESM import and .default (works whether bundled as ESM or CJS)
  const mod = await import(initPath);
  const initSqlJs: any = (mod as any)?.default ?? mod;
  if (typeof initSqlJs !== "function") {
    throw new Error("sql.js/dist/sql-wasm.js did not export an init function.");
  }

  const pages = Math.max(256, Math.ceil((Math.max(32, sqlMemoryMB) * 1024 * 1024) / 65536)); // 64KB/page
  const wasmMemory = new WebAssembly.Memory({ initial: pages, maximum: pages });

  const SQL = await initSqlJs({
    locateFile: (file: string) => {
      if (file.endsWith(".wasm")) return wasmPath;
      return requireCjs.resolve("sql.js/dist/" + file);
    },
    wasmMemory,
  });

  if (verbose) {
    console.log(
      `[pack-preflight] sql.js WASM primed with ~${Math.round((pages * 65536) / (1024 * 1024))} MB heap.`
    );
  }
  return SQL;
}

/**
 * Install a require hook that returns our initialized SQL object for ANY request
 * that targets sql.js (bare, deep, nested pnpm paths, etc.).
 */
function installSqlRequireHook(SQL: any) {
  // Get the mutable CJS module object; the ESM namespace is frozen/read-only
  const ModuleAny = requireCjs("module"); // <- important change
  const origLoad = ModuleAny._load as (request: string, parent: any, isMain: boolean) => any;

  if ((installSqlRequireHook as any)._installed) return;
  (installSqlRequireHook as any)._installed = true;

  ModuleAny._load = function patchedLoad(request: string, parent: any, isMain: boolean) {
    const req = String(request);
    if (
      req === "sql.js" ||
      req === "sql.js/js/sql.js" ||
      req === "sql.js/dist/sql-wasm.js" ||
      /(^|\/)sql\.js(\/|$)/.test(req)
    ) {
      return SQL; // always return our WASM-initialized SQL
    }
    return origLoad.apply(this, arguments as any);
  };
}

function isConstructable(fn: any): boolean {
  return typeof fn === "function" && fn.prototype && fn.prototype.constructor;
}

async function resolveAnkiFactory(sqlMemoryMB: number, verbose = false): Promise<DeckFactory> {
  // 1) Initialize WASM sql.js with a large heap
  const SQL = await initSqlJsWasm(sqlMemoryMB, verbose);

  // 2) Install a hard require hook so *any* future require('sql.js*') gets this SQL
  installSqlRequireHook(SQL);

  // 3) Now load anki-apkg-export; it cannot bypass the hook
  let cand: any;
  try {
    const cjs = requireCjs("anki-apkg-export");
    cand = cjs?.default ?? cjs;
  } catch {
    try {
      const esm = await import("anki-apkg-export");
      cand = (esm as any)?.default ?? esm;
    } catch (e) {
      throw new Error(`Cannot load anki-apkg-export: ${(e as Error).message}`);
    }
  }

  if (cand && typeof cand === "object") {
    cand = (cand as any).AnkiExport ?? (cand as any).default ?? cand;
  }
  if (!cand) throw new Error("anki-apkg-export export not found.");

  const factory: DeckFactory =
    isConstructable(cand) ? (name) => new (cand as any)(name)
    : typeof cand === "function" ? (name) => (cand as any)(name)
    : (cand.create && typeof cand.create === "function")
      ? (name) => cand.create(name)
      : (() => {
          throw new Error("anki-apkg-export export is neither constructor nor function.");
        })();

  // Smoke test (WASM-backed)
  const smoke = factory("smoke");
  if (!smoke || typeof smoke.addCard !== "function" || typeof smoke.save !== "function") {
    throw new Error("anki-apkg-export smoke instance invalid.");
  }
  await smoke.save();

  if (verbose) {
    console.log(`[pack-preflight] anki-apkg-export OK (hooked to WASM sql.js).`);
  }

  return factory;
}

/* ---------------- misc helpers ---------------- */

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function deriveBatchFilename(baseApkg: string, partIdx: number, totalParts: number): string {
  if (totalParts <= 1) return baseApkg;
  const dir = path.dirname(baseApkg);
  const ext = path.extname(baseApkg) || ".apkg";
  const name = path.basename(baseApkg, ext);
  const part = String(partIdx + 1).padStart(String(totalParts).length, "0");
  return path.join(dir, `${name}.part${part}${ext}`);
}

function isSqlEnlargeMemError(err: any): boolean {
  const msg = (err?.message || err?.toString?.() || "").toString();
  return /Cannot enlarge memory arrays/i.test(msg);
}

/* ---------------- CLI main ---------------- */

async function main() {
  const program = new Command()
    .name("anki-one")
    .description("CSV → TTS + Image(s) → .apkg (all-in-one)")
    .requiredOption("--input <file>", "Path to input CSV")
    .option("--deck <name>", "Deck name", "My Deck")
    .option("--out <file>", "Output .apkg file", "deck.apkg")
    .option("--mediaDir <dir>", "Media dir (wav/mp3/images staging)", "media")
    .option("--imagesDir <dir>", "Images dir (inside media)", "media/images")
    .option("--voice <name>", "edge-tts voice", "de-DE-KatjaNeural")
    .option("--rate <v>", "edge-tts rate, e.g. +0% or -10%")
    .option("--pitch <v>", "edge-tts pitch, e.g. +0Hz or -2Hz")
    .option("--edge <path>", "edge-tts binary path (default: edge-tts)")
    .option("--python <path>", "python3 binary path (default: python3)")
    .option("--imagesPerNote <n>", "How many images per note", (v) => parseInt(v, 10), 1)
    .option("--concurrency <n>", "Parallel TTS/image jobs", (v) => parseInt(v, 10), 2)
    .option("--colFront <name>", "CSV front column", "Front (English sentence)")
    .option("--colBack <name>", "CSV back column", "Back (German sentence)")
    .option("--dryRun", "Don’t write files or call external tools", false)
    .option("--verbose", "Show raw tool output (Python/edge-tts)", false)
    .option("--no-color", "Disable color output")
    .option(
      "--sqlMemoryMB <n>",
      "sql.js WASM memory (MB) used by anki-apkg-export",
      (v) => Math.max(32, parseInt(v, 10) || 512),
      512
    )
    // Downsampling
    .option("--no-downsample", "Disable image downsampling (copy as-is)")
    .option("--imgMaxWidth <n>", "Max image width (px)", (v) => parseInt(v, 10), 480)
    .option("--imgMaxHeight <n>", "Max image height (px)", (v) => parseInt(v, 10), 480)
    .option(
      "--imgFormat <fmt>",
      "Output image format (jpeg|png|webp|avif)",
      (v) => (["jpeg", "png", "webp", "avif"].includes(v) ? v : "jpeg"),
      "webp"
    )
    .option("--imgQuality <n>", "Image quality (1-100)", (v) => parseInt(v, 10), 80)
    .option("--imgKeepMeta", "Keep EXIF/metadata in images", false)
    .option("--imgAllowEnlarge", "Allow upscaling smaller images", false)
    // Batching for pack step — you can set huge to avoid splitting
    .option("--batchSize <n>", "Max notes per .apkg batch", (v) => Math.max(10, parseInt(v, 10) || 1000000), 1000000);

  program.parse(process.argv);
  const opts = program.opts();

  const input: string = opts.input;
  const deckName: string = opts.deck;
  const apkgOut: string = opts.out;
  const mediaDir: string = opts.mediaDir;
  const imagesDir: string = opts.imagesDir;
  const voice: string = opts.voice;
  const rate: string | undefined = opts.rate;
  const pitch: string | undefined = opts.pitch;
  const edgeCmd: string = opts.edge || "edge-tts";
  const pythonCmd: string = opts.python || "python3";
  const imagesPerNote: number = opts.imagesPerNote;
  const concurrency: number = opts.concurrency;
  const colFront: string = opts.colFront;
  const colBack: string = opts.colBack;
  const dryRun: boolean = !!opts.dryRun;
  const verbose: boolean = !!opts.verbose;
  let sqlMemoryMB: number = opts.sqlMemoryMB;
  const batchSize: number = opts.batchSize;

  const useDownsample: boolean = opts.downsample !== false;
  const imgMaxWidth: number = opts.imgMaxWidth;
  const imgMaxHeight: number = opts.imgMaxHeight;
  const imgFormat: DownsampleOpts["format"] = opts.imgFormat;
  const imgQuality: number = opts.imgQuality;
  const imgStripMeta: boolean = !opts.imgKeepMeta;
  const imgNoEnlarge: boolean = !opts.imgAllowEnlarge;

  const started = Date.now();
  const title = chalk.bold.cyan("Anki One");
  console.log(`${title}  ${chalk.dim("CSV → TTS + Images → .apkg")}\n`);

  // Preflight: external tools
  if (!dryRun) {
    try {
      await execa(edgeCmd, ["--help"], { stdio: verbose ? "inherit" : "ignore" });
    } catch {
      console.error(chalk.red(`✖ edge-tts not found (tried "${edgeCmd}")`));
      process.exit(1);
    }
    try {
      await execa(pythonCmd, ["-c", "import icrawler; import edge_tts"], { stdio: "pipe" });
    } catch {
      console.error(chalk.red(`✖ Python at "${pythonCmd}" lacks packages: icrawler, edge-tts`));
      console.error(`  ${chalk.dim(`Install with: ${pythonCmd} -m pip install icrawler edge-tts`)}`);
      process.exit(1);
    }
  }

  if (!dryRun) {
    await ensureDir(mediaDir);
    await ensureDir(imagesDir);
  }

  // Preflight: CSV
  const rows = await readCsv(input);
  if (rows.length === 0) {
    console.error(chalk.red("No rows in input CSV."));
    process.exit(1);
  }
  const sample = rows[0];
  if (!(colFront in sample) || !(colBack in sample)) {
    console.error(chalk.red(`CSV missing "${colFront}" and/or "${colBack}"`));
    process.exit(1);
  }

  // Preflight: packing (resolve factory + smoke test BEFORE heavy work)
  let makeDeck: DeckFactory;
  try {
    makeDeck = await resolveAnkiFactory(sqlMemoryMB, verbose);
  } catch (e: any) {
    console.error(chalk.red("✖ Packing preflight failed (anki-apkg-export/sql.js)."));
    console.error(chalk.red(`  ${e?.message || e}`));
    process.exit(1);
  }

  // Build work items
  type Work = { index: number; front: string; back: string; mp3Name?: string; imgNames: string[] };
  const limit = pLimit(concurrency);
  const works: Work[] = rows.map((r, i) => ({
    index: i + 1,
    front: r[colFront] || "",
    back: r[colBack] || "",
    imgNames: [],
  }));

  // Progress bar
  const total = works.length;
  let done = 0;
  let failed = 0;
  let running = 0;
  let ttsRetries = 0;

  const bar = new cliProgress.SingleBar(
    {
      format:
        `${chalk.blue("Processing")} [{bar}] {percentage}% | {value}/{total} | ` +
        `${chalk.yellow("queued")} {queued} ${chalk.magenta("running")} {running} ` +
        `${chalk.green("done")} {done} ${chalk.red("failed")} {failed} ${chalk.dim("retries")} {retries}`,
      hideCursor: true,
      barCompleteChar: "█",
      barIncompleteChar: "░",
      barsize: 24,
      fps: 10,
      etaBuffer: 50,
    },
    cliProgress.Presets.shades_classic
  );

  function payload() {
    return { queued: Math.max(0, total - (done + failed + running)), running, done, failed, retries: ttsRetries };
  }
  bar.start(total, 0, payload());
  const startTask = () => { running += 1; bar.update(done + failed, payload()); };
  const finishTask = (ok: boolean) => { running = Math.max(0, running - 1); ok ? done++ : failed++; bar.update(done + failed, payload()); };
  const bumpRetries = (n = 1) => { ttsRetries += n; bar.update(done + failed, payload()); };

  // TTS + Images
  const { fetchImagesForSentence } = await import("./image.js");

  await Promise.all(
    works.map((w) =>
      limit(async () => {
        startTask();
        try {
          if (!w.back) return finishTask(true);

          // TTS
          const mp3 = buildFilename(w.index, w.back, ".mp3");
          const outPath = path.join(mediaDir, mp3);
          if (!dryRun && !(await fileExists(outPath))) {
            const args = ["--voice", voice, "--text", w.back, "--write-media", outPath];
            if (rate) args.push("--rate", rate);
            if (pitch) args.push("--pitch", pitch);

            let attempt = 0;
            const maxRetry = 2;
            while (true) {
              attempt++;
              try {
                await execa(edgeCmd, args, { stdio: verbose ? "inherit" : "ignore" });
                break;
              } catch {
                if (attempt > maxRetry) throw new Error(`edge-tts failed after ${maxRetry} retries`);
                bumpRetries(1);
              }
            }
          }
          w.mp3Name = mp3;

          // Images
          const found = dryRun
            ? []
            : await fetchImagesForSentence(w.index, w.back, {
                pyPath: pythonCmd,
                scriptPath: path.join(process.cwd(), "py", "fetch_image.py"),
                imagesDir,
                count: imagesPerNote,
                verbose,
              });

          if (!dryRun && found.length > 0) {
            const imgSrc = found[0];
            const outExt = useDownsample ? extForFormat(imgFormat) : path.extname(imgSrc) || ".jpg";
            const imgName = buildFilename(w.index, w.back, outExt);
            const imgDest = path.join(mediaDir, imgName);

            if (!(await fileExists(imgDest))) {
              if (useDownsample) {
                await downsampleAndWrite(imgSrc, imgDest, {
                  format: imgFormat,
                  quality: imgQuality,
                  maxWidth: imgMaxWidth,
                  maxHeight: imgMaxHeight,
                  noEnlarge: imgNoEnlarge,
                  stripMeta: imgStripMeta,
                  verbose,
                });
              } else {
                await fsp.copyFile(imgSrc, imgDest);
              }
            }
            w.imgNames.push(imgName);
          }

          finishTask(true);
        } catch {
          finishTask(false);
        }
      })
    )
  );

  bar.stop();

  if (dryRun) {
    console.log(chalk.bold("\nPacking deck… ") + chalk.dim("(dry run)"));
    return;
  }

  const batches = chunk(works, batchSize);
  const totalParts = batches.length;

  console.log(
    chalk.bold(
      `\nPacking ${total} notes into ${totalParts} file${totalParts > 1 ? "s" : ""} (batchSize=${batchSize})…`
    )
  );

  for (let i = 0; i < totalParts; i++) {
    const part = batches[i];
    const outFile = deriveBatchFilename(apkgOut, i, totalParts);
    const partLabel =
      totalParts > 1 ? ` [${String(i + 1).padStart(String(totalParts).length, "0")}/${totalParts}]` : "";

    process.stdout.write(`${chalk.bold("→")} ${path.basename(outFile)}${partLabel}… `);
    const t0 = Date.now();

    // Attempt pack; if memory error (unexpected with WASM), increase heap and retry once.
    let attempts = 0;
    const maxAttempts = 2;
    while (true) {
      attempts++;
      try {
        const apkgFactory = await resolveAnkiFactory(sqlMemoryMB, verbose);
        const apkg = apkgFactory(totalParts > 1 ? `${deckName} (Part ${i + 1}/${totalParts})` : deckName);

        // Media for this batch only
        const mediaSet = new Set<string>();
        for (const w of part) {
          if (w.mp3Name) mediaSet.add(w.mp3Name);
          for (const img of w.imgNames) mediaSet.add(img);
        }
        for (const m of mediaSet) {
          const abs = path.join(mediaDir, m);
          const buf = await fsp.readFile(abs);
          apkg.addMedia(m, buf);
        }

        // Cards
        for (const w of part) {
          const pieces: string[] = [];
          pieces.push(w.back);
          if (w.mp3Name) pieces.push(`[sound:${w.mp3Name}]`);
          if (w.imgNames.length > 0) pieces.push(`<div><img src="${w.imgNames[0]}"></div>`);
          apkg.addCard(w.front, pieces.join(" "));
        }

        const zip = await apkg.save();
        fs.writeFileSync(outFile, zip, "binary");
        console.log(chalk.green(`done in ${prettyMs(Date.now() - t0)}.`));
        break;
      } catch (err: any) {
        if (isSqlEnlargeMemError(err) && attempts < maxAttempts) {
          sqlMemoryMB = sqlMemoryMB * 2;
          if (verbose) {
            console.log(chalk.yellow(`\nRetrying pack with larger WASM heap: ${sqlMemoryMB} MB…`));
          }
          continue;
        }
        throw err;
      }
    }
  }

  console.log(
    `\n${chalk.green("✓")} Created ${totalParts} file${totalParts > 1 ? "s" : ""}: ` +
      (totalParts === 1
        ? chalk.bold(apkgOut)
        : batches
            .map((_, idx) => chalk.bold(path.basename(deriveBatchFilename(apkgOut, idx, totalParts))))
            .join(chalk.dim(", "))) +
      chalk.dim(`  (total ${prettyMs(Date.now() - started)})`)
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
