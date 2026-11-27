use crate::config::AppSettings;
use crate::input_hook;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// Starts a lightweight background watcher that detects when the OS focus is inside a
/// password field (Windows UI Automation `IsPassword` + Win32 `ES_PASSWORD`; macOS native
/// `IsSecureEventInputEnabled` + `AXSecureTextField`), immediately suppressing keystroke
/// forwarding in `input_hook` and notifying the frontend to close the cat's eyes / cover BigFish's eyes.
pub fn start_password_privacy_watcher(
    app: AppHandle,
    settings: Arc<Mutex<AppSettings>>,
    paused_guard: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        #[cfg(windows)]
        let uia = win_impl::UiaDetector::new();

        let mut active = false;
        let mut clear_streak: u8 = 0;

        loop {
            std::thread::sleep(Duration::from_millis(140));

            let guard_enabled = !paused_guard.load(Ordering::Relaxed)
                && settings
                    .lock()
                    .map(|s| s.privacy_password_guard)
                    .unwrap_or(true);

            if !guard_enabled {
                if active {
                    active = false;
                    clear_streak = 0;
                    input_hook::set_password_privacy_active(false);
                    let _ = app.emit("kuro-privacy", false);
                }
                continue;
            }

            #[cfg(windows)]
            let is_pwd = win_impl::is_focused_password_field(uia.as_ref());
            #[cfg(target_os = "macos")]
            let is_pwd = mac_impl::is_focused_password_field();
            #[cfg(all(not(windows), not(target_os = "macos")))]
            let is_pwd = false;

            if is_pwd {
                clear_streak = 0;
                if !active {
                    active = true;
                    input_hook::set_password_privacy_active(true);
                    let _ = app.emit("kuro-privacy", true);
                }
            } else if active {
                // Brief 2-tick (~280ms) debounce before exiting so focus flickers inside a login form don't flash open
                clear_streak = clear_streak.saturating_add(1);
                if clear_streak >= 2 {
                    active = false;
                    clear_streak = 0;
                    input_hook::set_password_privacy_active(false);
                    let _ = app.emit("kuro-privacy", false);
                }
            }
        }
    });
}

#[cfg(windows)]
mod win_impl {
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationFocusChangedEventHandler,
        IUIAutomationFocusChangedEventHandler_Impl, UIA_EditControlTypeId,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetGUIThreadInfo, GetWindowLongPtrW,
        GetWindowThreadProcessId, GUITHREADINFO, GWL_STYLE,
    };

    use std::sync::{Mutex, OnceLock};
    use windows::core::implement;
    use windows::Win32::UI::Accessibility::IUIAutomationElement;

    /// Latest element that received keyboard focus, as reported by UIA focus events.
    /// Chromium-based apps (Edge/Chrome/VS Code) only build their accessibility tree once a
    /// client listens for focus events, and only the event carries the real focused Edit control;
    /// `IUIAutomation::GetFocusedElement` returns the root document there. Keeping the element
    /// lets the watcher re-check `IsPassword`/`HasKeyboardFocus` every tick, which stays correct
    /// while the user keeps typing in the same password box.
    /// `IUIAutomationElement` wraps a non-Send COM pointer; UIA elements are usable from any
    /// MTA thread, and this one is only ever touched by the watcher thread + UIA event thread.
    struct SendElem(IUIAutomationElement);
    unsafe impl Send for SendElem {}
    unsafe impl Sync for SendElem {}

    static FOCUS_ELEM: OnceLock<Mutex<Option<SendElem>>> = OnceLock::new();

    fn focus_slot() -> &'static Mutex<Option<SendElem>> {
        FOCUS_ELEM.get_or_init(|| Mutex::new(None))
    }

    /// Keeps a UIA focus-event registration alive. Registering for focus events is also what
    /// makes Chromium/Electron providers (Edge, Chrome, VS Code) build their accessibility tree,
    /// so `IsPassword` becomes queryable at all; the handler receives the truly focused element.
    #[implement(IUIAutomationFocusChangedEventHandler)]
    struct FocusProbe;

    impl IUIAutomationFocusChangedEventHandler_Impl for FocusProbe_Impl {
        fn HandleFocusChangedEvent(
            &self,
            sender: Option<&IUIAutomationElement>,
        ) -> windows::core::Result<()> {
            unsafe {
                match sender {
                    Some(el) => {
                        let pwd = el.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
                        let ctrl = el.CurrentControlType().map(|c| c.0).unwrap_or(-1);
                        let rc = el.CurrentBoundingRectangle().ok();
                        let plausible = pwd
                            && ctrl == UIA_EditControlTypeId.0
                            && rc.map(|r| is_plausible_password_rect(r.top, r.bottom)).unwrap_or(false);
                        if debug_enabled() {
                            debug_line(&format!(
                                "focus-event pwd={} ctrl={} rect={:?} plausible={}",
                                pwd,
                                ctrl,
                                rc.map(|r| (r.left, r.top, r.right, r.bottom)),
                                plausible
                            ));
                        }
                        if let Ok(mut slot) = focus_slot().lock() {
                            *slot = Some(SendElem(el.clone()));
                        }
                    }
                    None => {
                        if let Ok(mut slot) = focus_slot().lock() {
                            *slot = None;
                        }
                    }
                }
            }
            Ok(())
        }
    }

    pub(super) fn focused_element_says_password() -> bool {
        let el = match focus_slot().lock() {
            Ok(slot) => match slot.as_ref() {
                Some(el) => el.0.clone(),
                None => return false,
            },
            Err(_) => return false,
        };
        unsafe {
            let pwd = el.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
            let ctrl = el.CurrentControlType().map(|c| c.0).unwrap_or(-1);
            let focused = el.CurrentHasKeyboardFocus().map(|b| b.as_bool()).unwrap_or(false);
            let rect_ok = el
                .CurrentBoundingRectangle()
                .ok()
                .map(|r| is_plausible_password_rect(r.top, r.bottom))
                .unwrap_or(false);
            if debug_enabled() {
                debug_line(&format!(
                    "elem-state pwd={} focus={} ctrl={} rect_ok={}",
                    pwd, focused, ctrl, rect_ok
                ));
            }
            pwd && focused && ctrl == UIA_EditControlTypeId.0 && rect_ok
        }
    }

    const ES_MULTILINE: isize = 0x0004;
    const ES_PASSWORD: isize = 0x0020;
    const MAX_PASSWORD_BOX_HEIGHT_PX: i32 = 140;

    pub(super) fn is_plausible_password_rect(top: i32, bottom: i32) -> bool {
        let h = bottom.saturating_sub(top);
        // Real visible single-line password boxes are always between 8px and 140px tall.
        // Reject both empty/unimplemented (0px) MSAA/UIA proxies and tall document editors
        // (e.g. WPS Word / Word / Notepad canvases at 300-1000px).
        (8..=MAX_PASSWORD_BOX_HEIGHT_PX).contains(&h)
    }

    pub(super) fn is_classic_edit_class(class_name: &str) -> bool {
        let lower = class_name.to_ascii_lowercase();
        lower == "edit"
            || lower.starts_with("richedit")
            || lower == "tedit"
            || lower == "tmaskedit"
            || lower == "wedit"
            || (lower.starts_with("thunder") && lower.contains("textbox"))
    }

    pub struct UiaDetector {
        uia: IUIAutomation,
        _focus: Option<IUIAutomationFocusChangedEventHandler>,
        com_inited: bool,
    }

    impl UiaDetector {
        pub fn new() -> Option<Self> {
            unsafe {
                let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
                let com_inited = hr.is_ok();
                let uia: IUIAutomation =
                    CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
                let probe: IUIAutomationFocusChangedEventHandler = FocusProbe.into();
                let registered = uia.AddFocusChangedEventHandler(None, &probe).is_ok();
                if debug_enabled() {
                    debug_line(&format!("uia focus handler registered={}", registered));
                }
                Some(Self {
                    uia,
                    _focus: if registered { Some(probe) } else { None },
                    com_inited,
                })
            }
        }

        pub fn focused_is_password(&self) -> bool {
            if focused_element_says_password() {
                return true;
            }
            unsafe {
                let el = match self.uia.GetFocusedElement() {
                    Ok(el) => el,
                    Err(e) => {
                        if debug_enabled() {
                            debug_line(&format!("uia GetFocusedElement failed: {:?}", e));
                        }
                        return false;
                    }
                };
                let raw_pwd = el.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
                let ctrl = el.CurrentControlType().map(|c| c.0).unwrap_or(-1);
                let rect = el.CurrentBoundingRectangle().ok();
                if debug_enabled() {
                    debug_line(&format!(
                        "uia raw_pwd={} ctrl={} rect={:?}",
                        raw_pwd,
                        ctrl,
                        rect.map(|r| (r.left, r.top, r.right, r.bottom))
                    ));
                }
                let is_pwd = match el.CurrentIsPassword() {
                    Ok(b) => b.as_bool(),
                    Err(_) => false,
                };
                if !is_pwd {
                    return false;
                }
                // Guard against buggy third-party UIA/MSAA providers (e.g. WPS Office on Windows 7)
                // that falsely report IsPassword=TRUE on Document/Pane/Custom editor surfaces:
                // real password inputs (browsers, UAC, Win32, Qt, Electron, WPF) expose Edit control
                // type and single-line height (<= 140px).
                let Ok(ctrl_type) = el.CurrentControlType() else {
                    return false;
                };
                if ctrl_type != UIA_EditControlTypeId {
                    return false;
                }
                let Ok(rc) = el.CurrentBoundingRectangle() else {
                    return false;
                };
                if !is_plausible_password_rect(rc.top, rc.bottom) {
                    return false;
                }
                true
            }
        }
    }

    impl Drop for UiaDetector {
        fn drop(&mut self) {
            if self.com_inited {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    fn classic_win32_is_password() -> bool {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.is_null() {
                return false;
            }
            let tid = GetWindowThreadProcessId(fg, std::ptr::null_mut());
            if tid == 0 {
                return false;
            }
            let mut info: GUITHREADINFO = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
            if GetGUIThreadInfo(tid, &mut info) == 0 || info.hwndFocus.is_null() {
                return false;
            }
            // ES_PASSWORD (0x0020) is ONLY valid on Edit / RichEdit window classes!
            // On other Win32 controls (e.g. SysTreeView32 TVS_SHOWSELALWAYS, SysTabControl32
            // TCS_FORCELABELLEFT, Explorer/WPS widgets), bit 0x0020 has an unrelated meaning
            // and would falsely lock JinMaiMai in closed-eyes password mode.
            let mut cls_buf = [0u16; 128];
            let cls_len = GetClassNameW(info.hwndFocus, cls_buf.as_mut_ptr(), cls_buf.len() as i32);
            if cls_len <= 0 {
                return false;
            }
            let cls_name = String::from_utf16_lossy(&cls_buf[..cls_len as usize]);
            if !is_classic_edit_class(&cls_name) {
                return false;
            }
            let style = GetWindowLongPtrW(info.hwndFocus, GWL_STYLE);
            (style & ES_PASSWORD) != 0 && (style & ES_MULTILINE) == 0
        }
    }

    pub fn is_focused_password_field(uia: Option<&UiaDetector>) -> bool {
        let classic = classic_win32_is_password();
        let uia_res = if classic {
            false
        } else if let Some(det) = uia {
            det.focused_is_password()
        } else {
            false
        };
        if debug_enabled() {
            let fg = unsafe {
                let h = GetForegroundWindow();
                let mut buf = [0u16; 256];
                let n = GetClassNameW(h, buf.as_mut_ptr(), buf.len() as i32);
                String::from_utf16_lossy(&buf[..n.max(0) as usize])
            };
            let info = format!(
                "fg_class={} classic={} uia_present={} uia={} final={}",
                fg,
                classic,
                uia.is_some(),
                uia_res,
                classic || uia_res
            );
            debug_line(&info);
        }
        classic || uia_res
    }

    fn debug_enabled() -> bool {
        std::env::var_os("JINMAIMAI_PRIVACY_DEBUG").is_some()
    }

    fn debug_line(msg: &str) {
        use std::io::Write;
        let path = std::env::var_os("APPDATA")
            .map(std::path::PathBuf::from)
            .unwrap_or_default()
            .join("jinmaimai")
            .join("privacy-debug.log");
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{}", msg);
        }
    }
}

#[cfg(target_os = "macos")]
mod mac_impl {
    use std::ffi::c_void;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn IsSecureEventInputEnabled() -> u8;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXUIElementCreateSystemWide() -> *mut c_void;
        fn AXUIElementCopyAttributeValue(
            element: *mut c_void,
            attribute: *const c_void,
            value: *mut *mut c_void,
        ) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_rep: u8,
        ) -> *mut c_void;
        fn CFGetTypeID(cf: *const c_void) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFEqual(cf1: *const c_void, cf2: *const c_void) -> u8;
    }

    unsafe fn make_cf_string(s: &str) -> *mut c_void {
        CFStringCreateWithBytes(
            std::ptr::null(),
            s.as_ptr(),
            s.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            0,
        )
    }

    unsafe fn ax_focused_is_secure_text_field() -> bool {
        if !AXIsProcessTrusted() {
            return false;
        }
        let sys_wide = AXUIElementCreateSystemWide();
        if sys_wide.is_null() {
            return false;
        }
        let attr_focused = make_cf_string("AXFocusedUIElement");
        let attr_subrole = make_cf_string("AXSubrole");
        let secure_subrole = make_cf_string("AXSecureTextField");

        let mut is_secure = false;
        if !attr_focused.is_null() && !attr_subrole.is_null() && !secure_subrole.is_null() {
            let mut focused: *mut c_void = std::ptr::null_mut();
            let err1 = AXUIElementCopyAttributeValue(sys_wide, attr_focused, &mut focused);
            if err1 == 0 && !focused.is_null() {
                let mut subrole: *mut c_void = std::ptr::null_mut();
                let err2 = AXUIElementCopyAttributeValue(focused, attr_subrole, &mut subrole);
                if err2 == 0 && !subrole.is_null() {
                    if CFGetTypeID(subrole) == CFStringGetTypeID()
                        && CFEqual(subrole, secure_subrole) != 0
                    {
                        is_secure = true;
                    }
                    CFRelease(subrole);
                }
                CFRelease(focused);
            }
        }

        if !secure_subrole.is_null() {
            CFRelease(secure_subrole);
        }
        if !attr_subrole.is_null() {
            CFRelease(attr_subrole);
        }
        if !attr_focused.is_null() {
            CFRelease(attr_focused);
        }
        CFRelease(sys_wide);
        is_secure
    }

    pub fn is_focused_password_field() -> bool {
        unsafe {
            if IsSecureEventInputEnabled() != 0 {
                return true;
            }
            ax_focused_is_secure_text_field()
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    #[test]
    fn windows_password_detector_initializes_and_probes_safely() {
        let det = super::win_impl::UiaDetector::new();
        assert!(det.is_some(), "CUIAutomation COM object should initialize cleanly on Windows");
        let _ = super::win_impl::is_focused_password_field(det.as_ref());
    }

    #[cfg(windows)]
    #[test]
    fn classic_edit_class_filter_rejects_non_edit_win32_controls() {
        assert!(super::win_impl::is_classic_edit_class("Edit"));
        assert!(super::win_impl::is_classic_edit_class("RICHEDIT50W"));
        assert!(super::win_impl::is_classic_edit_class("RichEdit20W"));
        assert!(!super::win_impl::is_classic_edit_class("SysTreeView32"));
        assert!(!super::win_impl::is_classic_edit_class("SysListView32"));
        assert!(!super::win_impl::is_classic_edit_class("SysTabControl32"));
        assert!(!super::win_impl::is_classic_edit_class("DirectUIHWND"));
        assert!(!super::win_impl::is_classic_edit_class("Chrome_RenderWidgetHostHWND"));
        assert!(super::win_impl::is_plausible_password_rect(100, 132)); // 32px real password box
        assert!(super::win_impl::is_plausible_password_rect(100, 180)); // 80px HiDPI password box
        assert!(!super::win_impl::is_plausible_password_rect(0, 0));    // broken empty UIA proxy
        assert!(!super::win_impl::is_plausible_password_rect(100, 720)); // 620px WPS Word document
    }
}
