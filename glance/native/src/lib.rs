// Native side of Glance (Windows only): records the speakers (loopback, "them") and the mic ("me"),
// removes the speakers' echo from the mic, spots meeting apps using the mic, and checks that the
// overlay is really hidden from screen capture. JS polls read() for audio, so no callbacks cross threads.
use napi::bindgen_prelude::*;
use napi_derive::napi;

mod aec;
mod capture;
mod meetings;

pub use aec::Aec;

#[napi(object)]
pub struct InputDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[napi]
pub fn list_input_devices() -> Result<Vec<InputDevice>> {
    capture::list_input_devices().map_err(err)
}

#[napi(object)]
pub struct CaptureOptions {
    pub mic_id: Option<String>,
    pub echo_cancel: bool,
}

/// Starts recording. Replaces a capture already running.
#[napi]
pub fn start_capture(opts: CaptureOptions) {
    capture::start(opts.mic_id.filter(|s| !s.is_empty() && s != "default"), opts.echo_cancel);
}

#[napi]
pub fn stop_capture() {
    capture::stop();
}

#[napi(object)]
pub struct Chunks {
    pub me: Float32Array,
    pub them: Float32Array,
    pub error: Option<String>,
}

/// Audio recorded since the last call, 16 kHz mono, and the first error a capture thread hit.
#[napi]
pub fn read() -> Chunks {
    let (me, them, error) = capture::take();
    Chunks { me: me.into(), them: them.into(), error }
}

#[napi(object)]
pub struct MeetingApp {
    pub app: String,
    pub exe: String,
}

#[napi]
pub fn active_meeting_apps() -> Vec<MeetingApp> {
    meetings::active().into_iter().map(|(app, exe)| MeetingApp { app: app.into(), exe }).collect()
}

/// True when the window is excluded from screen capture (WDA_EXCLUDEFROMCAPTURE).
/// `hwnd` is Electron's win.getNativeWindowHandle().
#[napi]
pub fn is_hidden_from_capture(hwnd: Buffer) -> bool {
    let mut b = [0u8; 8];
    let n = hwnd.len().min(8);
    b[..n].copy_from_slice(&hwnd[..n]);
    meetings::is_hidden_from_capture(usize::from_le_bytes(b))
}

fn err(e: impl std::fmt::Display) -> Error {
    Error::from_reason(e.to_string())
}
