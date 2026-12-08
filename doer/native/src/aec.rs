// WebRTC AEC3 (pure-Rust port): the speaker signal (loopback) is the reference, the mic is cleaned.
use aec3::nodes::audio::AudioFormat;
use aec3::pipelines::linear::{self, LinearPipeline};

pub const RATE: u32 = 16_000;
pub const FRAME: usize = (RATE / 100) as usize; // AEC3 works on 10 ms frames

pub struct Aec(LinearPipeline);

impl Aec {
    pub fn new() -> Self {
        Self::with_options(false, false)
    }

    /// Echo cancellation (+ the high-pass it expects), with the residual-echo post filter and gain
    /// control as options (off in the app until measured). Noise suppression stays off: the speech
    /// recogniser copes with noise, and the suppressor only colours the voice it hears.
    pub fn with_options(post_filter: bool, gain_control: bool) -> Self {
        let f = AudioFormat::ten_ms(RATE, 1);
        let p = linear::builder(f, f)
            .enable_gain_controller2(gain_control)
            .enable_noise_suppression(false)
            .enable_post_filter(post_filter)
            .build()
            .expect("AEC3 config");
        Aec(p)
    }

    /// One 10 ms frame of what the speakers played.
    pub fn render(&mut self, frame: &[f32]) {
        let _ = self.0.handle_render_frame(frame);
    }

    /// One 10 ms mic frame in, the same frame with the echo removed out.
    pub fn capture(&mut self, frame: &[f32]) -> Vec<f32> {
        let mut out = vec![0.0; FRAME];
        match self.0.process_capture_frame(frame, &mut out) {
            Ok(true) => out,
            _ => frame.to_vec(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Mic = speaker noise delayed 30 ms and attenuated (the echo). After AEC has converged,
    // what's left must be at least 15 dB quieter than the echo.
    // Speech-like far end: noise switched on and off every 300 ms, so the noise suppressor
    // can't mistake it for steady background noise.
    fn reduction_db(with_reference: bool, post_filter: bool) -> f64 {
        let mut seed = 1u32;
        let mut noise = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5
        };
        let secs = 8;
        let far: Vec<f32> = (0..RATE as usize * secs)
            .map(|t| if (t / (RATE as usize * 3 / 10)) % 2 == 0 { noise() * 0.5 } else { 0.0 })
            .collect();
        let delay = 30 * FRAME / 10;
        let silence = vec![0.0; FRAME];
        let mut aec = Aec::with_options(post_filter, false);
        let (mut echo_e, mut out_e) = (0f64, 0f64);
        for (i, r) in far.chunks(FRAME).enumerate() {
            let start = i * FRAME;
            let mic: Vec<f32> = (start..start + FRAME)
                .map(|t| if t >= delay { far[t - delay] * 0.4 } else { 0.0 })
                .collect();
            aec.render(if with_reference { r } else { &silence });
            let out = aec.capture(&mic);
            if start >= RATE as usize * (secs - 2) {
                echo_e += mic.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
                out_e += out.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
            }
        }
        10.0 * (echo_e / out_e.max(1e-12)).log10()
    }

    #[test]
    fn removes_echo() {
        let (with, without) = (reduction_db(true, false), reduction_db(false, false));
        println!("echo reduced by {with:.1} dB (without the speaker reference: {without:.1} dB)");
        assert!(with >= 15.0, "only {with:.1} dB");
        assert!(with - without >= 10.0, "the reduction isn't coming from echo cancellation");
    }

    // The options build and run (offline replay uses them), and the post filter doesn't undo the cancelling.
    #[test]
    fn options() {
        let with_filter = reduction_db(true, true);
        println!("with the post filter: echo reduced by {with_filter:.1} dB");
        assert!(with_filter >= 15.0, "only {with_filter:.1} dB");
        let mut gain = Aec::with_options(false, true);
        assert_eq!(gain.capture(&vec![0.01; FRAME]).len(), FRAME);
    }

    // Near-end speech ("Me" barging in over "Them") must survive echo cancellation, and cancellation must be
    // back within 0.5 s of the barge-in ending. (Measured: it dips to ~5 dB for that first half second while
    // AEC3 re-adapts, from ~59 dB before and after, so a few words of "them" can leak into "me" right then.)
    #[test]
    fn preserves_near_end_during_barge_in() {
        let mut seed = 7u32;
        let mut rng = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5
        };
        let secs = 6;
        let far: Vec<f32> = (0..RATE as usize * secs)
            .map(|t| if (t / (RATE as usize * 3 / 10)) % 2 == 0 { rng() * 0.5 } else { 0.0 })
            .collect();
        let delay = 30 * FRAME / 10;
        let barge_start = RATE as usize * 4;
        let barge_end = RATE as usize * 5;
        let mut aec = Aec::new(); // what the app ships
        let (mut near_in_e, mut near_out_e, mut tail_echo_e, mut tail_out_e) = (0f64, 0f64, 0f64, 0f64);
        let (mut dip_echo_e, mut dip_out_e) = (0f64, 0f64);
        for (i, r) in far.chunks(FRAME).enumerate() {
            let start = i * FRAME;
            let mic: Vec<f32> = (start..start + FRAME)
                .map(|t| {
                    let echo = if t >= delay { far[t - delay] * 0.35 } else { 0.0 };
                    let near = if (barge_start..barge_end).contains(&t) {
                        ((t as f32) * 2.0 * std::f32::consts::PI * 220.0 / RATE as f32).sin() * 0.25
                    } else {
                        0.0
                    };
                    echo + near
                })
                .collect();
            aec.render(r);
            let out = aec.capture(&mic);
            if (barge_start..barge_end).contains(&start) {
                near_in_e += (start..start + FRAME)
                    .map(|t| (((t as f32) * 2.0 * std::f32::consts::PI * 220.0 / RATE as f32).sin() * 0.25) as f64)
                    .map(|x| x * x)
                    .sum::<f64>();
                near_out_e += out.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
            } else if start >= barge_end + RATE as usize / 2 {
                tail_echo_e += mic.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
                tail_out_e += out.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
            } else if start >= barge_end {
                dip_echo_e += mic.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
                dip_out_e += out.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
            }
        }
        let preserved = near_out_e / near_in_e.max(1e-12);
        let tail_db = 10.0 * (tail_echo_e / tail_out_e.max(1e-12)).log10();
        let dip_db = 10.0 * (dip_echo_e / dip_out_e.max(1e-12)).log10();
        println!("barge-in preserved ratio={preserved:.2}; echo reduced {dip_db:.1} dB in the first 0.5 s after it, {tail_db:.1} dB after that");
        assert!(preserved >= 0.4, "near-end speech was crushed during barge-in: ratio={preserved:.2}");
        assert!(tail_db >= 15.0, "echo cancellation hadn't recovered 0.5 s after the barge-in: {tail_db:.1} dB");
    }

    // Speaker silence gap (2 s) followed by abrupt playback must stay converged on echo.
    #[test]
    fn recovers_after_speaker_silence_gap() {
        let mut seed = 99u32;
        let mut rng = || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5
        };
        let secs = 8;
        let far: Vec<f32> = (0..RATE as usize * secs)
            .map(|t| {
                if (RATE as usize * 3..RATE as usize * 5).contains(&t) {
                    0.0
                } else if (t / (RATE as usize * 3 / 10)) % 2 == 0 {
                    rng() * 0.5
                } else {
                    0.0
                }
            })
            .collect();
        let delay = 30 * FRAME / 10;
        let mut aec = Aec::new();
        let (mut echo_e, mut out_e) = (0f64, 0f64);
        for (i, r) in far.chunks(FRAME).enumerate() {
            let start = i * FRAME;
            let mic: Vec<f32> = (start..start + FRAME)
                .map(|t| if t >= delay { far[t - delay] * 0.4 } else { 0.0 })
                .collect();
            aec.render(r);
            let out = aec.capture(&mic);
            if start >= RATE as usize * 6 {
                echo_e += mic.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
                out_e += out.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
            }
        }
        let db = 10.0 * (echo_e / out_e.max(1e-12)).log10();
        println!("after 2s silence gap: echo reduced by {db:.1} dB");
        assert!(db >= 15.0, "only {db:.1} dB after silence gap");
    }
}
