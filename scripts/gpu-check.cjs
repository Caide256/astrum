const {app, BrowserWindow} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const profile = path.resolve("node_modules/.astrum-gpu-check");
fs.mkdirSync(profile,{recursive:true});
app.setPath("userData",profile);
for(const key of ["disable-renderer-backgrounding","disable-background-timer-throttling","disable-backgrounding-occluded-windows"]) app.commandLine.appendSwitch(key);
if(process.argv.includes("--synthetic-mic")) {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
}
const sleep = n=>new Promise(r=>setTimeout(r,n));
function nvenc(){
  try{return execFileSync("nvidia-smi",["--query-gpu=encoder.stats.sessionCount,utilization.encoder,encoder.stats.averageFps","--format=csv,noheader,nounits"],{windowsHide:true,timeout:3000}).toString().trim()}catch{return null}
}
async function encode(codec,w,h,fps) {
  const canvas=document.createElement("canvas");
  canvas.width=w; canvas.height=h;
  const ctx=canvas.getContext("2d");
  let i=0;
  const paint=()=>{ctx.fillStyle="#032943";ctx.fillRect(0,0,w,h);ctx.fillStyle="#cec7e0";ctx.fillRect((i++*9)%w,50,360,360)};
  paint();
  const timer=setInterval(paint,1000/fps);
  const track=canvas.captureStream(fps).getVideoTracks()[0];
  track.contentHint=fps>30?"motion":"detail";
  const a=new RTCPeerConnection({iceServers:[]}),b=new RTCPeerConnection({iceServers:[]});
  a.onicecandidate=e=>e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate=e=>e.candidate && a.addIceCandidate(e.candidate);
  const caps=RTCRtpSender.getCapabilities("video").codecs;
  const want=caps.filter(c=>c.mimeType.toLowerCase()==="video/"+codec);
  try{
    if(!want.length)return {unsupported:codec};
    const t=a.addTransceiver(track,{direction:"sendonly",sendEncodings:[{maxBitrate:Math.round(Math.min(12000000,w*h*fps*.05)),maxFramerate:fps,priority:"high"}]});
    t.setCodecPreferences([...want,...caps.filter(c=>!want.includes(c))]);
    await a.setLocalDescription();await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription();await a.setRemoteDescription(b.localDescription);
    const results=[];
    for(let n=0;n<3;n++) {
      await new Promise(r=>setTimeout(r,1000));
      const stats=await t.sender.getStats();
      const f=[...stats.values()].find(s=>s.type==="outbound-rtp"&&s.kind==="video")||{};
      const c=stats.get(f.codecId)||{};
      results.push({codec:c.mimeType,impl:f.encoderImplementation??null,power:f.powerEfficientEncoder??null,frames:f.framesEncoded,fps:f.framesPerSecond,size:[f.frameWidth,f.frameHeight],limit:f.qualityLimitationReason});
    }
    return results;
  }finally{clearInterval(timer);track.stop();a.close();b.close()}
}
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
  const file=path.join(profile,"blank.html");fs.writeFileSync(file,"<!doctype html><body></body>");
  await win.loadFile(file);
  if(process.argv.includes("--synthetic-mic")){
    console.log("synthetic microphone",await win.webContents.executeJavaScript('navigator.mediaDevices.getUserMedia({audio:true}).then(s=>{window.mic=s;return s.getAudioTracks()[0].label})'));
  }
  const hw=await app.getGPUInfo("complete");
  console.log("electron",process.versions.electron,"GPU",hw.gpuDevice.map(d=>[d.active,d.vendorId,d.deviceId,d.driverVersion]),"video_encode",app.getGPUFeatureStatus().video_encode,"nvenc sessions, %, fps",nvenc());
  console.log("caps",await win.webContents.executeJavaScript('Array.from(new Set(RTCRtpSender.getCapabilities("video").codecs.map(c=>c.mimeType)))'));
  for(const args of [["h264",1920,1080,60],["vp8",1920,1080,60],["h264",1280,720,30]]) {
    const run=win.webContents.executeJavaScript("("+encode.toString()+")(..."+JSON.stringify(args)+")");
    await sleep(2200);
    console.log(args.join(" "), "NVENC",nvenc(),JSON.stringify(await run));
    await sleep(250);
  }
  app.quit();
}).catch(e=>{console.error(e);app.exit(1)});
