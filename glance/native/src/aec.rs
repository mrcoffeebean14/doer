// WebRTC AEC3 (pure-Rust port): the speaker signal (loopback) is the reference, the mic is cleaned.
use aec3::nodes::audio::AudioFormat;
use aec3::pipelines::linear::{self, LinearPipeline};

pub const RATE: u32 = 16_000;
pub const FRAME: usize = (RATE / 100) as usize; // AEC3 works on 10 ms frames

pub struct Aec(LinearPipeline);

impl Aec {
    pub fn new() -> Self {
        let f = AudioFormat::ten_ms(RATE, 1);
        // Echo cancellation only (+ the high-pass it expects). The speech recogniser copes with
        // noise and level; the suppressor, gain control and post filter only colour the voice it hears.
        let p = linear::builder(f, f)
            .enable_gain_controller2(false)
            .enable_noise_suppression(false)
            .enable_post_filter(false)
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
    fn reduction_db(with_reference: bool) -> f64 {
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
        let mut aec = Aec::new();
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
        let (with, without) = (reduction_db(true), reduction_db(false));
        println!("echo reduced by {with:.1} dB (without the speaker reference: {without:.1} dB)");
        assert!(with >= 15.0, "only {with:.1} dB");
        assert!(with - without >= 10.0, "the reduction isn't coming from echo cancellation");
    }
}
