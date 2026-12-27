import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { browseChannels } from "../src/matrix/servers.ts";

let Feed;
const context = {
  AudioWorkletProcessor: class { port = { postMessage() {} }; },
  sampleRate: 48000, currentTime: 0, ArrayBuffer,
  registerProcessor(name, Processor) { Feed = Processor; },
};
vm.runInNewContext(readFileSync(process.argv[2] || new URL("../src/voice/pcm-feed.worklet.js", import.meta.url), "utf8"), context);

function packet(n, silent = false) {
  const b = new ArrayBuffer(silent ? 4 : 964);
  new DataView(b).setUint32(0, n);
  const samples = new Int16Array(b, 4);
  for (let i = 0; i < samples.length; i += 2) {
    samples[i] = Math.round(24000 * Math.sin((240 * n + i / 2) * 2 * Math.PI * 440 / 48000));
    samples[i + 1] = -samples[i];
  }
  return b;
}

test("isolated and burst losses, sender mute and resume", () => {
  const f = new Feed();
  for (let n = 0; n < 100; n++) {
    if (n === 7 || n === 12 || (n >= 31 && n <= 35)) continue;
    f.frame(packet(n, n >= 40 && n <= 44));
  }
  assert.equal(f.stats.lost, 7);
  assert.equal(f.available(), 24000);
  let peak = 0;
  for (let i = 1; i < f.write; i++) {
    assert.equal(f.left[i] + f.right[i], 0);
    peak = Math.max(peak, Math.abs(f.left[i] - f.left[i - 1]));
  }
  console.log("Peak adjacent sample step:", peak.toFixed(5));
  assert.ok(peak < 0.06);
});

test("duplicates and sequence wrap", () => {
  const f = new Feed();
  for (const n of [0xfffffffe, 0xffffffff, 0, 0, 1]) f.frame(packet(n));
  assert.equal(f.available(), 960);
  assert.equal(f.stats.lost, 0);
});

test("stall, buffer correction and underrun", () => {
  const f = new Feed();
  const out = [new Float32Array(128), new Float32Array(128)];
  for (let n = 0; n < 22; n++) f.frame(packet(n));
  f.process([], [out]);
  const last = out[0][127];
  for (let n = 22; n < 60; n++) f.frame(packet(n));
  f.process([], [out]);
  assert.ok(f.stats.cuts > 0);
  assert.ok(Math.abs(out[0][0] - last) < 0.001);
  for (let i = 0; i < 100; i++) f.process([], [out]);
  assert.equal(f.stats.dropouts, 1);
  assert.ok(out[0].every(x => Math.abs(x) < 0.0001));
});

test("channel discovery excludes unknown, private, banned and nested rooms", async () => {
  const ids = ["public", "restricted", "invite", "banned", "nested", "unknown"];
  const space = { currentState: { getStateEvents: () => ids.map(id => ({
    getStateKey: () => id, getContent: () => ({ via: ["example.org"] }),
  })) }};
  const banned = { isSpaceRoom: () => false, getMyMembership: () => "ban", name: "banned" };
  const client = {
    getRoom: id => id === "space" ? space : id === "banned" ? banned : null,
    getRoomHierarchy: async () => ({ rooms: ids.slice(0, -1).map(id => ({
      room_id: id, name: id, topic: "", num_joined_members: 1,
      room_type: id === "nested" ? "m.space" : id === "restricted" ? "m.video_room" : "",
      join_rule: id === "banned" ? "public" : id,
    })) }),
  };
  const rooms = await browseChannels(client, "space", true);
  assert.deepEqual(rooms.filter(r => r.joinable).map(r => r.kind), ["text", "voice"]);
  client.getRoomHierarchy = async () => { throw Error("offline"); };
  await assert.rejects(browseChannels(client, "space", true), /offline/);
});
