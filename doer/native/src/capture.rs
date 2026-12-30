// Two WASAPI capture threads (speakers in loopback mode, and the mic) feed one processing thread,
// which runs the echo canceller and appends 16 kHz mono audio to the `me` / `them` buffers JS drains.
// A device that goes away (unplugged, Bluetooth dropped) or stops being the default is reopened, for as long as the
// recording lasts: a headset plugged in mid-call must not end the transcript.
use crate::aec::{Aec, FRAME, RATE};
use std::collections::VecDeque;
use std::error::Error;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use wasapi::{initialize_mta, Device, DeviceEnumerator, DeviceState, Direction, Role, SampleType, StreamMode, WaveFormat};

type Res<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Default)]
struct Out {
    me: Vec<f32>,
    them: Vec<f32>,
    mic_error: Option<String>,
    speaker_error: Option<String>,
}

struct Running {
    stop: Arc<AtomicBool>,
    out: Arc<Mutex<Out>>,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

// A thread that panicked while holding a lock must not take the others (or the app) down with it.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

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
    let stop = Arc::new(AtomicBool::new(false));
    let out = Arc::new(Mutex::new(Out::default()));
    let (tx, rx) = mpsc::channel();
    let spawn = |name: &str, loopback: bool, id: Option<String>| {
        let (stop, tx, out) = (stop.clone(), tx.clone(), out.clone());
        let _ = thread::Builder::new().name(name.into()).spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let result = record(loopback, id.clone(), &stop, &tx, &out);
                let Err(e) = result else { continue }; // the default device changed (or stopping): open the new one
                let what = if loopback { "System audio" } else { "Mic" };
                set_error(&out, loopback, Some(format!("{what} lost, reconnecting… ({e})")));
                thread::sleep(Duration::from_millis(300));
            }
        });
    };
    spawn("doer-speakers", true, output_id);
    spawn("doer-mic", false, mic_id);
    let shared = out.clone();
    let _ = thread::Builder::new().name("doer-aec".into()).spawn(move || process(rx, shared, echo_cancel, raw_aligned));
    *lock(&RUNNING) = Some(Running { stop, out });
}

/// Doesn't wait for the threads: a sound driver that hangs would hang the app with it (and a hung Doer keeps the next
/// one from starting). They end by themselves within ~10 ms, and write only to their own recording's buffers.
pub fn stop() {
    if let Some(r) = lock(&RUNNING).take() {
        r.stop.store(true, Ordering::Relaxed);
    }
}

pub fn take() -> (Vec<f32>, Vec<f32>, Option<String>) {
    let out = match lock(&RUNNING).as_ref() {
        Some(r) => r.out.clone(),
        None => return (vec![], vec![], None),
    };
    let mut o = lock(&out);
    let error = o.mic_error.clone().or_else(|| o.speaker_error.clone());
    (std::mem::take(&mut o.me), std::mem::take(&mut o.them), error)
}

fn set_error(out: &Mutex<Out>, loopback: bool, error: Option<String>) {
    let mut o = lock(out);
    if loopback { o.speaker_error = error } else { o.mic_error = error }
}

// The device to record now.
fn pick(e: &DeviceEnumerator, loopback: bool, id: Option<&str>) -> Res<Device> {
    let dir = if loopback { Direction::Render } else { Direction::Capture };
    Ok(match id {
        // Calls (Teams…) often play through the default communications device, not the default one.
        Some("communications") => e.get_default_device_for_role(dir, Role::Communications).or_else(|_| e.get_default_device(dir))?,
        // A saved device that's gone (unplugged, or an id from an older version) falls back to the default.
        // An unplugged one can still be looked up, so only an active one counts.
        Some(id) => match e.get_device(id) {
            Ok(d) if matches!(d.get_state(), Ok(DeviceState::Active)) => d,
            _ => e.get_default_device(dir)?,
        },
        None => e.get_default_device(dir)?,
    })
}

// Records until told to stop, or until another device should be recorded instead (Ok), or the device fails (Err).
fn record(loopback: bool, id: Option<String>, stop: &AtomicBool, tx: &mpsc::Sender<Frame>, out: &Mutex<Out>) -> Res<()> {
    let _ = initialize_mta();
    let e = DeviceEnumerator::new()?;
    let device = pick(&e, loopback, id.as_deref())?;
    let current = device.get_id()?;
    let mut client = device.get_iaudioclient()?;
    // autoconvert: Windows hands us 16 kHz mono float whatever the device runs at.
    let format = WaveFormat::new(32, 32, SampleType::Float, RATE as usize, 1, None);
    let (period, _) = client.get_device_period()?;
    // Capture on a render device = loopback: what the speakers are playing.
    let mode = StreamMode::PollingShared { autoconvert: true, buffer_duration_hns: period * 20 };
    client.initialize_client(&format, Direction::Capture, mode, None)?;
    let reader = client.get_audiocaptureclient()?;
    client.start_stream()?;
    set_error(out, loopback, None);

    let mut bytes = VecDeque::new();
    let mut checked = Instant::now();
    while !stop.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(10));
        if checked.elapsed() > Duration::from_secs(2) {
            checked = Instant::now();
            if pick(&e, loopback, id.as_deref())?.get_id()? != current {
                break;
            }
        }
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

fn process(rx: mpsc::Receiver<Frame>, shared: Arc<Mutex<Out>>, echo_cancel: bool, raw_aligned: bool) {
    let mut aec = echo_cancel.then(Aec::new);
    // Loopback delivers nothing while the speakers are silent, so speaker frames are paired with mic
    // frames here, one each, with silence standing in when none arrived. AEC3 finds the fixed delay.
    let mut pending: VecDeque<Vec<f32>> = VecDeque::new();
    let silence = vec![0.0; FRAME];
    for frame in rx {
        let mut out = lock(&shared);
        let out = &mut *out;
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
