// Only enable the desktop frame. No version is injected into the renderer.
require("electron").contextBridge.exposeInMainWorld("desktop", {
  windowAction: async () => ({ frame: true, maximized: false, fullscreen: false, focused: true }),
});
