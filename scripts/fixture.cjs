const {app, BrowserWindow} = require("electron");
const path = require("node:path");
app.disableHardwareAcceleration();
app.setPath("userData", path.resolve("node_modules/.astrum-ui-profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false, width:1200,height:800,webPreferences:{backgroundThrottling:false}});
  win.webContents.session.setPermissionRequestHandler((_,__,cb)=>cb(false));
  win.webContents.session.webRequest.onBeforeRequest({urls:["https://*/*","http://*/*"]},(_,cb)=>cb({cancel:true}));
  win.webContents.on("console-message",(d)=>{console.log(d.message); if (d.message === "PASS") app.exit(0); if(d.message.startsWith("FAIL")) app.exit(1)});
  setTimeout(()=>app.exit(1),22000);
  await win.loadFile(path.resolve("node_modules/.astrum-ui-check/index.html"));
});
