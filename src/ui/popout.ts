import { useSyncExternalStore } from "react";
import type { LocalVideoTrack, RemoteVideoTrack } from "livekit-client";

import { t } from "../i18n/index.ts";
import { ml, setStreamSink } from "../moonlight.ts";
import { voice } from "../voice/voice.ts";

/**
 * A screen share in a separate system window that can be moved to another
 * monitor and made full screen there.
 *
 * The window opens blank from the app's origin and is filled from here: the
 * picture reuses the same track as the main window, no second connection to
 * the call is needed. Audio stays in the main window; a stream's sound is
 * set from a bar in the window's corner all the same (see soundBar).
 *
 * If the shell refuses to open a window, picture-in-picture is used instead.
 */

type Track = LocalVideoTrack | RemoteVideoTrack;

const open = new Map<string, Window>();

/* Which videos are in a window of their own: the mini player leaves those out. */
const listeners = new Set<() => void>();
let shown: string[] = [];

function changed(): void {
  shown = [...open.keys()];
  listeners.forEach((l) => l());
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** The keys of the videos popped out into windows right now. */
export function usePoppedOut(): string[] {
  return useSyncExternalStore(subscribe, () => shown, () => shown);
}

/**
 * Stopping watching or leaving the call stops the track without an "ended"
 * event, so the call state is checked instead: once the video is gone, the
 * window closes rather than freezing on the last frame.
 */
voice.subscribe(() => {
  if (!open.size) return;
  const alive = new Set(voice.getState().videos.map((v) => v.key));
  for (const key of [...open.keys()]) if (!alive.has(key)) closePopout(key);
});

export function closePopout(key: string): void {
  const w = open.get(key);
  open.delete(key);
  if (w && !w.closed) w.close();
  changed();
}

export function popOut(key: string, track: Track, title: string, onClose?: () => void): void {
  const existing = open.get(key);
  if (existing && !existing.closed) {
    existing.focus();
    return;
  }

  const safe = key.replace(/[^a-z0-9]/gi, "");
  const w = window.open("about:blank", `popout-${safe}`, "width=960,height=560");
  if (!w) {
    void pictureInPicture(track);
    return;
  }
  open.set(key, w);
  changed();

  const doc = w.document;
  doc.title = title;
  doc.body.innerHTML = "";
  const style = doc.createElement("style");
  style.textContent = `
    html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
    video { width: 100%; height: 100%; object-fit: contain; display: block; background: #000; }
    .hint {
      position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%);
      font: 12px "Segoe UI", system-ui, sans-serif; color: #cfd3dc;
      background: rgba(0, 0, 0, 0.55); padding: 5px 10px; border-radius: 6px;
      transition: opacity .4s; pointer-events: none;
    }
    .bar {
      position: fixed; top: 10px; right: 10px; display: flex; align-items: center; gap: 6px;
      font: 12px "Segoe UI", system-ui, sans-serif; color: #fff;
      transition: opacity .25s;
    }
    .bar.hidden { opacity: 0; }
    .bar > * {
      height: 30px; box-sizing: border-box; border: 0; border-radius: 8px;
      background: rgba(0, 0, 0, 0.62); color: #fff; font: inherit;
    }
    .bar button { width: 30px; padding: 0; display: grid; place-items: center; cursor: pointer; }
    .bar button:hover, .bar select:hover { background: rgba(0, 0, 0, 0.85); }
    .bar button.off { color: #ff8a8c; }
    .bar .vol { display: flex; align-items: center; gap: 6px; padding: 0 8px; }
    .bar .vol input { width: 110px; }
    .bar .vol input:disabled { opacity: 0.4; }
    .bar .vol span { min-width: 34px; text-align: right; }
    .bar select { padding: 0 6px; max-width: 220px; }
    .bar select option { background: #1e1f24; }
    svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }`;
  doc.head.appendChild(style);

  const video = doc.createElement("video");
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([track.mediaStreamTrack]);
  doc.body.appendChild(video);

  const hint = doc.createElement("div");
  hint.className = "hint";
  hint.textContent = t("popout.hint");
  doc.body.appendChild(hint);
  w.setTimeout(() => (hint.style.opacity = "0"), 2500);

  const fullscreen = () => {
    if (doc.fullscreenElement) void doc.exitFullscreen();
    else void doc.documentElement.requestFullscreen().catch(() => undefined);
  };
  video.addEventListener("dblclick", fullscreen);
  void video.play().catch(() => undefined);
  const offBar = soundBar(w, key, fullscreen);

  // the share ended: the window is no longer needed
  const ended = () => closePopout(key);
  track.mediaStreamTrack.addEventListener("ended", ended);
  w.addEventListener("beforeunload", () => {
    offBar();
    track.mediaStreamTrack.removeEventListener("ended", ended);
    if (open.get(key) === w) open.delete(key);
    changed();
    onClose?.();
  });
}

const ICON_VOLUME = '<svg viewBox="0 0 16 16"><path d="M7.6 3.2 4.4 5.8H2.2v4.4h2.2l3.2 2.6z"/><path d="M10.4 6.4a2.4 2.4 0 0 1 0 3.2"/></svg>';
const ICON_VOLUME_OFF = '<svg viewBox="0 0 16 16"><path d="M8.5 3 5 5.8H2.8v4.4H5L8.5 13z"/><path d="M11 6l3.2 4M14.2 6 11 10"/></svg>';
const ICON_FULLSCREEN = '<svg viewBox="0 0 16 16"><path d="M2.6 6V2.6h3.4M13.4 6V2.6H10M2.6 10v3.4H6M13.4 10v3.4H10"/></svg>';

/**
 * The bar in the corner of the window: the stream's sound on or off, its
 * volume and, for a Sunshine stream, where its sound plays, as on the tile
 * in the call; and full screen. It shows while the mouse moves and hides
 * after a moment, in full screen too. It follows the call: a change made on
 * the tile shows here, and the other way round.
 */
function soundBar(w: Window, key: string, fullscreen: () => void): () => void {
  const doc = w.document;
  const bar = doc.createElement("div");
  bar.className = "bar";

  const mute = doc.createElement("button");
  const vol = doc.createElement("label");
  vol.className = "vol";
  vol.title = t("share.volume");
  const range = doc.createElement("input");
  range.type = "range";
  range.min = "0";
  range.max = "200";
  range.step = "1";
  const pct = doc.createElement("span");
  vol.append(range, pct);
  const sink = doc.createElement("select");
  sink.title = t("ml.sink");
  const full = doc.createElement("button");
  full.title = t("call.fullscreen");
  full.innerHTML = ICON_FULLSCREEN;
  full.addEventListener("click", fullscreen);
  bar.append(mute, vol, sink, full);
  doc.body.appendChild(bar);

  const stream = () => {
    const v = voice.getState().videos.find((x) => x.key === key);
    return v?.screen ? voice.getState().streams.find((s) => s.identity === v.identity && !s.local && s.hasAudio) : undefined;
  };
  mute.addEventListener("click", () => {
    const s = stream();
    if (s) voice.setStreamMuted(s.userId, !s.muted);
  });
  range.addEventListener("input", () => {
    const s = stream();
    if (s) voice.setStreamVolume(s.userId, Number(range.value));
  });
  sink.addEventListener("change", () => setStreamSink(sink.value));

  let sinkList = "";
  const render = () => {
    const s = stream();
    mute.style.display = vol.style.display = s ? "" : "none";
    sink.style.display = s?.sunshine ? "" : "none";
    if (s) {
      mute.className = s.muted ? "off" : "";
      mute.title = s.muted ? t("share.unmuteSound") : t("share.muteSound");
      mute.innerHTML = s.muted ? ICON_VOLUME_OFF : ICON_VOLUME;
      // not while it is being dragged here: the value comes back the same
      if (doc.activeElement !== range) range.value = String(s.volume);
      range.disabled = s.muted;
      pct.textContent = `${s.volume}%`;
    }
    if (s?.sunshine) {
      const speakers = voice.getState().devices.speakers;
      const list = JSON.stringify(speakers);
      if (list !== sinkList) {
        sinkList = list;
        sink.replaceChildren();
        const first = doc.createElement("option");
        first.value = "";
        first.textContent = `${t("popout.output")}: ${t("ml.sink.call")}`;
        sink.appendChild(first);
        for (const d of speakers) {
          const o = doc.createElement("option");
          o.value = d.id;
          o.textContent = `${t("popout.output")}: ${d.label}`;
          sink.appendChild(o);
        }
      }
      sink.value = ml.get().sink;
    }
  };
  render();
  if (!voice.getState().devices.speakers.length) void voice.refreshDevices();
  const offVoice = voice.subscribe(render);
  const offMl = ml.subscribe(render);

  // seen while the mouse moves or rests on the bar, gone after a moment otherwise
  let timer = 0;
  const wake = () => {
    bar.classList.remove("hidden");
    doc.body.style.cursor = "";
    w.clearTimeout(timer);
    timer = w.setTimeout(() => {
      if (bar.matches(":hover") || doc.activeElement === sink) return;
      bar.classList.add("hidden");
      if (doc.fullscreenElement) doc.body.style.cursor = "none";
    }, 2500);
  };
  doc.addEventListener("mousemove", wake);
  wake();

  return () => {
    offVoice();
    offMl();
    w.clearTimeout(timer);
  };
}

async function pictureInPicture(track: Track): Promise<void> {
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = new MediaStream([track.mediaStreamTrack]);
  video.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none";
  document.body.appendChild(video);
  try {
    await video.play();
    await video.requestPictureInPicture();
    video.addEventListener("leavepictureinpicture", () => video.remove(), { once: true });
  } catch {
    video.remove();
  }
}
