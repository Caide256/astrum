//! The viewer's end: punches through to the streamer, then stands in for the
//! streamer's Sunshine on a loopback address of this computer.
//!
//! `native-helper tunnel view <base port> <lan ips> <ipv6 addrs>`
//!
//! Output: records of [kind u8][length u32 LE][payload], like the Moonlight
//! stream. Kind 2 is an event as JSON ("ready" with this side's key and
//! candidates, "up" with the local address once a path works, "fail",
//! "down"); kind 4 is a sound frame: [sequence u32 BE] and 5 ms of PCM,
//! 48 kHz stereo 16-bit, or the number alone for 5 ms of silence. Lines on stdin:
//!   peer <session> <host key> <nat> <candidates>   the streamer's answer
//!   stop                                            (or the end of input) end it
//!
//! Moonlight then connects to the loopback address as if Sunshine were here:
//! its TCP connections and UDP packets go through the tunnel.

use std::io::{BufRead, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use rand::Rng;

use super::stream::Streams;
use super::wire::{self, Link, Socks, ACK, BYE, KEEPALIVE, PCM, PROBE, PROBE_ACK, RST, SEG, SELECT, SOUND_LOSS, UDP};
use super::{path_of, predictions, stun, tcp_port, udp_port, Heard, Prober};

static OUT: Mutex<()> = Mutex::new(());

fn record(kind: u8, payload: &[u8]) {
    let _guard = OUT.lock();
    let mut out = std::io::stdout().lock();
    let mut head = [0u8; 5];
    head[0] = kind;
    head[1..5].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    // a closed pipe: the app is gone
    if out.write_all(&head).and_then(|_| out.write_all(payload)).and_then(|_| out.flush()).is_err() {
        std::process::exit(0);
    }
}

fn event(json: String) {
    record(2, json.as_bytes());
}

/// A UDP port of Sunshine, stood in for here: Moonlight's packets go out, the streamer's come back to it.
struct Flow {
    sock: UdpSocket,
    client: Mutex<Option<SocketAddr>>,
}

struct View {
    base: u16,
    keeper: Arc<stun::Keeper>,
    link: Arc<Link>,
    socks: Arc<Socks>,
    prober: Mutex<Prober>,
    heard: Heard,
    /// Addresses packets came from that were not this session's: reported once, for the stream log.
    stray: Heard,
    streams: Arc<Streams>,
    flows: OnceLock<Vec<Arc<Flow>>>,
    selected: AtomicBool,
    started: Instant,
    /// The newest sound frame and how many went missing since the last report to the streamer.
    sound: Mutex<SoundCount>,
}

#[derive(Default)]
struct SoundCount {
    last: Option<u32>,
    pending: Vec<(u32, Vec<u8>)>,
    lost: u32,
    reported: Option<Instant>,
}

impl SoundCount {
    // Spend up to 20 ms of the existing playback reserve on late packets.
    // In-order audio bypasses the queue. Only a gap needs a copy.
    fn push(&mut self, seq: u32, frame: &[u8], mut emit: impl FnMut(&[u8])) {
        const WINDOW: u32 = 4;
        let mut next = self.last.map_or(seq, |last| last.wrapping_add(1));
        let distance = seq.wrapping_sub(next);
        if distance >= 1 << 31 || self.pending.iter().any(|(s, _)| *s == seq) {
            return;
        }
        if distance == 0 {
            emit(frame);
            self.last = Some(seq);
            next = seq.wrapping_add(1);
        } else {
            self.pending.push((seq, frame.to_vec()));
        }
        while !self.pending.is_empty() {
            let mut first = 0;
            let mut gap = u32::MAX;
            let mut newest = 0;
            for (i, (s, _)) in self.pending.iter().enumerate() {
                let d = s.wrapping_sub(next);
                newest = newest.max(d);
                if d < gap {
                    first = i;
                    gap = d;
                }
            }
            if gap > 0 && newest < WINDOW {
                break;
            }
            let (s, data) = self.pending.swap_remove(first);
            self.lost = self.lost.saturating_add(gap.min(1000));
            emit(&data);
            self.last = Some(s);
            next = s.wrapping_add(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::SoundCount;

    fn play(ids: &[u32]) -> (Vec<u8>, u32) {
        let mut count = SoundCount::default();
        let mut out = vec![];
        for &id in ids {
            count.push(id, &[id as u8], |frame| out.push(frame[0]));
            assert!(count.pending.len() < 4);
        }
        (out, count.lost)
    }

    #[test]
    fn reorders_and_deduplicates() {
        assert_eq!(play(&[7, 9, 10, 9, 8, 8]), (vec![7, 8, 9, 10], 0));
        assert_eq!(play(&[u32::MAX, 1, 0]), (vec![255, 0, 1], 0));
    }

    #[test]
    fn releases_after_loss() {
        assert_eq!(play(&[1, 3, 5, 4, 6, 2]), (vec![1, 3, 4, 5, 6], 1));
        assert_eq!(play(&[1, 20000]), (vec![1, 32], 1000));
    }
}

fn bye(view: &View) -> ! {
    for _ in 0..3 {
        view.link.send(&view.socks, &[BYE]);
    }
    std::thread::sleep(Duration::from_millis(50));
    std::process::exit(0);
}

impl View {
    fn handle(self: &Arc<Self>, from: SocketAddr, buf: &mut [u8]) {
        if stun::is_stun(buf) {
            let _ = self.keeper.answer(buf, from);
            return;
        }
        if wire::session_of(buf) != Some(self.link.sid) {
            return self.stray(from, "not this session's");
        }
        let Some((ctr, body)) = self.link.open(buf) else { return self.stray(from, "does not open") };
        let Some(&kind) = body.first() else { return };
        // before a path is picked, only probes count
        if self.selected.load(Ordering::Relaxed) || kind == PROBE || kind == PROBE_ACK {
            self.link.received(from, ctr, kind);
        }
        match kind {
            PROBE if body.len() >= 9 => {
                let mut ack = [0u8; 9];
                ack[0] = PROBE_ACK;
                ack[1..9].copy_from_slice(&body[1..9]);
                self.link.send_to(&self.socks, &ack, from);
                if let Ok(mut p) = self.prober.lock() {
                    p.add(from);
                }
                if self.heard.note(from) {
                    event(format!("{{\"ev\":\"probe-in\",\"from\":\"{from}\"}}"));
                }
            }
            PROBE_ACK if body.len() >= 9 => {
                let sent = u64::from_be_bytes(body[1..9].try_into().unwrap_or_default());
                let rtt = wire::now_us().saturating_sub(sent);
                let first = self.prober.lock().map(|mut p| p.answered(from, rtt)).unwrap_or(false);
                if first {
                    event(format!("{{\"ev\":\"ack\",\"from\":\"{from}\",\"rtt\":{}}}", rtt / 1000));
                }
            }
            UDP if body.len() >= 2 => {
                if let Some(f) = self.flows.get().and_then(|f| f.get(body[1] as usize)) {
                    if let Some(to) = f.client.lock().ok().and_then(|c| *c) {
                        let _ = f.sock.send_to(&body[2..], to);
                    }
                }
            }
            SEG => self.streams.on_seg(&self.link, &self.socks, body, None),
            ACK => self.streams.on_ack(body),
            RST => self.streams.on_rst(body),
            // Type and sequence, followed by either silence or exactly 5 ms of stereo PCM.
            PCM if matches!(body.len(), 5 | 965) => {
                let seq = u32::from_be_bytes([body[1], body[2], body[3], body[4]]);
                if let Ok(mut c) = self.sound.lock() {
                    c.push(seq, &body[1..], |frame| record(4, frame));
                }
            }
            BYE => {
                event("{\"ev\":\"down\",\"reason\":\"bye\"}".into());
                std::process::exit(0);
            }
            _ => {}
        }
    }

    fn stray(&self, from: SocketAddr, why: &str) {
        if self.stray.note(from) {
            event(format!("{{\"ev\":\"stray\",\"from\":\"{from}\",\"why\":\"{why}\"}}"));
        }
    }

    /// Stand in for Sunshine on a loopback address no other program uses: its ports, on 127.x.y.z.
    fn open_local(self: &Arc<Self>) -> Result<Ipv4Addr, String> {
        for _ in 0..8 {
            let mut r = rand::thread_rng();
            let ip = Ipv4Addr::new(127, r.gen_range(16..250), r.gen(), r.gen_range(2..250));
            let mut listeners = Vec::new();
            let mut flows = Vec::new();
            let mut ok = true;
            for i in 0..3u8 {
                match tcp_port(self.base, i).map(|p| TcpListener::bind((ip, p))) {
                    Some(Ok(l)) => listeners.push((i, l)),
                    _ => ok = false,
                }
                match udp_port(self.base, i).map(|p| UdpSocket::bind((ip, p))) {
                    Some(Ok(s)) => flows.push(s),
                    _ => ok = false,
                }
            }
            if !ok {
                continue;
            }
            let flows: Vec<Arc<Flow>> = flows
                .into_iter()
                .map(|sock| {
                    wire::tune(&sock);
                    Arc::new(Flow { sock, client: Mutex::new(None) })
                })
                .collect();
            for (i, flow) in flows.iter().enumerate() {
                let (flow, view) = (flow.clone(), self.clone());
                std::thread::spawn(move || {
                    let mut buf = vec![0u8; 65536];
                    buf[0] = UDP;
                    buf[1] = i as u8;
                    loop {
                        match flow.sock.recv_from(&mut buf[2..]) {
                            Ok((n, from)) => {
                                if let Ok(mut c) = flow.client.lock() {
                                    *c = Some(from);
                                }
                                view.link.send(&view.socks, &buf[..2 + n]);
                            }
                            Err(_) => std::thread::sleep(Duration::from_millis(5)),
                        }
                    }
                });
            }
            let _ = self.flows.set(flows);
            for (i, listener) in listeners {
                let view = self.clone();
                std::thread::spawn(move || {
                    for conn in listener.incoming() {
                        match conn {
                            Ok(tcp) => view.streams.open_local(view.link.clone(), view.socks.clone(), i, tcp),
                            Err(_) => std::thread::sleep(Duration::from_millis(20)),
                        }
                    }
                });
            }
            return Ok(ip);
        }
        Err("no free loopback address for the stream".into())
    }

    fn tick(self: &Arc<Self>) {
        if !self.selected.load(Ordering::Relaxed) {
            let pick = {
                let Ok(mut p) = self.prober.lock() else { return };
                p.tick(&self.link, &self.socks);
                p.pick()
            };
            if let Some((to, rtt_us)) = pick {
                self.selected.store(true, Ordering::Relaxed);
                self.link.set_peer(to);
                for _ in 0..3 {
                    self.link.send(&self.socks, &[SELECT]);
                }
                match self.open_local() {
                    Ok(ip) => event(format!(
                        "{{\"ev\":\"up\",\"local\":\"{ip}\",\"path\":\"{}\",\"rtt\":{}}}",
                        path_of(&to),
                        rtt_us / 1000
                    )),
                    Err(e) => {
                        event(format!("{{\"ev\":\"fail\",\"reason\":\"local\",\"text\":{}}}", crate::moonlight::json_str(&e)));
                        bye(self);
                    }
                }
            } else if self.started.elapsed() > Duration::from_secs(20) {
                let (targets, answers) = self.prober.lock().map(|p| (p.targets_text(), p.answers())).unwrap_or_default();
                event(format!(
                    "{{\"ev\":\"fail\",\"reason\":\"punch\",\"targets\":\"{targets}\",\"heard\":\"{}\",\"answers\":{answers}}}",
                    self.heard.text()
                ));
                bye(self);
            }
            return;
        }
        if self.link.idle_tx() > Duration::from_secs(2) {
            self.link.send(&self.socks, &[KEEPALIVE]);
        }
        // sound frames go missing on the way: the streamer is told, every two seconds at most
        if let Ok(mut c) = self.sound.lock() {
            if c.lost > 0 && c.reported.is_none_or(|t| t.elapsed() >= Duration::from_secs(2)) {
                let n = c.lost.min(u16::MAX as u32) as u16;
                c.lost = 0;
                c.reported = Some(Instant::now());
                let mut p = [SOUND_LOSS, 0, 0];
                p[1..3].copy_from_slice(&n.to_be_bytes());
                self.link.send(&self.socks, &p);
            }
        }
        if self.link.idle_rx() > Duration::from_secs(20) {
            event("{\"ev\":\"down\",\"reason\":\"timeout\"}".into());
            bye(self);
        }
        self.streams.tick(&self.link, &self.socks);
    }
}

pub fn run(args: &[String]) -> Result<(), String> {
    let base = args.get(0).and_then(|v| v.parse::<u16>().ok()).filter(|p| (1030..=65000).contains(p)).ok_or("bad base port")?;
    let lan: Vec<Ipv4Addr> = args.get(1).map(|l| l.split(',').filter_map(|p| p.parse().ok()).collect()).unwrap_or_default();
    let v6: Vec<Ipv6Addr> = args.get(2).map(|l| l.split(',').filter_map(|p| p.parse().ok()).collect()).unwrap_or_default();

    let v4 = wire::bind_v4(0).map_err(|e| e.to_string())?;
    wire::tune(&v4);
    let port = v4.local_addr().map_err(|e| e.to_string())?.port();
    let v6sock = if v6.is_empty() { None } else { UdpSocket::bind((Ipv6Addr::UNSPECIFIED, 0)).ok() };
    if let Some(s) = &v6sock {
        wire::tune(s);
    }
    let seen = stun::look(&v4, &lan);
    let mut cands: Vec<SocketAddr> = lan.iter().map(|ip| SocketAddr::new(IpAddr::V4(*ip), port)).collect();
    if let Some(s) = &v6sock {
        let p6 = s.local_addr().map(|a| a.port()).unwrap_or(0);
        cands.extend(v6.iter().map(|ip| SocketAddr::new(IpAddr::V6(*ip), p6)));
    }
    for m in seen.outside(port) {
        if !cands.contains(&m) {
            cands.push(m);
        }
    }
    let own = wire::keypair()?;
    let view_pub = own.public;
    let list: Vec<String> = cands.iter().map(|c| c.to_string()).collect();
    event(format!(
        "{{\"ev\":\"ready\",\"key\":\"{}\",\"nat\":\"{}\",\"seen\":\"{}\",\"cands\":\"{}\"}}",
        hex::encode(view_pub),
        seen.nat,
        seen.text(),
        list.join(",")
    ));

    // the streamer's answer may take a while (the streamer is asked first):
    // the NAT mapping is kept alive meanwhile, or the candidates go stale
    let keeper = Arc::new(stun::Keeper::new(&seen));
    let waiting = Arc::new(AtomicBool::new(true));
    if let Ok(sock) = v4.try_clone() {
        let (keeper, waiting) = (keeper.clone(), waiting.clone());
        std::thread::spawn(move || {
            let mut buf = [0u8; 1500];
            let _ = sock.set_read_timeout(Some(Duration::from_millis(50)));
            let mut asked = Instant::now();
            while waiting.load(Ordering::Relaxed) {
                if asked.elapsed() >= Duration::from_secs(10) {
                    asked = Instant::now();
                    keeper.ask(&sock);
                }
                if let Some((n, from)) = wire::recv(&sock, &mut buf) {
                    let _ = keeper.answer(&buf[..n], from);
                }
            }
            let _ = sock.set_read_timeout(None);
        });
    }
    let stdin = std::io::stdin();
    let mut lines = stdin.lock().lines();
    let (sid, host_key, nat, targets) = loop {
        let Some(Ok(line)) = lines.next() else { std::process::exit(0) };
        let parts: Vec<&str> = line.split_whitespace().collect();
        match parts.as_slice() {
            ["peer", sid, key, nat, cands] => {
                let sid: u32 = sid.parse().map_err(|_| "bad session")?;
                let key = wire::parse_key(key).ok_or("bad streamer key")?;
                break (sid, key, nat.to_string(), wire::parse_candidates(cands));
            }
            ["stop"] => std::process::exit(0),
            _ => {}
        }
    };
    waiting.store(false, Ordering::Relaxed);
    // the waiting thread lets go of the socket within its read timeout
    std::thread::sleep(Duration::from_millis(70));
    if targets.is_empty() || sid == 0 {
        event("{\"ev\":\"fail\",\"reason\":\"punch\"}".into());
        std::process::exit(0);
    }
    let mut targets = targets;
    if nat == "symmetric" {
        targets.extend(predictions(&targets));
    }
    event(format!(
        "{{\"ev\":\"probing\",\"nat\":{},\"targets\":\"{}\"}}",
        crate::moonlight::json_str(&nat),
        targets.iter().map(|t| t.to_string()).collect::<Vec<_>>().join(",")
    ));
    let (h2v, v2h) = wire::derive(own, &host_key, &host_key, &view_pub)?;
    let view = Arc::new(View {
        base,
        keeper,
        link: Arc::new(Link::new(sid, v2h, h2v)),
        socks: Arc::new(Socks::new(v4, v6sock)),
        // the viewer knocks first: the streamer holds its own probes until then
        prober: Mutex::new(Prober::new(targets, None)),
        heard: Heard::default(),
        stray: Heard::default(),
        streams: Streams::new(),
        flows: OnceLock::new(),
        selected: AtomicBool::new(false),
        started: Instant::now(),
        sound: Mutex::new(SoundCount::default()),
    });

    for v6 in [false, true] {
        let view = view.clone();
        let sock = if v6 { view.socks.v6.as_ref().and_then(|s| s.try_clone().ok()) } else { view.socks.v4.try_clone().ok() };
        let Some(sock) = sock else { continue };
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 65536];
            loop {
                if let Some((n, from)) = wire::recv(&sock, &mut buf) {
                    view.handle(from, &mut buf[..n]);
                }
            }
        });
    }
    {
        let view = view.clone();
        std::thread::spawn(move || {
            let mut asked = Instant::now();
            loop {
                view.tick();
                // until a path is up the mapping is kept by STUN, then by the tunnel's own keepalives
                if !view.selected.load(Ordering::Relaxed) && asked.elapsed() >= Duration::from_secs(10) {
                    asked = Instant::now();
                    view.socks.with_v4(|s| view.keeper.ask(s));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        });
    }

    for line in lines {
        match line.as_deref().map(str::trim) {
            Ok("stop") | Err(_) => break,
            _ => {}
        }
    }
    bye(&view);
}
