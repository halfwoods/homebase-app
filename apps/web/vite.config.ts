import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { thirdPartyLicences } from "../../scripts/third-party-licences.mjs";

function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? filesIn(join(dir, entry.name)) : [join(dir, entry.name)]))
    .sort();
}

// Named from the source rather than the clock, so a deploy that changes nothing in the browser doesn't make every tab reload.
function sourceBuildId(): string {
  const hash = createHash("sha256");
  for (const file of [...filesIn("src"), ...filesIn("public"), "index.html", "../../pnpm-lock.yaml"]) {
    hash.update(file);
    hash.update(readFileSync(file));
  }
  return hash.digest("hex").slice(0, 16);
}

const COMPRESSIBLE = /\.(js|css|html|svg|webmanifest|txt)$/;
const COMPRESS_FROM_BYTES = 1024;

// Done once here at full strength, so the server just sends a finished file and never spends its own effort on this.
function compressBuild(dir: string): void {
  for (const file of filesIn(dir)) {
    if (!COMPRESSIBLE.test(file) || statSync(file).size < COMPRESS_FROM_BYTES) continue;
    const contents = readFileSync(file);
    writeFileSync(`${file}.br`, brotliCompressSync(contents, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY } }));
    writeFileSync(`${file}.gz`, gzipSync(contents, { level: 9 }));
  }
}

export default defineConfig(({ command }) => {
  const buildId = command === "build" ? sourceBuildId() : "dev";
  return {
    plugins: [
      react(),
      {
        name: "homebase-build-id",
        apply: "build",
        generateBundle() {
          this.emitFile({ type: "asset", fileName: "build-id.txt", source: buildId });
          this.emitFile({ type: "asset", fileName: "third-party-licences.txt", source: thirdPartyLicences(join(import.meta.dirname, "..", "..")) });
        },
        closeBundle() {
          compressBuild("dist");
        },
      },
    ],
    define: { __BUILD_ID__: JSON.stringify(buildId) },
    server: {
      proxy: {
        "/hb": { target: "http://127.0.0.1:3100", ws: true },
      },
    },
  };
});
