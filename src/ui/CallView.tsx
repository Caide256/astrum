import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from "react";

import {
  app,
  avatarMxc,
  bannerOf,
  callPlaceName,
  displayName,
  leaveVoice,
  openShareSettings,
  openStreamMenu,
  openUserMenu,
  screenButton,
  toggleCallChat,
  toggleCamera,
  toggleShareAudio,
  plainInCall,
} from "../app.ts";
import { hasAppAudio } from "../desktop.ts";
import { useViewPrefs } from "../prefs.ts";
import { t, tn } from "../i18n/index.ts";
import { useStore } from "../store.ts";
import { voice, type VoiceMember, type VoiceStream, type VoiceVideo } from "../voice/voice.ts";
import { Avatar } from "./Avatar.tsx";
import { BannerPicture, EmojiDeco, useBannerStyle } from "./Banner.tsx";
import { Chat } from "./Main.tsx";
import { useLinger } from "./controls.tsx";
import { closePopout, popOut, usePoppedOut } from "./popout.ts";
import { usePageFullscreen } from "./TitleBar.tsx";
import { sun, setSunSettings } from "../sunshine.ts";
import { SunWatchStatus, useSunWatchInfo } from "./Moonlight.tsx";
import { ml } from "../moonlight.ts";
import { SoundboardButton } from "./Soundboard.tsx";
import { CallingBanner } from "./DirectCall.tsx";
import { VideoView } from "./Stage.tsx";
import {
  IconChat,
  IconPhone,
  IconChevron,
  IconClose,
  IconEye,
  IconExitFull,
  IconFullscreen,
  IconHangup,
  IconHeadset,
  IconHeadsetOff,
  IconMic,
  IconMicOff,
  IconGear,
  IconPopout,
  IconScreen,
  IconScreenOff,
  IconSpeaker,
  IconVideo,
  IconVideoOff,
  IconVolume,
  IconVolumeOff,
} from "./icons.tsx";

type Tile =
  | { kind: "member"; key: string; member: VoiceMember; video?: VoiceVideo }
  | { kind: "stream"; key: string; stream: VoiceStream; video?: VoiceVideo };

const RATIO = 16 / 9;
const GAP = 8;

/**
 * Column count that fits all tiles into the rectangle at the largest size.
 * A call has few tiles, so every column count is tried.
 */
function fitGrid(n: number, w: number, h: number): { cols: number; tw: number; th: number } {
  let best = { cols: 1, tw: 0, th: 0 };
  for (let cols = 1; cols <= Math.max(1, n); cols += 1) {
    const rows = Math.ceil(n / cols);
    const byWidth = (w - GAP * (cols - 1)) / cols;
    const byHeight = ((h - GAP * (rows - 1)) / rows) * RATIO;
    const tw = Math.floor(Math.min(byWidth, byHeight));
    if (tw > best.tw) best = { cols, tw, th: Math.floor(tw / RATIO) };
  }
  return best;
}

/** Background of a tile without video: stable per person, muted. */
function tint(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) % 360;
  return `hsl(${h} 22% 26%)`;
}

function useSize<T extends HTMLElement>(): [RefObject<T | null>, { w: number; h: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

/** Full screen for a tile, or leave it. */
function toggleFullscreen(el: Element | null | undefined): void {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  else void (el as HTMLElement | null)?.requestFullscreen().catch(() => undefined);
}

/* ------------------------------------------------------------------- tile */

function VideoTools({ video, title, windowed, children }: { video: VoiceVideo; title: string; windowed?: boolean; children?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const full = usePageFullscreen();
  return (
    <div className="tile-tools" ref={box} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {children}
      <button className="icon" title={windowed ? t("share.toWindow") : t("share.popout")} onClick={() => {
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
        popOut(video.key, video.track, title);
      }}>
        <IconPopout />
      </button>
      {!windowed && (
        <button className="icon" title={full ? t("call.exitFull") : t("call.fullscreen")} onClick={() => toggleFullscreen(box.current?.closest(".ctile"))}>
          {full ? <IconExitFull /> : <IconFullscreen />}
        </button>
      )}
    </div>
  );
}

/**
 * The picture is in a window of its own: the tile says so instead of drawing
 * the same video a second time, and can bring it back.
 */
function InWindow({ videoKey }: { videoKey: string }) {
  return (
    <div className="ctile-offer in-window">
      <IconPopout size={28} />
      <span className="state">{t("share.inWindow")}</span>
      <button className="small" onClick={(e) => (e.stopPropagation(), closePopout(videoKey))}>
        {t("share.backHere")}
      </button>
    </div>
  );
}

function StreamTools({ stream, video, windowed }: { stream: VoiceStream; video: VoiceVideo; windowed?: boolean }) {
  const who = displayName(stream.userId);
  const share = useSyncExternalStore(voice.subscribe, () => voice.getState().share);
  return (
    <VideoTools video={video} title={t("share.windowTitle", { who })} windowed={windowed}>
      {stream.local && hasAppAudio && share?.sourceId && (
        <button className={share.audio ? "icon" : "icon off"} title={t("share.audio")} aria-pressed={share.audio} onClick={() => void toggleShareAudio()}>
          {share.audio ? <IconVolume /> : <IconVolumeOff />}
        </button>
      )}
      {!stream.local && stream.hasAudio && (
        <>
          <button
            className={`icon ${stream.muted ? "off" : ""}`}
            title={stream.muted ? t("share.unmuteSound") : t("share.muteSound")}
            onClick={() => voice.setStreamMuted(stream.userId, !stream.muted)}
          >
            {stream.muted ? <IconVolumeOff /> : <IconVolume />}
          </button>
          <label className="tile-volume" title={t("share.volume")}>
            <input
              type="range"
              min={0}
              max={200}
              step={1}
              value={stream.volume}
              disabled={stream.muted}
              onChange={(e) => voice.setStreamVolume(stream.userId, Number(e.target.value))}
            />
            <span>{stream.volume}%</span>
          </label>
        </>
      )}
      <button className="icon" title={t("share.stopWatching")} onClick={() => voice.unwatch(stream.identity)}>
        <IconClose />
      </button>
    </VideoTools>
  );
}

/** Who watches the own share: a count on the tile, names on hover. */
function Viewers({ ids }: { ids: string[] }) {
  if (!ids.length) return null;
  const names = ids.map((id) => displayName(id.split(":").slice(0, 2).join(":")));
  return (
    <span className="viewers" title={t("share.viewers", { names: names.join(", ") })}>
      <IconEye /> {ids.length}
    </span>
  );
}

function TileView({
  tile,
  style,
  focused,
  onFocus,
}: {
  tile: Tile;
  style?: CSSProperties;
  focused: boolean;
  onFocus: () => void;
}) {
  const roomId = useStore(app, (s) => s.voiceChannel);
  const box = useRef<HTMLDivElement>(null);
  // the banner the person chose: sent by their app in the call, or read from their server membership
  const person = tile.kind === "member" ? tile.member : null;
  const broadcastingAudio = useStore(sun, (s) => s.settings.audio);
  const sunInfo = useSunWatchInfo(tile.kind === "stream" ? tile.stream.identity : "");
  const sunWatch = useStore(ml, (s) => (tile.kind === "stream" ? s.watches[tile.stream.identity] : undefined));
  const popped = usePoppedOut();
  const windowed = !!tile.video && popped.includes(tile.video.key);
  useViewPrefs();
  // a banner sent in the call wins over the stored one; pictures and emoji of others follow the switch in settings
  const look = person ? (person.local ? bannerOf(person.userId, roomId) : plainInCall(person.tile ?? bannerOf(person.userId, roomId))) : null;
  const bannerStyle = useBannerStyle(look, person ? avatarMxc(person.userId, roomId) : "", person ? tint(person.userId || person.id) : "");

  if (tile.kind === "stream") {
    const { stream, video } = tile;
    const who = displayName(stream.userId, roomId);
    let body: ReactNode;
    // A Sunshine stream's picture track is there from the start, empty: until
    // the first picture (or once it ended or failed) the steps of joining, or
    // what went wrong, lie over it
    const joining = !!video && stream.sunshine && !stream.local && (!sunWatch || sunWatch.status !== "live" || !sunWatch.shown);
    if (video && joining) {
      body = (
        <>
          <VideoView video={video} />
          <SunWatchStatus identity={stream.identity} userId={stream.userId} />
          <div className="tile-tools" onClick={(e) => e.stopPropagation()}>
            <button className="icon" title={t("share.stopWatching")} onClick={() => voice.unwatch(stream.identity)}>
              <IconClose />
            </button>
          </div>
        </>
      );
    } else if (video && windowed) {
      body = (
        <>
          <InWindow videoKey={video.key} />
          <StreamTools stream={stream} video={video} windowed />
        </>
      );
    } else if (video) {
      body = (
        <>
          <VideoView video={video} />
          <StreamTools stream={stream} video={video} />
        </>
      );
    } else if (stream.sunshine && stream.watching) {
      // connecting, waiting for the streamer to let us in, or what went wrong
      body = (
        <>
          <SunWatchStatus identity={stream.identity} userId={stream.userId} />
          <div className="tile-tools" onClick={(e) => e.stopPropagation()}>
            <button className="icon" title={t("share.stopWatching")} onClick={() => voice.unwatch(stream.identity)}>
              <IconClose />
            </button>
          </div>
        </>
      );
    } else if (stream.sunshine && stream.local) {
      body = (
        <div className="ctile-offer">
          <Avatar mxc={avatarMxc(stream.userId, roomId)} name={who} size={56} />
          <span className="state">{t("sun.ownTile")}</span>
          <div className="ctile-actions">
            <button className="round-btn" aria-pressed={broadcastingAudio} title={t("share.audio")}
              onClick={(e) => { e.stopPropagation(); setSunSettings({ audio: !broadcastingAudio }); }}>
              {broadcastingAudio ? <IconVolume /> : <IconVolumeOff />}
            </button>
            <button className="round-btn" title={t("share.settings")} onClick={(e) => (e.stopPropagation(), openShareSettings())}>
              <IconGear size={18} />
            </button>
          </div>
        </div>
      );
    } else {
      body = (
        <div className="ctile-offer">
          <Avatar mxc={avatarMxc(stream.userId, roomId)} name={who} size={56} />
          <div className="ctile-actions">
            <button className="round-btn primary" title={t("share.watch")} onClick={(e) => (e.stopPropagation(), voice.watch(stream.identity))}>
              <IconEye size={20} />
            </button>
            {stream.local && (
              <button className="round-btn" title={t("share.settings")} onClick={(e) => (e.stopPropagation(), openShareSettings())}>
                <IconGear size={18} />
              </button>
            )}
          </div>
        </div>
      );
    }
    return (
      <div
        ref={box}
        className={`ctile stream ${focused ? "focused" : ""}`}
        style={style}
        // in full screen a click must not move the tile elsewhere: it would drop out of full screen
        onClick={() => !document.fullscreenElement && onFocus()}
        onDoubleClick={() => video && !windowed && toggleFullscreen(box.current)}
        onContextMenu={(e) => {
          e.preventDefault();
          openStreamMenu(stream.identity, e.clientX, e.clientY);
        }}
      >
        {body}
        <div className="ctile-label">
          <i className={`live-dot ${stream.sunshine ? "sun" : ""}`} title={stream.sunshine ? t("sun.dot") : undefined} />
          <IconScreen />
          <span className="ellipsis">{stream.local ? t("call.yourScreen") : who}</span>
          {stream.muted && <IconVolumeOff className="flag off" />}
          {sunInfo && <span className="viewers">{sunInfo}</span>}
          {stream.local && <Viewers ids={stream.viewers} />}
        </div>
      </div>
    );
  }

  const { member, video } = tile;
  const who = member.userId ? displayName(member.userId, roomId) : member.name;
  return (
    <div
      ref={box}
      className={`ctile member ${member.speaking ? "speaking" : ""} ${focused ? "focused" : ""}`}
      style={{ ...style, ...(video && !windowed ? { background: "#000" } : bannerStyle) }}
      onClick={() => !document.fullscreenElement && onFocus()}
      onDoubleClick={() => video && !windowed && toggleFullscreen(box.current)}
      onContextMenu={(e) => {
        if (!member.userId) return;
        e.preventDefault();
        openUserMenu(member.userId, e.clientX, e.clientY, roomId, true);
      }}
    >
      {video && windowed ? (
        <>
          <InWindow videoKey={video.key} />
          <VideoTools video={video} title={who} windowed />
        </>
      ) : video ? (
        <>
          <VideoView video={video} fit="cover" />
          <VideoTools video={video} title={who} />
        </>
      ) : (
        <>
          <BannerPicture look={look} place="tile" />
          <EmojiDeco emoji={look?.emoji} scale={Math.max(0.7, Math.min(1.6, (((style?.height as number) || 120) / 160)))} />
          <Avatar mxc={avatarMxc(member.userId, roomId)} name={who} size={Math.max(40, Math.min(96, ((style?.height as number) || 120) * 0.42))} />
        </>
      )}
      <div className="ctile-label">
        {member.deafened ? <IconHeadsetOff className="flag off" /> : member.muted && <IconMicOff className="flag off" />}
        {member.localMuted && <IconVolume className="flag off" />}
        <span className="ellipsis">
          {who}
          {member.local ? ` ${t("call.you")}` : ""}
        </span>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- controls */

function Controls() {
  const state = useSyncExternalStore(voice.subscribe, voice.getState, voice.getState);
  return (
    <div className="call-controls">
      <div className="ctl-group">
        <button
          className={`ctl ${state.muted ? "off" : ""} ${state.hint === "muted-talk" ? "attention" : ""}`}
          title={state.hint === "muted-talk" ? t("hint.mutedTalk") : state.muted ? t("call.unmute") : t("call.mute")}
          onClick={() => void voice.setMuted(!state.muted)}
        >
          {state.muted ? <IconMicOff /> : <IconMic />}
        </button>
        <button
          className={`ctl ${state.deafened ? "off" : ""}`}
          title={state.deafened ? t("call.undeafen") : t("call.deafen")}
          onClick={() => void voice.setDeafened(!state.deafened)}
        >
          {state.deafened ? <IconHeadsetOff /> : <IconHeadset />}
        </button>
      </div>

      <div className="ctl-group">
        <button
          className={`ctl ${state.camera ? "live" : ""}`}
          title={state.camera ? t("call.cameraOff") : t("call.cameraOnAction")}
          onClick={() => void toggleCamera()}
        >
          {state.camera ? <IconVideo /> : <IconVideoOff />}
        </button>
        <button className="ctl narrow" title={t("call.pickCamera")} onClick={() => app.set({ cameraPickerOpen: true })}>
          <IconChevron style={{ transform: "rotate(180deg)" }} />
        </button>
      </div>

      <div className="ctl-group">
        <SoundboardButton className="ctl" />
      </div>

      <div className="ctl-group">
        <button
          className={`ctl ${state.screen ? "live" : ""} ${state.sunshine ? "live sun" : ""}`}
          title={state.screen || state.sunshine ? t("call.shareMenu") : t("call.shareScreen")}
          onClick={(e) => screenButton(e.currentTarget)}
        >
          {state.screen || state.sunshine ? <IconScreen /> : <IconScreenOff />}
        </button>
      </div>

      <button className="ctl hangup" title={t("call.leave")} onClick={() => void leaveVoice()}>
        <IconHangup />
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------- call */

export function CallView() {
  const state = useSyncExternalStore(voice.subscribe, voice.getState, voice.getState);
  const voiceChannel = useStore(app, (s) => s.voiceChannel);
  const servers = useStore(app, (s) => s.servers);
  const directs = useStore(app, (s) => s.directs);
  const calling = useStore(app, (s) => !!s.calling && s.calling.roomId === s.voiceChannel);
  const requested = useStore(app, (s) => s.callFocus);
  const chatOpen = useStore(app, (s) => s.callChat);
  const chatPanel = useLinger(chatOpen, 220);
  const [focus, setFocus] = useState<string | null>(null);
  const [stageRef, size] = useSize<HTMLDivElement>();

  // a request to expand a share came from outside, from the mini player
  useEffect(() => {
    if (!requested) return;
    setFocus(requested);
    app.set({ callFocus: null });
  }, [requested]);

  // the mini player shows the tile last expanded here
  useEffect(() => {
    if (focus) app.set({ lastFocus: focus });
  }, [focus]);

  const channel = servers.flatMap((g) => g.channels).find((c) => c.roomId === voiceChannel);
  // a call in a direct chat: the person's name and that chat's unread messages
  const direct = directs.find((d) => d.roomId === voiceChannel);

  const videoOf = (identity: string, screen: boolean) =>
    state.videos.find((v) => v.identity === identity && v.screen === screen);

  const tiles: Tile[] = [
    ...state.streams.map<Tile>((s) => ({ kind: "stream", key: `s:${s.identity}`, stream: s, video: videoOf(s.identity, true) })),
    ...state.members.map<Tile>((m) => ({ kind: "member", key: `m:${m.id}`, member: m, video: videoOf(m.id, false) })),
  ];

  const focused = focus ? tiles.find((tile) => tile.key === focus) : undefined;

  // the focused tile is gone (left the call or stopped sharing)
  useEffect(() => {
    if (focus && !focused) setFocus(null);
  }, [focus, focused]);

  const toggle = (key: string) => setFocus(focus === key ? null : key);

  let stage: ReactNode;
  if (focused) {
    const rest = tiles.filter((tile) => tile.key !== focused.key);
    const stripH = rest.length ? 118 : 0;
    const big = fitGrid(1, size.w, size.h - stripH - (rest.length ? GAP : 0));
    stage = (
      <div className="call-focus">
        <div className="call-focus-main">
          <TileView tile={focused} focused style={{ width: big.tw, height: big.th }} onFocus={() => toggle(focused.key)} />
        </div>
        {rest.length > 0 && (
          <div className="call-strip">
            {rest.map((tile) => (
              <TileView key={tile.key} tile={tile} focused={false} style={{ width: 196, height: 110 }} onFocus={() => toggle(tile.key)} />
            ))}
          </div>
        )}
      </div>
    );
  } else {
    const grid = fitGrid(tiles.length, size.w, size.h);
    stage = (
      <div className="call-grid" style={{ maxWidth: grid.cols * grid.tw + (grid.cols - 1) * GAP }}>
        {tiles.map((tile) => (
          <TileView key={tile.key} tile={tile} focused={false} style={{ width: grid.tw, height: grid.th }} onFocus={() => toggle(tile.key)} />
        ))}
      </div>
    );
  }

  const unread = channel?.unread ?? direct?.unread ?? 0;

  return (
    <div className={`call-wrap ${chatOpen ? "with-chat" : ""}`}>
      <section className="call">
        <header className="call-head">
          {direct ? <IconPhone /> : <IconSpeaker />}
          <b className="ellipsis">{callPlaceName(voiceChannel) || t("channels.kind.voice")}</b>
          <span className="state">{state.connected ? tn(direct ? "call.inDirect" : "call.inChannel", state.members.length) : t("dock.connecting")}</span>
          <button
            className={`ghost icon head-tool call-chat-btn ${chatOpen ? "on-soft" : ""}`}
            title={chatOpen ? t("call.chatHide") : t("call.chat")}
            onClick={() => toggleCallChat()}
          >
            <IconChat />
            {!chatOpen && unread > 0 && <span className="pip">{unread}</span>}
          </button>
        </header>
        <div className="call-stage" ref={stageRef}>
          {calling ? <CallingBanner /> : size.w > 0 && stage}
        </div>
        <Controls />
      </section>
      {chatPanel.shown && (
        <div className={`call-chat ${chatPanel.closing ? "closing" : ""}`}>
          <Chat embedded onClose={() => toggleCallChat(false)} />
        </div>
      )}
    </div>
  );
}
