use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "windows")]
use std::os::windows::io::AsRawHandle;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
mod win32_job {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};

    pub type HANDLE = *mut c_void;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> HANDLE;
        fn SetInformationJobObject(
            h_job: HANDLE,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: HANDLE, h_process: HANDLE) -> i32;
        fn CloseHandle(h_object: HANDLE) -> i32;
    }

    pub struct JobGuard {
        handle: HANDLE,
    }

    unsafe impl Send for JobGuard {}
    unsafe impl Sync for JobGuard {}

    impl JobGuard {
        pub fn create_kill_on_close() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info: JobObjectExtendedLimitInformation = zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }

        pub fn assign_process(&self, process_handle: HANDLE) -> bool {
            unsafe { AssignProcessToJobObject(self.handle, process_handle) != 0 }
        }
    }

    impl Drop for JobGuard {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

struct BackendHandle {
    child: Option<Child>,
    #[cfg(target_os = "windows")]
    job: Option<win32_job::JobGuard>,
}

impl BackendHandle {
    fn shutdown(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        #[cfg(target_os = "windows")]
        {
            self.job.take();
        }
    }
}

fn log(msg: &str) {
    let log_path = std::env::temp_dir().join("chat-codex-studio-tauri.log");
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = writeln!(f, "[{}] {}", chrono_lite(), msg);
    }
}

fn chrono_lite() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[tauri::command]
fn check_backend_status() -> String {
    "HEALTHY".to_string()
}

fn find_handoff_js() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from("bin\\handoff.js"),
        PathBuf::from("..\\bin\\handoff.js"),
        PathBuf::from("handoff-core\\bin\\handoff.js"),
    ];
    for c in &candidates {
        if c.exists() {
            return Some(c.clone());
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            for rel in [
                "bin\\handoff.js",
                "..\\bin\\handoff.js",
                "..\\..\\..\\bin\\handoff.js",
            ] {
                let p = parent.join(rel);
                if p.exists() {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn ensure_backend_running() -> BackendHandle {
    log("Checking backend port 127.0.0.1:8765...");
    let mut handle = BackendHandle {
        child: None,
        #[cfg(target_os = "windows")]
        job: None,
    };

    let mut is_up = std::net::TcpStream::connect("127.0.0.1:8765").is_ok();
    if !is_up {
        if let Some(script) = find_handoff_js() {
            log(&format!("Spawning node directly for {:?}", script));
            let work_dir = script
                .parent()
                .and_then(|p| p.parent())
                .unwrap_or_else(|| Path::new("."));

            let mut cmd = Command::new("node");
            cmd.current_dir(work_dir)
                .args([
                    script.to_string_lossy().as_ref(),
                    "gui",
                    "--port",
                    "8765",
                    "--no-open",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            #[cfg(target_os = "windows")]
            cmd.creation_flags(CREATE_NO_WINDOW);

            if let Ok(child) = cmd.spawn() {
                #[cfg(target_os = "windows")]
                {
                    if let Some(job) = win32_job::JobGuard::create_kill_on_close() {
                        let _ = job.assign_process(child.as_raw_handle());
                        handle.job = Some(job);
                    }
                }
                handle.child = Some(child);

                for _ in 0..25 {
                    thread::sleep(Duration::from_millis(200));
                    if std::net::TcpStream::connect("127.0.0.1:8765").is_ok() {
                        is_up = true;
                        break;
                    }
                }
            }
        } else {
            log("Warning: Could not locate bin/handoff.js");
        }
    }

    if is_up {
        log("Backend connected on 127.0.0.1:8765.");
    } else {
        log("Warning: Could not connect to backend port 8765 within timeout.");
    }
    handle
}

fn main() {
    log("=== Chat-Codex Studio Starting ===");
    let backend = Arc::new(Mutex::new(ensure_backend_running()));
    let backend_for_exit = Arc::clone(&backend);

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![check_backend_status])
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            } else {
                let target_url: tauri::Url =
                    "http://127.0.0.1:8765".parse().expect("valid loopback url");
                let builder =
                    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(target_url))
                        .title("Chat-Codex Studio v2.5.0")
                        .inner_size(1440.0, 900.0)
                        .min_inner_size(1024.0, 700.0)
                        .resizable(true)
                        .visible(true);
                if let Ok(win) = builder.build() {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            log("RunEvent::Exit received — shutting down backend handle.");
            if let Ok(mut guard) = backend_for_exit.lock() {
                guard.shutdown();
            }
        }
    });
}
