//! Per-process audio capture for screen sharing.
//!
//! Chromium can only share either the whole system mix, including the client
//! itself (viewers then hear their own voices echoed back), or nothing.
//! Windows 10 2004+ exposes process loopback capture: the audio of one process
//! tree, or everything except one process tree.
//!
//! Output on stdout: raw PCM, 48 kHz, stereo, signed 16-bit little-endian,
//! interleaved frames. The process exits when the stdout pipe is closed.
//! The stream tunnel takes the same PCM in-process (`capture_to`).

use std::collections::VecDeque;
use std::io::{self, Write};

use wasapi::{initialize_mta, AudioClient, DeviceCollection, Direction, SampleType, StreamMode, WaveFormat};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

const RATE: usize = 48_000;
const CHANNELS: usize = 2;
const BLOCK: usize = CHANNELS * 2;
/// 10 ms of sound: smaller gains nothing, larger adds latency.
pub const CHUNK: usize = RATE / 100 * BLOCK;

/// Process that owns a window, 0 if the window does not exist.
pub fn window_pid(hwnd: isize) -> u32 {
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(HWND(hwnd as *mut _), Some(&mut pid));
    }
    pid
}

/// Capture the process tree of `pid` (`include_tree`) or everything except it, to stdout.
pub fn capture(pid: u32, include_tree: bool) -> Result<(), String> {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    // reader closed the pipe
    capture_to(pid, include_tree, &mut |chunk| out.write_all(chunk).and_then(|_| out.flush()).is_ok())
}

// Use the opaque Windows endpoint ID, never a display name or a browser sink ID.
// Hex keeps IDs a single token in the tunnel's line-based protocol.
pub fn list_outputs() -> Result<(), String> {
    initialize_mta().ok().map_err(|e| e.to_string())?;
    let devices = DeviceCollection::new(&Direction::Render).map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for device in (&devices).into_iter().flatten() {
        if let (Ok(id), Ok(name)) = (device.get_id(), device.get_friendlyname()) {
            items.push(format!(r#"{{"id":"{}","name":{}}}"#, hex::encode(id), crate::moonlight::json_str(&name)));
        }
    }
    println!("[{}]", items.join(","));
    Ok(())
}

fn open_client(pid: u32, include_tree: bool, output: &str) -> Result<AudioClient, String> {
    if output.is_empty() {
        return AudioClient::new_application_loopback_client(pid, include_tree)
            .map_err(|e| format!("loopback capture of process {pid} failed: {e}"));
    }
    let devices = DeviceCollection::new(&Direction::Render).map_err(|e| e.to_string())?;
    for device in (&devices).into_iter().flatten() {
        if device.get_id().is_ok_and(|id| hex::encode(id) == output) {
            // Initializing a render endpoint for shared capture enables WASAPI loopback.
            return device.get_iaudioclient().map_err(|e| e.to_string());
        }
    }
    // Never broaden a missing endpoint to all computer audio.
    Err("selected playback device is unavailable".into())
}

/// After this long without a packet the source is taken to be silent.
const QUIET_AFTER: std::time::Duration = std::time::Duration::from_millis(40);

/// The same capture handed over in 10 ms chunks; `sink` returns false to stop.
///
/// Process loopback delivers nothing at all while nothing plays. The other
/// end would take every pause for a dropout of the network and build up a
/// reserve on each, the sound falling further behind. So silence goes out
/// as zeros at the pace of the clock, starting a little after the last packet.
pub fn capture_to(pid: u32, include_tree: bool, sink: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), String> {
    initialize_mta().ok().map_err(|e| format!("COM init failed: {e}"))?;
    capture_source(pid, include_tree, "", sink)
}

/// Called on a COM-initialized worker. Reopening this client does not touch the video or tunnel.
pub fn capture_source(pid: u32, include_tree: bool, output: &str, sink: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), String> {
    let format = WaveFormat::new(16, 16, &SampleType::Int, RATE, CHANNELS, None);
    let mut client = open_client(pid, include_tree, output)?;
    // Process loopback does not deliver buffer events reliably, so the stream
    // is polled every 10 ms with a 100 ms buffer.
    let mode = StreamMode::PollingShared {
        autoconvert: true,
        buffer_duration_hns: 1_000_000,
    };
    client
        .initialize_client(&format, &Direction::Capture, &mode)
        .map_err(|e| format!("capture init failed: {e}"))?;

    let capture = client.get_audiocaptureclient().map_err(|e| e.to_string())?;
    client.start_stream().map_err(|e| e.to_string())?;

    let mut queue: VecDeque<u8> = VecDeque::with_capacity(RATE * BLOCK);
    let chunk = CHUNK;
    let mut buf = vec![0u8; chunk];
    let silence = vec![0u8; chunk];
    let mut last_packet = std::time::Instant::now();
    let mut silent_sent: u128 = 0;

    let debug = std::env::var_os("HELPER_AUDIO_DEBUG").is_some();
    loop {
        // several packets can pile up between polls
        loop {
            let frames = capture.get_next_packet_size().map_err(|e| e.to_string())?.unwrap_or(0);
            if frames == 0 {
                break;
            }
            let start = queue.len();
            let info = capture.read_from_device_to_deque(&mut queue).map_err(|e| e.to_string())?;
            if info.flags.silent {
                for sample in queue.iter_mut().skip(start) {
                    *sample = 0;
                }
            }
            last_packet = std::time::Instant::now();
            silent_sent = 0;
            if debug {
                eprintln!("packet {frames} frames, flags {:?}, queue {}", info.flags, queue.len());
            }
        }
        while queue.len() >= chunk {
            for b in buf.iter_mut() {
                *b = queue.pop_front().unwrap_or(0);
            }
            if !sink(&buf) {
                let _ = client.stop_stream();
                return Ok(());
            }
        }
        // nothing plays: 10 ms of silence for every 10 ms that passes
        let quiet = last_packet.elapsed();
        if quiet > QUIET_AFTER {
            // Some endpoints deliver a partial 10 ms block before going idle.
            if !queue.is_empty() {
                buf.fill(0);
                for (b, sample) in buf.iter_mut().zip(queue.drain(..)) {
                    *b = sample;
                }
                if !sink(&buf) { return Ok(()); }
            }
            let due = (quiet - QUIET_AFTER).as_millis() / 10 + 1;
            while silent_sent < due {
                silent_sent += 1;
                if !sink(&silence) {
                    let _ = client.stop_stream();
                    return Ok(());
                }
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires Windows playback devices"]
    fn switch_render_endpoints() {
        initialize_mta().ok().unwrap();
        let devices = DeviceCollection::new(&Direction::Render).unwrap();
        let ids: Vec<_> = (&devices).into_iter().flatten()
            .map(|d| hex::encode(d.get_id().unwrap())).collect();
        assert!(!ids.is_empty());
        // Reopen on one worker as in the live tunnel. Only lengths are checked.
        for id in ids.iter().chain(ids.first()) {
            let mut chunks = 0;
            capture_source(std::process::id(), false, id, &mut |block| {
                assert_eq!(block.len(), CHUNK);
                chunks += 1;
                chunks < 3
            }).unwrap();
            assert_eq!(chunks, 3);
        }
        assert!(open_client(std::process::id(), false, "deadbeef").is_err());
        println!("{} endpoints, first reopened, missing rejected", ids.len());
    }
}
