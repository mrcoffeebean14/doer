// Two WASAPI capture threads (speakers in loopback mode, and the mic) feed one processing thread,
// which runs the echo canceller and appends 16 kHz mono audio to the `me` / `them` buffers JS drains.
use crate::aec::{Aec, FRAME, RATE};
use std::collections::VecDeque;
use std::error::Error;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use wasapi::{initialize_mta, DeviceEnumerator, Direction, Role, SampleType, StreamMode, WaveFormat};

type Res<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Default)]
struct Out {
    me: Vec<f32>,
    them: Vec<f32>,
    error: Option<String>,
}

struct Running {
    stop: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
}

static OUT: Mutex<Option<Out>> = Mutex::new(None);
static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

enum Frame {
    Speaker(Vec<f32>),
    Mic(Vec<f32>),
}

// Unread audio is dropped past this (60 s), so a stalled reader can't grow memory forever.
const MAX_BUFFER: usize = RATE as usize * 60;

/// Mics (Capture) or speakers/headsets (Render).
pub fn list_devices(direction: Direction) -> Res<Vec<crate::InputDevice>> {
    let _ = initialize_mta();
    let e = DeviceEnumerator::new()?;
    let default = e.get_default_device(direction).and_then(|d| d.get_id()).ok();
    let mut out = vec![];
    for d in &e.get_device_collection(direction)? {
        let d = d?;
        let id = d.get_id()?;
        out.push(crate::InputDevice { is_default: Some(&id) == default.as_ref(), name: d.get_friendlyname()?, id });
    }
    Ok(out)
}

/// `output_id`: the playback device to record ("communications" = Windows' default communications
/// device, None = the default device). `raw_aligned`: `them` becomes the speaker reference exactly as
/// the echo canceller pairs it with each mic frame (for recording clips to replay offline).
pub fn start(mic_id: Option<String>, output_id: Option<String>, echo_cancel: bool, raw_aligned: bool) {
    stop();
    *OUT.lock().unwrap() = Some(Out::default());
    let stop = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel();
    let spawn = |name: &str, loopback: bool, id: Option<String>| {
        let (stop, tx) = (stop.clone(), tx.clone());
        thread::Builder::new().name(name.into()).spawn(move || {
            if let Err(e) = record(loopback, id, &stop, &tx) {
                let what = if loopback { "System audio" } else { "Mic" };
                fail(format!("{what} unavailable: {e}"));
            }
        }).unwrap()
    };
    let threads = vec![
        spawn("doer-speakers", true, output_id),
        spawn("doer-mic", false, mic_id),
        thread::Builder::new().name("doer-aec".into()).spawn(move || process(rx, echo_cancel, raw_aligned)).unwrap(),
    ];
    *RUNNING.lock().unwrap() = Some(Running { stop, threads });
}

pub fn stop() {
    if let Some(r) = RUNNING.lock().unwrap().take() {
        r.stop.store(true, Ordering::Relaxed);
        for t in r.threads {
            let _ = t.join();
        }
    }
}

pub fn take() -> (Vec<f32>, Vec<f32>, Option<String>) {
    match OUT.lock().unwrap().as_mut() {
        Some(o) => (std::mem::take(&mut o.me), std::mem::take(&mut o.them), o.error.take()),
        None => (vec![], vec![], None),
    }
}

fn fail(msg: String) {
    if let Some(o) = OUT.lock().unwrap().as_mut() {
        o.error.get_or_insert(msg);
    }
}

fn record(loopback: bool, id: Option<String>, stop: &AtomicBool, tx: &mpsc::Sender<Frame>) -> Res<()> {
    let _ = initialize_mta();
    let e = DeviceEnumerator::new()?;
    let dir = if loopback { Direction::Render } else { Direction::Capture };
    let device = match id.as_deref() {
        // Calls (Teams…) often play through the default communications device, not the default one.
        Some("communications") => e.get_default_device_for_role(dir, Role::Communications).or_else(|_| e.get_default_device(dir))?,
        // A saved device that's gone (unplugged, or an id from an older version) falls back to the default.
        Some(id) => e.get_device(id).or_else(|_| e.get_default_device(dir))?,
        None => e.get_default_device(dir)?,
    };
    let mut client = device.get_iaudioclient()?;
    // autoconvert: Windows hands us 16 kHz mono float whatever the device runs at.
    let format = WaveFormat::new(32, 32, SampleType::Float, RATE as usize, 1, None);
    let (period, _) = client.get_device_period()?;
    // Capture on a render device = loopback: what the speakers are playing.
    let mode = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns: period * 20 };
    client.initialize_client(&format, Direction::Capture, mode, None)?;
    let reader = client.get_audiocaptureclient()?;
    client.start_stream()?;

    let mut bytes = VecDeque::new();
    while !stop.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(10));
        while reader.get_next_packet_size()?.unwrap_or(0) > 0 {
            reader.read_from_device_to_deque(&mut bytes)?;
        }
        while bytes.len() >= FRAME * 4 {
            let frame: Vec<f32> = bytes
                .drain(..FRAME * 4)
                .collect::<Vec<u8>>()
                .chunks_exact(4)
                .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                .collect();
            let msg = if loopback { Frame::Speaker(frame) } else { Frame::Mic(frame) };
            if tx.send(msg).is_err() {
                return Ok(());
            }
        }
    }
    client.stop_stream()?;
    Ok(())
}

fn process(rx: mpsc::Receiver<Frame>, echo_cancel: bool, raw_aligned: bool) {
    let mut aec = echo_cancel.then(Aec::new);
    // Loopback delivers nothing while the speakers are silent, so speaker frames are paired with mic
    // frames here, one each, with silence standing in when none arrived. AEC3 finds the fixed delay.
    let mut pending: VecDeque<Vec<f32>> = VecDeque::new();
    let silence = vec![0.0; FRAME];
    for frame in rx {
        let mut out = OUT.lock().unwrap();
        let Some(out) = out.as_mut() else { return };
        match frame {
            Frame::Speaker(f) => {
                if !raw_aligned {
                    out.them.extend_from_slice(&f);
                }
                if aec.is_some() || raw_aligned {
                    pending.push_back(f);
                    if pending.len() > 20 {
                        pending.pop_front(); // more than 200 ms ahead of the mic: drift, drop
                    }
                }
            }
            Frame::Mic(f) => {
                let reference = pending.pop_front();
                let reference = reference.as_deref().unwrap_or(&silence);
                match aec.as_mut() {
                    Some(a) => {
                        a.render(reference);
                        out.me.extend(a.capture(&f));
                    }
                    None => out.me.extend_from_slice(&f),
                }
                if raw_aligned {
                    out.them.extend_from_slice(reference);
                }
            }
        }
        for buf in [&mut out.me, &mut out.them] {
            if buf.len() > MAX_BUFFER {
                buf.drain(..buf.len() - MAX_BUFFER);
            }
        }
    }
}
