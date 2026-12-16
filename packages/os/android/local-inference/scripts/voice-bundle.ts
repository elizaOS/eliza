/** The voice bundle inputs.json selects, and the consumer's check of a built bundle against it. */
import fs from "node:fs";
import path from "node:path";

const SPANISH_ESPEAK_DATA = ["es_dict", "lang/roa/es"];

function bundleText(value) {
  return typeof value === "string" ? value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim() : value;
}

function bundlePath(value) {
  return typeof value === "string" ? bundleText(value).replace(/\\/g, "/").replace(/^\.\//, "") : value;
}

function bundlePin(pin) {
  return pin && typeof pin === "object" ? { ...pin, path: bundlePath(pin.path), bytes: Number(pin.bytes), sha256: typeof pin.sha256 === "string" ? bundleText(pin.sha256).toLowerCase() : pin.sha256 } : pin;
}

function bundleInputs(inputs) {
  return { ...inputs, paradee: bundlePin(inputs.paradee), lexicon: bundlePin(inputs.lexicon), asr: bundlePin(inputs.asr), vad: bundlePin(inputs.vad), spanish: inputs.spanish && typeof inputs.spanish === "object" ? { ...bundlePin(inputs.spanish), enabled: inputs.spanish.enabled === true || bundleText(inputs.spanish.enabled)?.toLowerCase?.() === "true", notices: Array.isArray(inputs.spanish.notices) ? inputs.spanish.notices.map(bundlePath) : inputs.spanish.notices } : inputs.spanish, espeak: inputs.espeak && typeof inputs.espeak === "object" ? { ...inputs.espeak, data: Array.isArray(inputs.espeak.data) ? inputs.espeak.data.map(bundlePath) : inputs.espeak.data } : inputs.espeak };
}

function bundleRows(rows) {
  return Array.isArray(rows) ? rows.map((row) => row && typeof row === "object" ? { ...row, path: bundlePath(row.path), bytes: Number(row.bytes), sha256: typeof row.sha256 === "string" ? bundleText(row.sha256).toLowerCase() : row.sha256 } : row) : rows;
}

export function voiceProduct(rawInputs) {
  const inputs = bundleInputs(rawInputs);
  const spanish = inputs.spanish?.enabled === true;
  if (
    !Array.isArray(inputs.espeak?.data) ||
    (spanish &&
      SPANISH_ESPEAK_DATA.some((file) => !inputs.espeak.data.includes(file)))
  ) {
    throw new Error("Selected eSpeak data must name pinned input files");
  }
  return {
    spanish,
    espeakData: inputs.espeak.data.filter(
      (file) => spanish || !SPANISH_ESPEAK_DATA.includes(file),
    ),
  };
}

export function verifyVoiceBundle(rawInputs, rawRecord, rawManifest) {
  const inputs = bundleInputs(rawInputs);
  const record = { ...rawRecord, files: bundleRows(rawRecord.files) };
  const voiceEntries = rawManifest.voices && typeof rawManifest.voices === "object" && !Array.isArray(rawManifest.voices) ? Object.entries(rawManifest.voices).map(([language, voicePath]) => [bundleText(language).toLowerCase(), bundlePath(voicePath)]) : undefined;
  if (voiceEntries && new Set(voiceEntries.map(([language]) => language)).size !== voiceEntries.length)
    throw new Error("Voice manifest languages duplicate after spelling normalization");
  const manifest = { ...rawManifest, format: bundleText(rawManifest.format)?.toLowerCase?.(), model: bundlePath(rawManifest.model), lexicon: bundlePath(rawManifest.lexicon), espeakDir: bundlePath(rawManifest.espeakDir), voices: rawManifest.voices && typeof rawManifest.voices === "object" && !Array.isArray(rawManifest.voices) ? Object.fromEntries(Object.entries(rawManifest.voices).map(([language, voicePath]) => [bundleText(language).toLowerCase(), bundlePath(voicePath)])) : rawManifest.voices, files: bundleRows(rawManifest.files) };
  const product = voiceProduct(inputs);
  if (manifest.format !== "eliza-paradee-voice-v2")
    throw new Error("The voice bundle needs a v2 manifest");
  const voices = manifest.voices ?? {};
  if (
    !voices ||
    typeof voices !== "object" ||
    Array.isArray(voices) ||
    JSON.stringify(Object.keys(voices).sort()) !==
      JSON.stringify(product.spanish ? ["es"] : []) ||
    (product.spanish && voices.es !== inputs.spanish.path)
  ) {
    throw new Error(
      "Voice manifest languages differ from inputs.json",
    );
  }
  const prefix = "assets/paradee-voice/v1/";
  const files = record.files;
  if (!Array.isArray(files) || !Array.isArray(manifest.files))
    throw new Error("Voice build file inventory is missing");
  if (
    manifest.model !== inputs.paradee.path ||
    manifest.lexicon !== inputs.lexicon.path ||
    manifest.espeakDir !== path.posix.dirname(inputs.paradee.path)
  )
    throw new Error("Voice manifest model identity differs from pinned inputs");
  const recordedAssets = files.filter(
    (row) =>
      typeof row.path === "string" &&
      row.path.startsWith(prefix) &&
      row.path !== `${prefix}manifest.json`,
  );
  if (
    new Set(manifest.files.map((row) => row.path)).size !==
      manifest.files.length ||
    manifest.files.length !== recordedAssets.length ||
    manifest.files.some(
      (row) =>
        !recordedAssets.some(
          (asset) =>
            asset.path === prefix + row.path &&
            asset.bytes === row.bytes &&
            asset.sha256 === row.sha256,
        ),
    )
  ) {
    throw new Error("Voice manifest inventory differs from its build record");
  }
  const models = [
    inputs.paradee,
    inputs.lexicon,
    inputs.asr,
    inputs.vad,
    ...(product.spanish ? [inputs.spanish] : []),
  ];
  for (const pin of models) {
    const rows = files.filter((row) => row.path === prefix + pin.path);
    if (
      rows.length !== 1 ||
      rows[0].bytes !== pin.bytes ||
      rows[0].sha256 !== pin.sha256
    )
      throw new Error(`Voice input differs from pinned bytes: ${pin.path}`);
  }
  const selectedModels = new Set(models.map((pin) => pin.path));
  const espeakRoot = `${path.posix.dirname(inputs.paradee.path)}/espeak-ng-data/`;
  const requiredEspeak = new Set(product.espeakData);
  for (const row of files) {
    if (typeof row.path !== "string")
      throw new Error("Invalid voice build path");
    if (!row.path.startsWith("assets/")) continue;
    if (!row.path.startsWith(prefix))
      throw new Error(`Asset outside the voice bundle: ${row.path}`);
    const relative = row.path.slice(prefix.length);
    if (/\.gguf$/i.test(relative) && !selectedModels.has(relative))
      throw new Error("Undeclared speech model in product bundle");
    if (!product.spanish && relative.startsWith("notices/delibes/"))
      throw new Error("Spanish notices in a bundle without the Spanish voice");
    if (relative.startsWith(espeakRoot)) {
      const data = relative.slice(espeakRoot.length);
      if (!requiredEspeak.has(data))
        throw new Error(`Undeclared eSpeak data: ${data}`);
    }
  }
  for (const relative of requiredEspeak) {
    if (
      files.filter((row) => row.path === `${prefix}${espeakRoot}${relative}`)
        .length !== 1
    )
      throw new Error(`Missing product eSpeak data: ${relative}`);
  }
  if (product.spanish) {
    for (const notice of inputs.spanish.notices) {
      if (
        !files.some((row) => row.path === `${prefix}notices/delibes/${notice}`)
      ) {
        throw new Error(`Missing Spanish notice: ${notice}`);
      }
    }
  }
  return product;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2),
      options = {};
    for (let i = 0; i < args.length; i += 2) {
      if (
        !["--inputs", "--record", "--manifest"].includes(args[i]) ||
        !args[i + 1] ||
        options[args[i]]
      )
        throw new Error("Invalid voice bundle arguments");
      options[args[i]] = args[i + 1];
    }
    if (!options["--inputs"] || !options["--record"] || !options["--manifest"])
      throw new Error("--inputs, --record and --manifest are required");
    const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
    verifyVoiceBundle(
      read(options["--inputs"]),
      read(options["--record"]),
      read(options["--manifest"]),
    );
  } catch (error) {
    process.stderr.write(`[voice-bundle] ${error.message}\n`);
    process.exitCode = 1;
  }
}
