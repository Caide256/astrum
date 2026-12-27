// Run with Electron after packaging. Load the production renderer from the archive.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const { version } = read(path.join(root, "package.json"));
const { name } = read(path.join(root, "brand.json"));
const lock = read(path.join(root, "package-lock.json"));
const archive = path.resolve(process.argv[2] || path.join(root, "release/win-unpacked/resources/app.asar"));
app.disableHardwareAcceleration();
app.setPath("userData", path.join(root, "node_modules/.astrum-version-check"));
app.whenReady().then(async () => {
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
  const packed = read(path.join(archive, "package.json"));
  console.log("app.asar version", packed.version);
  assert.equal(packed.version, version);
  const win = new BrowserWindow({
    show: false, frame: false, width: 1040, height: 720,
    webPreferences: { preload: path.join(__dirname, "version-frame.cjs"), sandbox: true, contextIsolation: true },
  });
  win.webContents.session.webRequest.onBeforeRequest({urls:["https://*/*","http://*/*"]}, (_, cb) => cb({cancel:true}));
  await win.loadFile(path.join(archive, "dist/index.html"));
  const label = await win.webContents.executeJavaScript(`(async () => {
    for (let i=0; i<50; i++) {
      const title = document.querySelector(".titlebar-name");
      if (title?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && title.clientWidth > 0) return title.innerText;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return "";
  })()`);
  console.log("Visible title:", label);
  assert.equal(label, name);
  await new Promise(resolve => setTimeout(resolve, 400));
  const image = await win.webContents.capturePage({x:0, y:0, width:340, height:36});
  fs.writeFileSync(path.join(root, "release", name+"-"+version+"-title.png"), image.toPNG());
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
