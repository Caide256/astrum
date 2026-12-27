import { build } from "vite";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import electron from "electron";
const dir = "node_modules/.astrum-ui-check";
await build({
  logLevel: "error",
  plugins: [{
    name: "fixture", enforce: "pre",
    transform(source, id) {
      if (id.endsWith("/src/main.tsx")) return fs.readFileSync("scripts/fixture.jsx", "utf8");
      if (id.endsWith("/src/ui/Main.tsx")) return source.replace("return media.file ? encryptedMediaUrl", "return window.testImages?.has(media.mxc) ? Promise.resolve(window.testImages.get(media.mxc)) : media.file ? encryptedMediaUrl") + "\nexport { ChannelList, RejoinBar };";
      if (id.endsWith("/src/ui/Moonlight.tsx")) return source + "\nexport { StreamSinkField };";
      if (id.endsWith("/src/app.ts")) return source.replace("export function refreshRooms(): void {", "export function refreshRooms(): void { if (client?.fixtureRefresh) return client.fixtureRefresh();")
        + "\nexport function fixtureClient(c) { client = c; } export {refreshMessages};";
      if (id.endsWith("/src/desktop.ts")) return fs.readFileSync("scripts/fixture-bridge.js", "utf8") + "\n" + source;
    },
  }],
  build: { outDir: dir },
});
const r = spawnSync(electron, ["scripts/fixture.cjs"], {stdio:"inherit", windowsHide:true, timeout:30000});
process.exitCode = r.status ?? 1;
