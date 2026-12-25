//! The locked mini bar as part of PixelPerch's dock.
//!
//! PixelPerch (github.com/isoplease/PixelPerch) replaces the Windows taskbar with its
//! own dock. With its "HORUS on the dock" setting on, it keeps room there for our bar:
//!
//! 1. While the padlock is closed we write how wide the bar wants to be (DIP) and which
//!    screen it is on to `horus.json`, and post `PixelPerch.Horus` to every
//!    `PixelPerchBar` window.
//! 2. PixelPerch keeps that room beside its clock and writes where it is (physical px,
//!    and whether the dock is out) to `slot.json`.
//! 3. A thread here waits for that file to change and keeps the bar in its place.
//!
//! Both files are in `%LOCALAPPDATA%\PixelPerch-Horus`. Each side writes its process id,
//! so a side that crashed is ignored by the other.

use crate::ScreenRect;
use std::{
    path::PathBuf,
    sync::{Condvar, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

/// Where the bar goes on one of PixelPerch's docks (physical px).
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub struct Slot {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    /// The dock is out; while it is tucked away the bar hides with it.
    pub shown: bool,
}

impl Slot {
    pub fn rect(&self) -> ScreenRect {
        ScreenRect { left: self.left, top: self.top, right: self.right, bottom: self.bottom }
    }

    fn on(&self, monitor: ScreenRect) -> bool {
        let (x, y) = middle(self.rect());
        (monitor.left..monitor.right).contains(&x) && (monitor.top..monitor.bottom).contains(&y)
    }
}

#[derive(serde::Deserialize)]
struct Slots {
    pid: u32,
    slots: Vec<Slot>,
}

fn middle(rect: ScreenRect) -> (i32, i32) {
    ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)
}

/// What the locked bar wants: its room (DIP) and the screen it is on.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Wish {
    width: u32,
    at: (i32, i32),
}

struct State {
    /// Set while the padlock is closed.
    wish: Option<Wish>,
    /// HORUS is in the tray: the room is given back, the wish is kept.
    in_tray: bool,
    /// What `horus.json` says, so it is written only when that changes.
    asked: Option<String>,
    asked_at: Option<Instant>,
}

static STATE: Mutex<State> = Mutex::new(State { wish: None, in_tray: false, asked: None, asked_at: None });
static LOCKED: Condvar = Condvar::new();

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(PoisonError::into_inner)
}

fn folder() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("PixelPerch-Horus"))
}

/// `horus.json`'s text. No wish, or HORUS in the tray, asks for no room.
fn request_text(pid: u32, wish: Option<Wish>, in_tray: bool) -> String {
    match wish.filter(|_| !in_tray) {
        Some(Wish { width, at: (x, y) }) => format!(r#"{{"pid":{pid},"width":{width},"at":[{x},{y}]}}"#),
        None => format!(r#"{{"pid":{pid},"width":0}}"#),
    }
}

/// `slot.json`'s text read: PixelPerch's process and its slots.
fn parse_slots(text: &str) -> Option<(u32, Vec<Slot>)> {
    let read: Slots = serde_json::from_str(text).ok()?;
    let slots = read.slots.into_iter().filter(|slot| slot.right > slot.left && slot.bottom > slot.top).collect();
    Some((read.pid, slots))
}

/// The room a dock on `monitor` keeps for the bar now. `None` when PixelPerch does not
/// run, its setting is off, or its dock has no room.
pub fn slot_on(monitor: ScreenRect) -> Option<Slot> {
    let text = std::fs::read_to_string(folder()?.join("slot.json")).ok()?;
    let (pid, slots) = parse_slots(&text)?;
    let slot = slots.into_iter().find(|slot| slot.on(monitor))?;
    win::alive(pid).then_some(slot)
}

/// The padlock is closed: asks for `width` DIP on the dock of `monitor`.
/// Harmless without PixelPerch, which reads the file when it starts.
pub fn lock(width: u32, monitor: ScreenRect) {
    let mut state = state();
    state.wish = Some(Wish { width, at: middle(monitor) });
    tell(&mut state);
    LOCKED.notify_all();
}

/// The bar was dragged to another screen.
pub fn move_to(monitor: ScreenRect) {
    let mut state = state();
    if let Some(wish) = state.wish.as_mut() {
        wish.at = middle(monitor);
        tell(&mut state);
    }
}

/// The padlock is open, or the full dashboard is back: gives the room back.
pub fn unlock() {
    let mut state = state();
    state.wish = None;
    tell(&mut state);
}

/// HORUS went to the tray or came back from it.
pub fn set_in_tray(in_tray: bool) {
    let mut state = state();
    state.in_tray = in_tray;
    tell(&mut state);
    LOCKED.notify_all();
}

fn tell(state: &mut State) {
    // Someone who never locked the bar gets no files.
    if state.wish.is_none() && state.asked.is_none() {
        return;
    }
    let text = request_text(std::process::id(), state.wish, state.in_tray);
    if state.asked.as_deref() == Some(text.as_str()) {
        return;
    }
    let Some(dir) = folder() else { return };
    // Whole or not at all: PixelPerch may read it at any moment.
    let partial = dir.join("horus.json.tmp");
    let written = std::fs::create_dir_all(&dir)
        .and_then(|_| std::fs::write(&partial, &text))
        .and_then(|_| std::fs::rename(&partial, dir.join("horus.json")));
    if written.is_ok() {
        state.asked = Some(text);
        state.asked_at = Some(Instant::now());
        win::tell_pixelperch();
    }
}

/// How long PixelPerch gets to answer before a missing slot counts as "no room".
const ANSWER: Duration = Duration::from_millis(500);

/// Whether PixelPerch may still be answering the last request.
pub fn waiting() -> bool {
    state().asked_at.is_some_and(|at| at.elapsed() < ANSWER)
}

/// Calls `step` whenever PixelPerch moved the slot, and every half second in case it
/// ended or its dock came in front. Sleeps while the padlock is open.
pub fn follow(step: impl Fn() + Send + 'static) {
    std::thread::spawn(move || {
        let mut changes = None;
        loop {
            {
                let mut state = state();
                while state.wish.is_none() || state.in_tray {
                    state = LOCKED.wait(state).unwrap_or_else(PoisonError::into_inner);
                }
            }
            changes = changes.or_else(|| folder().and_then(|dir| win::Changes::of(&dir)));
            match &changes {
                Some(folder) => {
                    if !folder.wait(ANSWER) {
                        changes = None;
                    }
                }
                None => std::thread::sleep(ANSWER),
            }
            step();
        }
    });
}

mod win {
    use std::{os::windows::ffi::OsStrExt, path::Path, time::Duration};
    use windows::{
        core::{w, PCWSTR},
        Win32::{
            Foundation::{CloseHandle, HANDLE, LPARAM, STILL_ACTIVE, WAIT_FAILED, WAIT_OBJECT_0, WPARAM},
            Storage::FileSystem::{
                FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
                FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
            },
            System::Threading::{
                GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
            },
            UI::WindowsAndMessaging::{FindWindowExW, PostMessageW, RegisterWindowMessageW},
        },
    };

    pub fn alive(pid: u32) -> bool {
        unsafe {
            let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut code = 0u32;
            let running = GetExitCodeProcess(process, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
            let _ = CloseHandle(process);
            running
        }
    }

    /// Tells every dock of PixelPerch's to read `horus.json` again.
    pub fn tell_pixelperch() {
        unsafe {
            let message = RegisterWindowMessageW(w!("PixelPerch.Horus"));
            if message == 0 {
                return;
            }
            let mut after = None;
            while let Ok(dock) = FindWindowExW(None, after, w!("PixelPerchBar"), PCWSTR::null()) {
                if dock.is_invalid() {
                    break;
                }
                let _ = PostMessageW(Some(dock), message, WPARAM(0), LPARAM(0));
                after = Some(dock);
            }
        }
    }

    /// Windows' word that something in a folder changed.
    pub struct Changes(HANDLE);

    impl Changes {
        pub fn of(folder: &Path) -> Option<Self> {
            let path: Vec<u16> = folder.as_os_str().encode_wide().chain([0]).collect();
            let what = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE;
            unsafe { FindFirstChangeNotificationW(PCWSTR(path.as_ptr()), false, what) }.ok().map(Self)
        }

        /// Waits for a change, at most `time`; `false` when the folder can no longer be watched.
        pub fn wait(&self, time: Duration) -> bool {
            unsafe {
                match WaitForSingleObject(self.0, time.as_millis() as u32) {
                    WAIT_OBJECT_0 => FindNextChangeNotification(self.0).is_ok(),
                    WAIT_FAILED => false,
                    _ => true,
                }
            }
        }
    }

    impl Drop for Changes {
        fn drop(&mut self) {
            let _ = unsafe { FindCloseChangeNotification(self.0) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEFT: ScreenRect = ScreenRect { left: 0, top: 0, right: 1920, bottom: 1080 };
    const RIGHT: ScreenRect = ScreenRect { left: 1920, top: 0, right: 4480, bottom: 1440 };

    #[test]
    fn asks_for_room_only_while_locked_and_out_of_the_tray() {
        let wish = Some(Wish { width: 586, at: middle(RIGHT) });
        assert_eq!(request_text(9, wish, false), r#"{"pid":9,"width":586,"at":[3200,720]}"#);
        assert_eq!(request_text(9, wish, true), r#"{"pid":9,"width":0}"#);
        assert_eq!(request_text(9, None, false), r#"{"pid":9,"width":0}"#);
    }

    #[test]
    fn reads_pixelperchs_slots_and_finds_the_one_on_a_screen() {
        let text = r#"{"pid":9,"slots":[{"left":1200,"top":1028,"right":1786,"bottom":1076,"shown":true},{"left":5,"top":5,"right":5,"bottom":9,"shown":true}]}"#;
        let (pid, slots) = parse_slots(text).expect("readable");
        assert_eq!((pid, slots.len()), (9, 1));
        assert!(slots[0].shown && slots[0].on(LEFT) && !slots[0].on(RIGHT));
        assert!(parse_slots(r#"{"pid":9"#).is_none());
    }
}
