import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

type HostTarget = {
  bunTarget: "bun-darwin-arm64" | "bun-darwin-x64" | "bun-linux-x64" | "bun-linux-arm64";
  tauriTriple: string;
  libsqlPkg: string;
};

function detectHostTarget(): HostTarget {
  const key = `${process.platform}-${process.arch}`;
  switch (key) {
    case "darwin-arm64":
      return {
        bunTarget: "bun-darwin-arm64",
        tauriTriple: "aarch64-apple-darwin",
        libsqlPkg: "@libsql/darwin-arm64",
      };
    case "darwin-x64":
      return {
        bunTarget: "bun-darwin-x64",
        tauriTriple: "x86_64-apple-darwin",
        libsqlPkg: "@libsql/darwin-x64",
      };
    case "linux-x64":
      return {
        bunTarget: "bun-linux-x64",
        tauriTriple: "x86_64-unknown-linux-gnu",
        libsqlPkg: "@libsql/linux-x64-gnu",
      };
    case "linux-arm64":
      return {
        bunTarget: "bun-linux-arm64",
        tauriTriple: "aarch64-unknown-linux-gnu",
        libsqlPkg: "@libsql/linux-arm64-gnu",
      };
    default:
      throw new Error(`Unsupported host for server compile: ${key}`);
  }
}

const serverRoot = path.resolve(import.meta.dir, "..");
const outDir = path.resolve(serverRoot, "../desktop/src-tauri/binaries");
mkdirSync(outDir, { recursive: true });

const host = detectHostTarget();
const outFile = path.join(outDir, `openhorn-server-${host.tauriTriple}`);
const entryPoint = path.join(serverRoot, "src/index.ts");

console.log(`Compiling server: target=${host.bunTarget} → ${outFile}`);

const result = await Bun.build({
  entrypoints: [entryPoint],
  compile: {
    target: host.bunTarget,
    outfile: outFile,
  },
  plugins: [
    {
      name: "inline-libsql-native-addon",
      setup(build) {
        build.onLoad({ filter: /[/\\]libsql[/\\]index\.js$/ }, (args) => {
          const src = readFileSync(args.path, "utf-8").replace(
            /return require\(`@libsql\/\$\{target\}`\);/,
            `return require(${JSON.stringify(host.libsqlPkg)});`,
          );
          return { contents: src, loader: "js" };
        });
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log("Done.");
