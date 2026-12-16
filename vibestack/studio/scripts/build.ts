import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { verifyPageFiles } from "../pack-page.ts";

const execFileAsync = promisify(execFile);

const studioDir = path.resolve(import.meta.dirname, "..");
const packagesDir = path.resolve(studioDir, "..");
const distDir = path.join(studioDir, "dist");
const pageDir = path.join(distDir, "page");
const serverOut = path.join(distDir, "server.mjs");
const scratchDir = path.join(studioDir, ".vibe", "server-build");
const compiledOutDir = path.join(scratchDir, "out");
const declarationsDir = path.join(scratchDir, "declarations");
const buildTsconfig = path.join(scratchDir, "tsconfig.json");

function findBin(name: string) {
  const exe = process.platform === "win32" ? `${name}.cmd` : name;
  for (let dir = studioDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", ".bin", exe);
    if (fs.existsSync(candidate)) return candidate;
    if (dir === path.dirname(dir)) break;
  }
  return exe;
}

fs.mkdirSync(distDir, { recursive: true });
fs.mkdirSync(scratchDir, { recursive: true });

function pruneStaleCompiled(dir: string, rootDir: string, sourceExts: string[]) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneStaleCompiled(abs, rootDir, sourceExts);
      if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
      continue;
    }
    if (!/\.(?:js|d\.ts|js\.map|d\.ts\.map)$/.test(entry.name)) continue;
    const rel = path.relative(rootDir, abs).replace(/(?:\.d\.ts(?:\.map)?|\.js(?:\.map)?)$/, "");
    if (!sourceExts.some((ext) => fs.existsSync(path.join(packagesDir, rel + ext)))) {
      fs.rmSync(abs, { force: true });
    }
  }
}

function copyStdSpecs(srcDir: string, destDir: string) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
}

pruneStaleCompiled(compiledOutDir, compiledOutDir, [".ts", ".tsx", ".vibe", ".vibex"]);
pruneStaleCompiled(declarationsDir, declarationsDir, [".vibe", ".vibex", ".ts", ".tsx"]);

const tsconfig = {
  compilerOptions: {
    target: "es2023",
    module: "nodenext",
    strict: true,
    incremental: true,
    tsBuildInfoFile: path.join(scratchDir, "build.tsbuildinfo"),
    outDir: compiledOutDir,
    rootDir: packagesDir,
    rewriteRelativeImportExtensions: true,
    erasableSyntaxOnly: true,
    skipLibCheck: true,
    types: ["node"],
    lib: ["es2023", "dom", "dom.iterable"],
    rootDirs: [packagesDir, declarationsDir],
  },
  include: [
    path.join(studioDir, "src", "main.vibe"),
    path.join(studioDir, "gen", "*.vibe"),
  ],
  vibe: {
    sidecarDir: declarationsDir,
  },
};
const tsconfigText = JSON.stringify(tsconfig, null, 2) + "\n";
if (!fs.existsSync(buildTsconfig) || fs.readFileSync(buildTsconfig, "utf8") !== tsconfigText) {
  fs.writeFileSync(buildTsconfig, tsconfigText);
}

const { stdout, stderr } = await execFileAsync(findBin("vibelang"), ["-p", buildTsconfig], {
  cwd: studioDir,
  maxBuffer: 16 * 1024 * 1024,
});
if (stdout) process.stdout.write(stdout);
if (stderr) process.stderr.write(stderr);

const mainEntry = path.join(compiledOutDir, "studio", "src", "main.js");
if (!fs.existsSync(mainEntry)) {
  throw new Error(`Expected compiled Studio entry at ${mainEntry}`);
}

process.env.STUDIO_VIBE_OUT = compiledOutDir;

const buildPageTask = async () => {
  await viteBuild({ configFile: path.join(studioDir, "vite.config.ts") });
  verifyPageFiles(pageDir);
};

const buildServerTask = async () => {
  await esbuild({
    entryPoints: [mainEntry],
    nodePaths: [path.resolve(packagesDir, "..", "node_modules")],
    define: { VIBESTACK_STUDIO_BUNDLE: "true" },
    bundle: true,
    minify: true,
    keepNames: true,
    platform: "node",
    format: "esm",
    target: "node26",
    outfile: serverOut,
    external: ["node:*"],
    banner: {
      js: [
        "#!/usr/bin/env node",
        'import { createRequire as __studioCreateRequire } from "node:module";',
        "const require = __studioCreateRequire(import.meta.url);",
        "const __filename = import.meta.filename, __dirname = import.meta.dirname;",
      ].join("\n"),
    },
    logLevel: "warning",
  });

  fs.chmodSync(serverOut, 0o755);
};

await Promise.all([buildPageTask(), buildServerTask()]);
const stdSource = path.join(packagesDir, "std");
if (fs.existsSync(stdSource)) {
  copyStdSpecs(stdSource, path.join(distDir, "std"));
}
