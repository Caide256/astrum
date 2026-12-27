// Exercise the main-process handlers with the real local device enumerator.
// The tunnel is a stream stub. No Sunshine server or network is started.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const helper = path.resolve("release/win-unpacked/resources/Astrum-helper.exe");
const handlers = new Map(), writes = [], launches = [];
function spawn(file, args, opts) {
  assert.equal(file, helper);
  if (args[0] === "audio-outputs") return require("node:child_process").spawn(file, args, opts);
  assert.equal(args[0], "tunnel");
  launches.push(args);
  const c = Object.assign(new EventEmitter(), { stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough() });
  c.stdin.on("data", b => writes.push(b.toString()));
  setImmediate(()=>c.stdout.write('{"ev":"ready","cands":["127.0.0.1:50000"]}\n'));
  return c;
}
const mocks = {
  "node:child_process":{spawn},
  electron:{screen:{getAllDisplays:()=>[]}},
  "./netcheck.cjs":{closePort(){},lanAddresses:()=>[],v6Addresses:()=>[]},
  "./streamlog.cjs":{streamLog(){}},
};
const sandbox={module:{},require:k=>mocks[k]??require(k),process,setTimeout,clearTimeout,Buffer};
vm.runInNewContext(fs.readFileSync("electron/sunshine.cjs","utf8")+
  "\nmodule.exports.begin = opts => startTunnel(cleanSettings(opts), 49989);",sandbox);
const main=sandbox.module.exports;
main.init({helperPath:()=>helper,handle:(_,name,fn)=>handlers.set(name,fn)});
(async()=>{
  const {outputs} = await handlers.get("app:sun-devices")();
  assert.ok(outputs.length>0);
  assert.equal(new Set(outputs.map(x=>x.id)).size,outputs.length);
  const id=outputs[0].id;
  await main.begin({audio:true,audioSource:id});
  assert.equal(launches[0].at(-1),id);
  const change=handlers.get("app:sun-audio");
  const second=outputs.at(-1).id;
  change(null,true,second);
  change(null,false,second);
  change(null,true,"");
  assert.throws(()=>change(null,true,"bad input"));
  assert.deepEqual(writes,["audio 1 "+second+"\n","audio 0 "+second+"\n","audio 1 -\n"]);
  assert.equal(launches.length,1);
  console.log("OK",outputs.length,"endpoints, startup, live change, mute, mix, no tunnel restart");
})().catch(e=>{console.error(e);process.exitCode=1;});
