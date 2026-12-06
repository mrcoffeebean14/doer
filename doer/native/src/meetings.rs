// Which meeting apps are using the mic right now, from Windows' privacy bookkeeping: under
// ConsentStore\microphone every app that has used the mic has a key, and LastUsedTimeStop == 0
// means it's still using it. Browsers are only counted when a window title says which meeting it is.
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM};
use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowDisplayAffinity, GetWindowTextW, IsWindowVisible};
use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

const STORE: &str = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";
const BROWSERS: &[&str] = &["chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe", "arc.exe"];

pub fn active() -> Vec<(&'static str, String)> {
    let apps = apps_using_mic();
    let mut found = vec![];
    let mut titles: Option<Vec<String>> = None;
    for exe in apps {
        let lower = exe.to_lowercase();
        let app = if lower.contains("zoom") {
            Some("zoom")
        } else if lower.contains("teams") {
            Some("teams")
        } else if BROWSERS.iter().any(|b| lower.ends_with(b)) {
            classify_titles(titles.get_or_insert_with(window_titles))
        } else {
            None
        };
        if let Some(app) = app {
            if !found.iter().any(|(a, _)| *a == app) {
                found.push((app, exe));
            }
        }
    }
    found
}

/// Meeting service named by a browser window title (only the active tab's title is visible).
fn classify_titles(titles: &[String]) -> Option<&'static str> {
    titles.iter().find_map(|t| {
        if t.starts_with("Meet - ") || t.contains("Google Meet") {
            Some("meet")
        } else if t.contains("Microsoft Teams") {
            Some("teams")
        } else if t.contains("Zoom") {
            Some("zoom")
        } else {
            None
        }
    })
}

/// Exe paths (NonPackaged, '#' for '\') and package names of apps holding the mic right now.
fn apps_using_mic() -> Vec<String> {
    let Ok(store) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(STORE) else { return vec![] };
    let in_use = |k: &RegKey| k.get_value::<u64, _>("LastUsedTimeStop").is_ok_and(|t| t == 0) && k.get_value::<u64, _>("LastUsedTimeStart").is_ok();
    let mut out = vec![];
    for name in store.enum_keys().flatten() {
        let Ok(k) = store.open_subkey(&name) else { continue };
        if name == "NonPackaged" {
            for exe in k.enum_keys().flatten() {
                if k.open_subkey(&exe).is_ok_and(|e| in_use(&e)) {
                    out.push(exe.replace('#', "\\"));
                }
            }
        } else if in_use(&k) {
            out.push(name);
        }
    }
    out
}

fn window_titles() -> Vec<String> {
    unsafe extern "system" fn each(hwnd: HWND, lp: LPARAM) -> BOOL {
        let titles = &mut *(lp.0 as *mut Vec<String>);
        if IsWindowVisible(hwnd).as_bool() {
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(hwnd, &mut buf);
            if n > 0 {
                titles.push(String::from_utf16_lossy(&buf[..n as usize]));
            }
        }
        true.into()
    }
    let mut titles: Vec<String> = vec![];
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut titles as *mut _ as isize));
    }
    titles
}

pub fn is_hidden_from_capture(hwnd: usize) -> bool {
    const WDA_EXCLUDEFROMCAPTURE: u32 = 0x11;
    let mut affinity = 0u32;
    unsafe { GetWindowDisplayAffinity(HWND(hwnd as *mut _), &mut affinity).is_ok() && affinity == WDA_EXCLUDEFROMCAPTURE }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles() {
        let t = |s: &[&str]| classify_titles(&s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        assert_eq!(t(&["Meet - abc-defg-hij - Google Chrome"]), Some("meet"));
        assert_eq!(t(&["Inbox", "Chat | Microsoft Teams - Edge"]), Some("teams"));
        assert_eq!(t(&["YouTube - Google Chrome"]), None);
    }

    #[test]
    fn reads_registry_without_crashing() {
        println!("{:?}", active());
    }
}
