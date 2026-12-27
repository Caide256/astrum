import "./app.css";
import {createRoot} from "react-dom/client";
import {ChannelList, RejoinBar, Chat} from "./ui/Main.tsx";
import {CallView} from "./ui/CallView.tsx";
import {SunSourceFields,StreamSinkField} from "./ui/Moonlight.tsx";
import {sun,startSunshineStream,stopSunshineStream} from "./sunshine.ts";
import {app, serverAdmin,fixtureClient,refreshMessages} from "./app.ts";
import {CodecLine} from "./ui/Menus.tsx";
import {voice,VoiceClient} from "./voice/voice.ts";
import {popOut,closePopout} from "./ui/popout.ts";
import {ml} from "./moonlight.ts";
import {setLang} from "./i18n/index.ts";

const wait = () => new Promise(resolve => setTimeout(resolve,150));
const find = s => document.querySelector(s);
function check(ok,msg) {
  if(!ok) throw Error(msg);
  console.log("OK " + msg);
}
async function run() {
  setLang("ru");
  const rooms = Array.from({length:6}, (_, i) => ({roomId:"!"+i, name:"Room "+i, joined:i<3, kind:i===5?"voice":"text",joinable:true}));
  serverAdmin.browse = async () => rooms;
  app.set({view:"server",activeServer:"!s",servers:[{name:"Example",spaceId:"!s",channels:rooms.slice(0,3)}],rejoin:{roomId:"!0",name:"Test".repeat(100)}});
  const root=createRoot(find("#root"));
  root.render(<><ChannelList/><RejoinBar/></>);
  await wait();
  check(find(".rejoin-close") && getComputedStyle(find(".rejoin-close")).opacity==="1","rejoin close visible");
  find(".rejoin-close").click();
  await wait();
  check(!find(".rejoin-bar"),"rejoin dismissed");
  check([...document.querySelectorAll(".channel-ratio")].map(x=>x.textContent).join()==="3 из 5,0 из 1","channel counts");
  find(".channel-ratio").click();
  await wait();
  const switches = () => [...document.querySelectorAll(".channel-picker [role=switch]")];
  check(switches().length===5 && switches().filter(x=>x.checked).length===3,"channel membership switches");
  const mine = new Set(["!0","!1","!2"]);
  const other = new Set(["!1","!3"]);
  let fail = false;
  fixtureClient({
    getRoom:()=>null,getUserId:()=>"@test:example.org",getUser:()=>null,getRooms:()=>[],
    joinRoom:async id=>{await wait(); if(fail) throw Error("not allowed"); mine.add(id);},
    leave:async id=>{mine.delete(id);},
    fixtureRefresh:()=>app.set({servers:[{...app.get().servers[0],channels:rooms.filter(x=>mine.has(x.roomId)).map(x=>({...x,joined:true}))}]}),
  });
  switches()[3].click();
  await new Promise(resolve=>setTimeout(resolve,30));
  check(switches().every(x=>x.disabled),"pending blocks repeated requests");
  await wait();
  check(switches()[3].checked && find(".channel-ratio").innerText==="4 из 5","join text");
  switches()[3].click();
  await wait();
  check(!switches()[3].checked && find(".channel-ratio").innerText==="3 из 5","leave text");
  fail = true;
  switches()[3].click();
  await wait(); await wait();
  check(!switches()[3].checked && find(".channel-picker [role=alert]"),"server denial leaves switch off");
  fail = false;
  document.querySelectorAll(".channel-ratio")[1].click();
  await wait();
  switches()[0].click(); await wait(); await wait();
  check(switches()[0].checked && document.querySelectorAll(".channel-ratio")[1].innerText==="1 из 1","join voice room");
  switches()[0].click(); await wait();
  check(!switches()[0].checked && mine.size===3 && [...other].join()==="!1,!3","leave voice room, peer unchanged");
  fixtureClient(null);
  voice.patch({connected:true,devices:{speakers:[{id:"test",label:"Test"}]}});
  root.render(<><SunSourceFields/><StreamSinkField/></>);
  await wait();
  const select = (el,id)=>{el.value=id; el.dispatchEvent(new Event("change",{bubbles:true}));};
  const source = find("#sun-audio-source");
  check(source?.options.length===3,"two capture outputs plus mix");
  select(source,"ab");
  await wait();
  check(await startSunshineStream() && window.streamStarts.at(-1).audioSource==="ab","host startup uses selected source");
  select(source,"cd"); await wait();
  check(window.streamAudio.at(-1).join()==="true,cd" && window.streamStarts.length===1,"change capture during stream");
  select(source,""); await wait();
  check(window.streamAudio.at(-1).join()==="true,","return to excluded process mix");
  select(find("select[aria-label]"),"test"); await wait();
  check(ml.get().sink==="test" && sun.get().settings.audioSource==="","viewer settings independent of capture");
  await stopSunshineStream();
  app.set({voiceChannel:"!d",calling:{roomId:"!d",userId:"@bob:example.org",status:"ringing"}});
  voice.patch({members:[{id:"me",name:"Me",userId:"@me:example.org",local:true}]});
  root.render(<div style={{display:"flex",height:600,width:900}}><CallView/></div>);
  await wait();
  check(find(".calling-banner") && !find(".ctile"),"outgoing replaces grid");
  app.set({calling:null});
  await wait();
  check(find(".ctile") && !find(".calling-banner"),"grid restored");
  const video={key:"v",identity:"x",screen:true,track:{attach(){},detach(){}}};
  ml.set({watches:{x:{status:"live",shown:true}}});
  voice.patch({members:[],videos:[video],streams:[{identity:"x",userId:"@bob:example.org",volume:100,hasAudio:true,sunshine:true,watching:true}],devices:{speakers:[{id:"test",label:"Test"}]}});
  await wait();
  check(!find(".tile-tools select"),"viewer tile has no device dropdown");
  let full = null;
  const changed = () => document.dispatchEvent(new Event("fullscreenchange"));
  Object.defineProperty(document,"fullscreenElement",{get:()=>full});
  document.exitFullscreen = async () => {full = null; changed();};
  const tile = find(".ctile");
  tile.requestFullscreen = async () => {full = tile; changed();};
  find(".tile-tools button:last-child").click();
  await wait();
  check(full === tile && find(".tile-tools button:last-child").title.includes("Выйти"),"full screen exit button");
  find(".tile-tools button:last-child").click();
  await wait();
  check(!full,"full screen exit");
  const child = document.implementation.createHTMLDocument();
  const events = new EventTarget();
  window.open = () => Object.assign(events, {
    document:child, setTimeout:window.setTimeout.bind(window),clearTimeout:window.clearTimeout.bind(window),
    close:()=>events.dispatchEvent(new Event("beforeunload")),
  });
  const canvas = document.createElement("canvas");
  const track = canvas.captureStream().getVideoTracks()[0];
  popOut("v", {mediaStreamTrack:track}, "Test");
  check(!child.querySelector("select"),"viewer popout has no device dropdown");
  const slider = child.querySelector("input");
  slider.value = 137;
  slider.dispatchEvent(new Event("input"));
  check(voice.streamVolume("@bob:example.org") === 137,"popout volume");
  voice.patch({videos:[video],streams:[{identity:"x",userId:"@bob:example.org",volume:137,hasAudio:true,sunshine:true,watching:true}]});
  child.querySelector("button").click();
  check(voice.streamMuted("@bob:example.org"),"popout mute");
  voice.setStreamMuted("@bob:example.org",false);
  closePopout("v");
  track.stop();
  await checkAlbums(root);
  await checkEncoders(root);
  console.log("PASS");
}
run().catch(e=>console.log("FAIL " + e.stack));

async function checkAlbums(root) {
  const events=[];
  window.testImages=new Map();
  const channel="!album:example.org";
  const room={
    hasEncryptionStateEvent:()=>false,oldState:{paginationToken:null},currentState:{getStateEvents:()=>null},
    getLiveTimeline:()=>({getEvents:()=>events}),getMember:userId=>({userId,membership:"join",getMxcAvatarUrl:()=>""}),
    relations:{getChildEventsForEvent:()=>null},
  };
  const fake={
    getRoom:id=>id===channel?room:null,getUserId:()=>"@reader:example.org",getRooms:()=>[],getUser:()=>null,
    getMediaConfig:async()=>({}),sendTyping:async()=>{},getPushActionsForEvent:()=>null,
    uploadContent:async blob=>{
      const uri="mxc://example.org/img"+window.testImages.size;
      window.testImages.set(uri,URL.createObjectURL(blob));
      return {content_uri:uri};
    },
    sendMessage:async (_,content)=>{
      const id="$"+events.length;
      events.push({getType:()=>"m.room.message",getSender:()=>"@author:example.org",getContent:()=>content,
        isRelation:()=>false,isRedacted:()=>false,replacingEvent:()=>null,getId:()=>id,getTs:()=>1000});
    },
  };
  app.set({servers:[],activeServer:null,activeChannel:channel,voiceChannel:null,view:"server",messages:[],history:"start"});
  root.render(<Chat/>);
  await wait();
  fixtureClient(fake);
  const canvas=document.createElement("canvas");
  canvas.width=canvas.height=24;
  const blob=await new Promise(r=>canvas.toBlob(r));
  const data=(...names)=>{
    const d=new DataTransfer();
    for(const n of names)d.items.add(new File([blob],n+".png",{type:"image/png"}));
    return d;
  };
  const paste=()=>find(".chat textarea").dispatchEvent(new ClipboardEvent("paste",{bubbles:true,clipboardData:data("image")}));
  paste(); paste(); await wait();
  check(document.querySelectorAll(".attach-thumb img").length===2,"two successive clipboard images");
  const input=find('.chat input[type=file]');
  input.files=data("A","B").files;
  input.dispatchEvent(new Event("change",{bubbles:true}));
  await wait();
  check(input.multiple && document.querySelectorAll(".attach-card").length===4,"multiple file selection");
  find(".chat").dispatchEvent(new DragEvent("drop",{bubbles:true,dataTransfer:data("C","D")}));
  await wait();
  check(document.querySelectorAll(".attach-thumb img").length===6,"drag two files into draft");
  document.querySelectorAll(".attach-remove")[2].click(); await wait();
  check(document.querySelectorAll(".attach-card").length===5 && !find('.attach-card[title="A.png"]'),"remove one attachment");
  find(".composer-send").click();
  await wait(); await wait();
  check(events.length===5 && events.every(e=>e.getContent().msgtype==="m.image"),"five Matrix image events in memory");
  refreshMessages();
  fixtureClient(null);
  await wait();
  check(app.get().messages.length===1 && app.get().messages[0].album.length===4,"receiver groups one message");
  check(document.querySelectorAll(".album-cell img").length===5,"recipient image grid");
  fixtureClient(fake);
  paste(); paste(); await wait();
  find(".composer-send").click();
  await wait(); await wait();
  await fake.sendMessage(channel,{msgtype:"m.image",body:"legacy.png",url:"mxc://example.org/img0",info:{mimetype:"image/png"}});
  refreshMessages();
  fixtureClient(null);
  await wait();
  const messages=app.get().messages;
  check(messages.length===3 && messages[1].album.length===1 && messages[2].album.length===0,"two screenshots grouped, legacy single preserved");
  check(document.querySelectorAll(".album.two .album-cell img").length===2,"two screenshot grid");
}

async function checkEncoders(root) {
  const cases=[
    ["H264","MediaFoundationVideoEncodeAccelerator (NVIDIA H.264 Encoder MFT)",true,true,false],
    ["H264",undefined,undefined,null,false],
    ["H264","unknown",undefined,null,false],
    ["H264","OpenH264",false,false,true],
    ["VP8","libvpx",false,false,false],
  ];
  for (const [codec,encoderImplementation,powerEfficientEncoder,gpu,shouldFallback] of cases) {
    const client = new VoiceClient();
    const stats = new Map([
      ["main",{type:"outbound-rtp",kind:"video",codecId:"neg",framesEncoded:85,framesPerSecond:30,encoderImplementation,powerEfficientEncoder}],
      ["neg",{type:"codec",mimeType:"video/"+codec}],
      ["unused",{type:"outbound-rtp",kind:"video",active:false,encoderImplementation:"libvpx"}],
    ]);
    const track = {sender:{getStats:async()=>stats,getParameters:()=>({encodings:[{active:true}]})}};
    client.screenTrack=track;
    const info = await client.shareCodec();
    const label=encoderImplementation??"missing data";
    check(info.gpu===gpu && info.codec===codec,"statistics: "+label);
    root.render(<CodecLine info={info} sending/>);
    await wait();
    check(find(".menu-note.codec b").innerText===(gpu===null?"Кодировщик не определён":gpu?"Кодирует видеокарта":"Кодирует процессор"),"label: "+label);
    let fallback=false, tick;
    const prev=window.setInterval;
    client.moveToVp8=async()=>{fallback=true;};
    try {
      window.setInterval=fn=>{tick=fn; return 0;};
      client.watchEncoder(track,"h264");
    } finally {window.setInterval=prev;}
    tick();
    await Promise.resolve();
    check(fallback===shouldFallback,"automatic fallback: "+label);
  }
}
