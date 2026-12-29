// Native side of Doer (Windows only): records the speakers (loopback, "them") and the mic ("me"),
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
    capture::list_devices(wasapi::Direction::Capture).map_err(err)
}

#[napi]
pub fn list_output_devices() -> Result<Vec<InputDevice>> {
    capture::list_devices(wasapi::Direction::Render).map_err(err)
}

#[napi(object)]
pub struct CaptureOptions {
    pub mic_id: Option<String>,
    /// Playback device recorded as "them": an id, "communications", or "default"/none.
    pub output_id: Option<String>,
    pub echo_cancel: bool,
    /// `them` = the speaker reference aligned to each mic frame (tools/stt-eval.js record --raw).
    pub raw_aligned: Option<bool>,
}

/// Starts recording. Replaces a capture already running.
#[napi]
pub fn start_capture(opts: CaptureOptions) {
    let pick = |id: Option<String>| id.filter(|s| !s.is_empty() && s != "default");
    capture::start(pick(opts.mic_id), pick(opts.output_id), opts.echo_cancel, opts.raw_aligned.unwrap_or(false));
}

#[napi(object)]
pub struct AecOptions {
    pub post_filter: bool,
    pub gain_control: bool,
}

/// Offline echo cancellation of a recorded pair (16 kHz mono): `me` cleaned of `them`, frame by frame,
/// as a live session would. For replaying the same clip with different settings.
#[napi]
pub fn process_aec(me: Float32Array, them: Float32Array, opts: AecOptions) -> Float32Array {
    let mut a = Aec::with_options(opts.post_filter, opts.gain_control);
    let mut out = Vec::with_capacity(me.len());
    for (i, mic) in me.chunks(aec::FRAME).enumerate() {
        let frame = |src: &[f32]| {
            let mut f = vec![0.0; aec::FRAME];
            let s = &src[(i * aec::FRAME).min(src.len())..((i + 1) * aec::FRAME).min(src.len())];
            f[..s.len()].copy_from_slice(s);
            f
        };
        a.render(&frame(&them));
        out.extend_from_slice(&a.capture(&frame(&me))[..mic.len()]);
    }
    out.into()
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

/// Audio recorded since the last call, 16 kHz mono, and what is wrong with recording right now, if anything.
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
