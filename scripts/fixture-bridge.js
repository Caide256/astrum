// Test-only desktop bridge. No network or IPC.
window.streamStarts = [];
window.streamAudio = [];
window.desktop = {
  sunStatus:async()=>({installed:true}),sunStop:async()=>{},netCheck:async()=>({}),
  sunStart:async s=>{window.streamStarts.push(s);return {ok:true,cands:["stub"]};},
  onSunEvent:()=>()=>{},
  sunDevices:async()=>({displays:[],outputs:[{id:"ab",name:"A"},{id:"cd",name:"B"}]}),
  sunAudio:async (on,source)=>{window.streamAudio.push([on,source]);},
};
