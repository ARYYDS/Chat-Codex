use std::ffi::c_void;
use std::fmt;
use std::mem::{size_of, zeroed};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_MORE_DATA, GetLastError, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::IO::{
    CreateIoCompletionPort, GetQueuedCompletionStatus, OVERLAPPED, PostQueuedCompletionStatus,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOBOBJECT_LIMIT_VIOLATION_INFORMATION, JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION,
    JobObjectAssociateCompletionPortInformation, JobObjectBasicAccountingInformation,
    JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation,
    JobObjectLimitViolationInformation, JobObjectNotificationLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::ProcessStatus::{
    K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
};
use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows_sys::Win32::System::SystemServices::{
    JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO, JOB_OBJECT_MSG_NOTIFICATION_LIMIT,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetCurrentProcess, GetCurrentProcessId, InitializeProcThreadAttributeList, OpenProcess,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
};

use crate::acl_path::{HandleGuard, apply_profile_acl, to_wide_null, validate_raw_path};
use crate::lock::{LockError, ProfileLock};

const JOB_COMPLETION_KEY: usize = 1;
const SHUTDOWN_COMPLETION_KEY: usize = 2;

pub type EventEmitter = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

fn default_port() -> u16 {
    9333
}
fn default_mode() -> String {
    "clean".to_string()
}
fn default_active_limit() -> u32 {
    128
}
fn default_soft_mem_mb() -> u64 {
    4096
}
fn default_hard_mem_mb() -> u64 {
    8192
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnRequest {
    pub chrome_exe: Option<String>,
    pub profile_dir: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_mode")]
    pub mode: String,
    pub start_url: Option<String>,
    #[serde(default = "default_active_limit")]
    pub active_limit: u32,
    #[serde(default = "default_soft_mem_mb")]
    pub soft_mem_mb: u64,
    #[serde(default = "default_hard_mem_mb")]
    pub hard_mem_mb: u64,
    #[serde(default)]
    pub extra_args: Vec<String>,
    pub net_log_path: Option<String>,
    pub proxy_server: Option<String>,
    #[serde(default = "default_true")]
    pub apply_acl: bool,
    #[serde(default)]
    pub raw_args: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnedEvent {
    pub event: &'static str,
    pub root_pid: u32,
    pub self_in_job: bool,
    pub child_in_job: bool,
    pub profile_dir: String,
    pub lock_path: String,
    pub session_id: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerPidMemory {
    pub pid: u32,
    pub working_set_bytes: u64,
    pub private_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStats {
    pub pids: Vec<u32>,
    pub active_processes: u32,
    pub total_working_set_bytes: u64,
    pub peak_job_memory_bytes: u64,
    pub per_pid: Vec<PerPidMemory>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedEvent {
    pub event: &'static str,
    pub forced: bool,
    pub elapsed_ms: u64,
    pub remaining_pids: u32,
}

#[derive(Debug)]
pub struct JobError {
    pub code: &'static str,
    pub message: String,
    pub path: Option<String>,
}

impl JobError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            path: None,
        }
    }
    pub fn with_path(code: &'static str, message: impl Into<String>, path: String) -> Self {
        Self {
            code,
            message: message.into(),
            path: Some(path),
        }
    }
}

impl fmt::Display for JobError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for JobError {}

struct AttrListGuard(*mut c_void);

impl Drop for AttrListGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                DeleteProcThreadAttributeList(self.0);
            }
        }
    }
}

/// Quote a single Windows command-line argument using standard MSVCRT / CommandLineToArgvW rules.
pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\r' | '"')) {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub fn build_command_line(exe: &str, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_windows_arg(exe));
    for a in args {
        parts.push(quote_windows_arg(a));
    }
    parts.join(" ")
}

pub fn resolve_chrome_exe(explicit: Option<&str>) -> Result<String, JobError> {
    if let Some(p) = explicit
        && !p.trim().is_empty()
    {
        if Path::new(p).is_file() {
            return Ok(p.to_string());
        }
        return Err(JobError::new(
            "CHROME_NOT_FOUND",
            format!("executable does not exist: {p}"),
        ));
    }
    let mut candidates = vec![
        PathBuf::from(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
    ];
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local_app).join(r"Google\Chrome\Application\chrome.exe"));
    }
    for c in candidates {
        if c.is_file() {
            return Ok(c.to_string_lossy().into_owned());
        }
    }
    Err(JobError::new(
        "CHROME_NOT_FOUND",
        "stock Google Chrome executable not found in standard paths",
    ))
}

fn has_flag_prefix(args: &[String], prefix: &str) -> bool {
    let lower_prefix = prefix.to_ascii_lowercase();
    args.iter().any(|a| {
        let al = a.to_ascii_lowercase();
        al == lower_prefix || al.starts_with(&format!("{lower_prefix}="))
    })
}

pub fn build_chrome_args(req: &SpawnRequest) -> Result<Vec<String>, JobError> {
    if req.active_limit < 32 {
        return Err(JobError::new(
            "INVALID_ACTIVE_LIMIT",
            format!(
                "activeLimit={} rejected: must be >= 32 to avoid Chrome STATUS_BREAKPOINT crashes",
                req.active_limit
            ),
        ));
    }

    for arg in &req.extra_args {
        let lower = arg.to_ascii_lowercase();
        if lower == "--no-sandbox" || lower.starts_with("--no-sandbox=") {
            return Err(JobError::new(
                "FORBIDDEN_FLAG",
                "--no-sandbox is strictly prohibited by security invariants",
            ));
        }
        if lower == "--remote-allow-origins=*" {
            return Err(JobError::new(
                "FORBIDDEN_FLAG",
                "--remote-allow-origins=* is strictly prohibited by security invariants",
            ));
        }
    }

    if req.raw_args {
        return Ok(req.extra_args.clone());
    }

    let mode = req.mode.trim().to_ascii_lowercase();
    if !matches!(mode.as_str(), "clean" | "debug" | "forensic") {
        return Err(JobError::new(
            "INVALID_MODE",
            format!("invalid mode '{}': expected clean|debug|forensic", req.mode),
        ));
    }

    let mut args: Vec<String> = Vec::new();
    if req.port > 0 {
        if !has_flag_prefix(&req.extra_args, "--remote-debugging-port") {
            args.push(format!("--remote-debugging-port={}", req.port));
        }
        if !has_flag_prefix(&req.extra_args, "--remote-debugging-address") {
            args.push("--remote-debugging-address=127.0.0.1".to_string());
        }
    }
    if !has_flag_prefix(&req.extra_args, "--user-data-dir") {
        args.push(format!("--user-data-dir={}", req.profile_dir));
    }
    for base_flag in [
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-crash-restore-bubble",
    ] {
        if !has_flag_prefix(&req.extra_args, base_flag) {
            args.push(base_flag.to_string());
        }
    }

    if mode == "debug" {
        for flag in [
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-extensions",
        ] {
            if !has_flag_prefix(&req.extra_args, flag) {
                args.push(flag.to_string());
            }
        }
        if !has_flag_prefix(&req.extra_args, "--window-size") {
            args.push("--window-size=1280,720".to_string());
        }
        if !has_flag_prefix(&req.extra_args, "--disable-features") {
            args.push(
                "--disable-features=OptimizationGuideModelDownloading,OnDeviceTailModel,OptimizationHints,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin"
                    .to_string(),
            );
        }
    } else if mode == "forensic"
        && let Some(ref nl) = req.net_log_path
        && !nl.trim().is_empty()
        && !has_flag_prefix(&req.extra_args, "--log-net-log")
    {
        args.push(format!("--log-net-log={nl}"));
        args.push("--net-log-capture-mode=Default".to_string());
        args.push("--net-log-max-size-mb=50".to_string());
        args.push("--net-log-duration=60".to_string());
        args.push("--net-log-file-format=ndjson".to_string());
    }

    if let Some(ref proxy) = req.proxy_server
        && !proxy.trim().is_empty()
        && !has_flag_prefix(&req.extra_args, "--proxy-server")
    {
        args.push(format!("--proxy-server={proxy}"));
    }

    args.extend(req.extra_args.iter().cloned());

    let start_url = match &req.start_url {
        Some(u) => u.trim(),
        None => "about:blank",
    };
    if !start_url.is_empty() {
        let lower_url = start_url.to_ascii_lowercase();
        let allowed = lower_url == "about:blank"
            || lower_url.starts_with("http://")
            || lower_url.starts_with("https://");
        if !allowed {
            return Err(JobError::new(
                "FORBIDDEN_START_URL",
                format!("disallowed startUrl scheme: {start_url}"),
            ));
        }
        if !has_flag_prefix(&req.extra_args, "--new-window") {
            args.push("--new-window".to_string());
        }
        args.push(start_url.to_string());
    }

    Ok(args)
}

fn query_job_pids(job: HANDLE) -> Result<Vec<u32>, u32> {
    let mut slots: usize = 256;
    loop {
        let header_bytes = size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        let byte_len = header_bytes + slots * size_of::<usize>();
        let mut buf = vec![0usize; byte_len.div_ceil(size_of::<usize>())];
        let mut ret_len: u32 = 0;
        let ok = unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicProcessIdList,
                buf.as_mut_ptr().cast::<c_void>(),
                (buf.len() * size_of::<usize>()) as u32,
                &mut ret_len,
            )
        };
        if ok != 0 {
            let list = unsafe { &*(buf.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>()) };
            let count = list.NumberOfProcessIdsInList as usize;
            let base_ptr = std::ptr::addr_of!(list.ProcessIdList) as *const usize;
            let mut pids = Vec::with_capacity(count);
            for i in 0..count {
                let pid = unsafe { *base_ptr.add(i) };
                pids.push(pid as u32);
            }
            return Ok(pids);
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_MORE_DATA {
            let list = unsafe { &*(buf.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>()) };
            let needed = list.NumberOfAssignedProcesses as usize;
            slots = needed.saturating_add(32).max(slots * 2);
            continue;
        }
        return Err(err);
    }
}

fn query_job_accounting(job: HANDLE) -> Result<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, u32> {
    let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
    let mut ret_len: u32 = 0;
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast::<c_void>(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            &mut ret_len,
        )
    };
    if ok == 0 {
        Err(unsafe { GetLastError() })
    } else {
        Ok(info)
    }
}

fn query_job_extended(job: HANDLE) -> Result<JOBOBJECT_EXTENDED_LIMIT_INFORMATION, u32> {
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    let mut ret_len: u32 = 0;
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&mut info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            &mut ret_len,
        )
    };
    if ok == 0 {
        Err(unsafe { GetLastError() })
    } else {
        Ok(info)
    }
}

fn query_proc_memory(pid: u32) -> Option<PerPidMemory> {
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        return None;
    }
    let guard = HandleGuard(h);
    let mut pmc: PROCESS_MEMORY_COUNTERS_EX = unsafe { zeroed() };
    pmc.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    let ok = unsafe {
        K32GetProcessMemoryInfo(
            guard.0,
            (&mut pmc as *mut PROCESS_MEMORY_COUNTERS_EX).cast::<PROCESS_MEMORY_COUNTERS>(),
            size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(PerPidMemory {
        pid,
        working_set_bytes: pmc.WorkingSetSize as u64,
        private_bytes: pmc.PrivateUsage as u64,
    })
}

pub struct SupervisedJob {
    job: HANDLE,
    iocp: HANDLE,
    root_process: HANDLE,
    _root_pid: u32,
    lock: Option<ProfileLock>,
    active_zero: Arc<(Mutex<bool>, Condvar)>,
    monitor: Option<JoinHandle<()>>,
    stopped: bool,
}

impl SupervisedJob {
    pub fn spawn(req: &SpawnRequest, emitter: EventEmitter) -> Result<(Self, SpawnedEvent), JobError> {
        validate_raw_path(&req.profile_dir)
            .map_err(|e| JobError::new(e.code, e.message))?;
        let args = build_chrome_args(req)?;
        let exe_path = resolve_chrome_exe(req.chrome_exe.as_deref())?;

        // 1. Acquire sibling exclusive lock BEFORE CreateProcessW (prevents Chrome ProcessSingleton exit-0 handoff).
        let lock = ProfileLock::acquire(Path::new(&req.profile_dir)).map_err(|e| match e {
            LockError::ProfileLocked { path } => {
                JobError::with_path("PROFILE_LOCKED", format!("profile already locked: {path}"), path)
            }
            LockError::Io { path, message } => JobError::with_path("LOCK_IO_ERROR", message, path),
        })?;
        let lock_path = lock.path().to_string_lossy().into_owned();

        // 2. Ensure profile directory exists and apply explicit-user-SID NTFS ACL.
        if req.apply_acl {
            apply_profile_acl(&req.profile_dir).map_err(|e| JobError::new(e.code, e.message))?;
        } else {
            std::fs::create_dir_all(&req.profile_dir)
                .map_err(|e| JobError::new("CREATE_DIR_FAILED", e.to_string()))?;
        }

        // 3. Check current process job nesting & interactive desktop session ID.
        let mut self_in_job_raw: i32 = 0;
        unsafe {
            IsProcessInJob(GetCurrentProcess(), null_mut(), &mut self_in_job_raw);
        }
        let mut session_id: u32 = 0;
        unsafe {
            ProcessIdToSessionId(GetCurrentProcessId(), &mut session_id);
        }
        let is_headless = args.iter().any(|a| a.to_ascii_lowercase().starts_with("--headless"));
        if session_id == 0 && !is_headless {
            eprintln!("[sandbox-guard] warning: running in non-interactive Session 0 without --headless");
        }

        // 4. Create non-inheritable anonymous nested Job Object (NO breakaway, NO UI restrictions).
        let sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 0,
        };
        let job = unsafe { CreateJobObjectW(&sa, null()) };
        if job.is_null() || job == INVALID_HANDLE_VALUE {
            return Err(JobError::new(
                "CREATE_JOB_FAILED",
                format!("CreateJobObjectW failed (Win32 error {})", unsafe { GetLastError() }),
            ));
        }
        let job_guard = HandleGuard(job);

        let mut ext: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        ext.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        ext.BasicLimitInformation.ActiveProcessLimit = req.active_limit;
        if req.hard_mem_mb > 0 {
            let hard_bytes = (req.hard_mem_mb as usize).saturating_mul(1024 * 1024);
            ext.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            ext.JobMemoryLimit = hard_bytes;
        }
        let ok = unsafe {
            SetInformationJobObject(
                job_guard.0,
                JobObjectExtendedLimitInformation,
                (&ext as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(JobError::new(
                "SET_JOB_LIMITS_FAILED",
                format!("SetInformationJobObject(Extended) failed ({})", unsafe { GetLastError() }),
            ));
        }

        // 5. Bind IOCP and optional soft memory notification threshold.
        let iocp = unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, null_mut(), 0, 1) };
        if iocp.is_null() || iocp == INVALID_HANDLE_VALUE {
            return Err(JobError::new(
                "CREATE_IOCP_FAILED",
                format!("CreateIoCompletionPort failed ({})", unsafe { GetLastError() }),
            ));
        }
        let iocp_guard = HandleGuard(iocp);

        let assoc = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
            CompletionKey: JOB_COMPLETION_KEY as *mut c_void,
            CompletionPort: iocp_guard.0,
        };
        let ok = unsafe {
            SetInformationJobObject(
                job_guard.0,
                JobObjectAssociateCompletionPortInformation,
                (&assoc as *const JOBOBJECT_ASSOCIATE_COMPLETION_PORT).cast::<c_void>(),
                size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
            )
        };
        if ok == 0 {
            return Err(JobError::new(
                "BIND_IOCP_FAILED",
                format!("JobObjectAssociateCompletionPortInformation failed ({})", unsafe { GetLastError() }),
            ));
        }

        if req.soft_mem_mb > 0 {
            let mut notif: JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION = unsafe { zeroed() };
            notif.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY;
            notif.JobMemoryLimit = req.soft_mem_mb.saturating_mul(1024 * 1024);
            let ok = unsafe {
                SetInformationJobObject(
                    job_guard.0,
                    JobObjectNotificationLimitInformation,
                    (&notif as *const JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION).cast::<c_void>(),
                    size_of::<JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                return Err(JobError::new(
                    "SET_SOFT_LIMIT_FAILED",
                    format!("JobObjectNotificationLimitInformation failed ({})", unsafe { GetLastError() }),
                ));
            }
        }

        // 6. Atomically spawn process into Job Object via STARTUPINFOEXW + PROC_THREAD_ATTRIBUTE_JOB_LIST
        //    with bInheritHandles = FALSE and NO CREATE_BREAKAWAY_FROM_JOB.
        let mut attr_size: usize = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut attr_size);
        }
        if attr_size == 0 {
            return Err(JobError::new(
                "ATTR_LIST_FAILED",
                format!("InitializeProcThreadAttributeList size query failed ({})", unsafe { GetLastError() }),
            ));
        }
        let mut attr_buf = vec![0u64; attr_size.div_ceil(8)];
        let attr_ptr = attr_buf.as_mut_ptr().cast::<c_void>();
        let ok = unsafe { InitializeProcThreadAttributeList(attr_ptr, 1, 0, &mut attr_size) };
        if ok == 0 {
            return Err(JobError::new(
                "ATTR_LIST_FAILED",
                format!("InitializeProcThreadAttributeList failed ({})", unsafe { GetLastError() }),
            ));
        }
        let _attr_guard = AttrListGuard(attr_ptr);

        let mut job_list: [HANDLE; 1] = [job_guard.0];
        let ok = unsafe {
            UpdateProcThreadAttribute(
                attr_ptr,
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                job_list.as_mut_ptr().cast::<c_void>(),
                size_of::<HANDLE>(),
                null_mut(),
                null_mut(),
            )
        };
        if ok == 0 {
            return Err(JobError::new(
                "UPDATE_ATTR_FAILED",
                format!("UpdateProcThreadAttribute(JOB_LIST) failed ({})", unsafe { GetLastError() }),
            ));
        }

        let mut si: STARTUPINFOEXW = unsafe { zeroed() };
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        si.lpAttributeList = attr_ptr;

        let app_wide = to_wide_null(&exe_path);
        let cmd_line = build_command_line(&exe_path, &args);
        let mut cmd_wide = to_wide_null(&cmd_line);
        let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };

        let ok = unsafe {
            CreateProcessW(
                app_wide.as_ptr(),
                cmd_wide.as_mut_ptr(),
                null(),
                null(),
                0, // bInheritHandles = FALSE
                EXTENDED_STARTUPINFO_PRESENT,
                null(),
                null(),
                &si.StartupInfo,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(JobError::new(
                "CREATE_PROCESS_FAILED",
                format!("CreateProcessW('{}') failed (Win32 error {})", exe_path, unsafe { GetLastError() }),
            ));
        }
        if !pi.hThread.is_null() {
            unsafe {
                CloseHandle(pi.hThread);
            }
        }

        let mut child_in_job_raw: i32 = 0;
        unsafe {
            IsProcessInJob(pi.hProcess, job_guard.0, &mut child_in_job_raw);
        }

        let active_zero = Arc::new((Mutex::new(false), Condvar::new()));
        let monitor = spawn_iocp_monitor(
            iocp_guard.0 as usize,
            job_guard.0 as usize,
            req.soft_mem_mb,
            Arc::clone(&active_zero),
            emitter,
        );

        let raw_job = job_guard.0;
        let raw_iocp = iocp_guard.0;
        std::mem::forget(job_guard);
        std::mem::forget(iocp_guard);

        let ev = SpawnedEvent {
            event: "spawned",
            root_pid: pi.dwProcessId,
            self_in_job: self_in_job_raw != 0,
            child_in_job: child_in_job_raw != 0,
            profile_dir: req.profile_dir.clone(),
            lock_path,
            session_id,
        };
        let sup = Self {
            job: raw_job,
            iocp: raw_iocp,
            root_process: pi.hProcess,
            _root_pid: pi.dwProcessId,
            lock: Some(lock),
            active_zero,
            monitor: Some(monitor),
            stopped: false,
        };
        Ok((sup, ev))
    }
}

fn spawn_iocp_monitor(
    iocp_raw: usize,
    job_raw: usize,
    soft_mem_mb: u64,
    active_zero: Arc<(Mutex<bool>, Condvar)>,
    emitter: EventEmitter,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let iocp = iocp_raw as HANDLE;
        let job = job_raw as HANDLE;
        loop {
            let mut bytes_transferred: u32 = 0;
            let mut completion_key: usize = 0;
            let mut overlapped: *mut OVERLAPPED = null_mut();
            let ok = unsafe {
                GetQueuedCompletionStatus(
                    iocp,
                    &mut bytes_transferred,
                    &mut completion_key,
                    &mut overlapped,
                    u32::MAX,
                )
            };
            if ok == 0 {
                break;
            }
            if completion_key == SHUTDOWN_COMPLETION_KEY {
                break;
            }
            if completion_key != JOB_COMPLETION_KEY {
                continue;
            }
            if bytes_transferred == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO {
                let (lock, cvar) = &*active_zero;
                if let Ok(mut guard) = lock.lock() {
                    *guard = true;
                    cvar.notify_all();
                }
            } else if bytes_transferred == JOB_OBJECT_MSG_NOTIFICATION_LIMIT {
                let mut viol: JOBOBJECT_LIMIT_VIOLATION_INFORMATION = unsafe { zeroed() };
                let mut ret_len: u32 = 0;
                let got_viol = unsafe {
                    QueryInformationJobObject(
                        job,
                        JobObjectLimitViolationInformation,
                        (&mut viol as *mut JOBOBJECT_LIMIT_VIOLATION_INFORMATION).cast::<c_void>(),
                        size_of::<JOBOBJECT_LIMIT_VIOLATION_INFORMATION>() as u32,
                        &mut ret_len,
                    )
                } != 0;
                let peak = query_job_extended(job)
                    .map(|e| e.PeakJobMemoryUsed as u64)
                    .unwrap_or(0);
                emitter(serde_json::json!({
                    "event": "mem_soft_limit",
                    "softMemMb": soft_mem_mb,
                    "currentJobMemoryBytes": if got_viol { viol.JobMemory } else { peak },
                    "violationLimitBytes": if got_viol { viol.JobMemoryLimit } else { soft_mem_mb.saturating_mul(1024 * 1024) },
                    "peakJobMemoryBytes": peak
                }));
            }
        }
    })
}

impl SupervisedJob {
    pub fn stats(&self) -> Result<JobStats, JobError> {
        if self.stopped {
            return Ok(JobStats {
                pids: Vec::new(),
                active_processes: 0,
                total_working_set_bytes: 0,
                peak_job_memory_bytes: 0,
                per_pid: Vec::new(),
            });
        }
        let pids = query_job_pids(self.job).map_err(|e| {
            JobError::new(
                "QUERY_PIDS_FAILED",
                format!("JobObjectBasicProcessIdList failed (Win32 error {e})"),
            )
        })?;
        let acct = query_job_accounting(self.job).map_err(|e| {
            JobError::new(
                "QUERY_ACCOUNTING_FAILED",
                format!("JobObjectBasicAccountingInformation failed (Win32 error {e})"),
            )
        })?;
        let ext = query_job_extended(self.job).map_err(|e| {
            JobError::new(
                "QUERY_EXTENDED_FAILED",
                format!("JobObjectExtendedLimitInformation failed (Win32 error {e})"),
            )
        })?;

        let mut per_pid = Vec::with_capacity(pids.len());
        let mut total_ws = 0u64;
        for &pid in &pids {
            if let Some(m) = query_proc_memory(pid) {
                total_ws = total_ws.saturating_add(m.working_set_bytes);
                per_pid.push(m);
            }
        }

        Ok(JobStats {
            pids,
            active_processes: acct.ActiveProcesses,
            total_working_set_bytes: total_ws,
            peak_job_memory_bytes: ext.PeakJobMemoryUsed as u64,
            per_pid,
        })
    }

    fn is_active_zero(&self) -> bool {
        if let Ok(g) = self.active_zero.0.lock()
            && *g
        {
            return true;
        }
        query_job_accounting(self.job)
            .map(|a| a.ActiveProcesses == 0)
            .unwrap_or(true)
    }

    fn wait_for_zero(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if self.is_active_zero() {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let step = (deadline - now).min(Duration::from_millis(15));
            let (lock, cvar) = &*self.active_zero;
            if let Ok(guard) = lock.lock() {
                if *guard {
                    return true;
                }
                let _ = cvar.wait_timeout(guard, step);
            } else {
                thread::sleep(step);
            }
        }
    }

    pub fn stop(&mut self, graceful_wait_ms: u64) -> Result<StoppedEvent, JobError> {
        if self.stopped {
            return Ok(StoppedEvent {
                event: "stopped",
                forced: false,
                elapsed_ms: 0,
                remaining_pids: 0,
            });
        }
        let start = Instant::now();
        let mut forced = false;

        if !self.wait_for_zero(Duration::from_millis(graceful_wait_ms)) {
            forced = true;
            unsafe {
                TerminateJobObject(self.job, 1);
            }
            let _ = self.wait_for_zero(Duration::from_secs(5));
        }

        // Stop IOCP monitor cleanly before closing Job & IOCP handles.
        if !self.iocp.is_null() {
            unsafe {
                PostQueuedCompletionStatus(self.iocp, 0, SHUTDOWN_COMPLETION_KEY, null_mut());
            }
        }
        if let Some(handle) = self.monitor.take() {
            let _ = handle.join();
        }

        let remaining_before_close = query_job_accounting(self.job)
            .map(|a| a.ActiveProcesses)
            .unwrap_or(0);

        // Close Job handle (triggers KILL_ON_JOB_CLOSE guarantee) and verify root exit.
        if !self.job.is_null() {
            unsafe {
                CloseHandle(self.job);
            }
            self.job = null_mut();
        }
        if !self.root_process.is_null() {
            let wait_rc = unsafe { WaitForSingleObject(self.root_process, 1500) };
            let _ = wait_rc == WAIT_OBJECT_0;
            unsafe {
                CloseHandle(self.root_process);
            }
            self.root_process = null_mut();
        }
        if !self.iocp.is_null() {
            unsafe {
                CloseHandle(self.iocp);
            }
            self.iocp = null_mut();
        }

        // Release sibling .sandbox.lock only AFTER all processes are dead.
        self.lock = None;
        self.stopped = true;

        Ok(StoppedEvent {
            event: "stopped",
            forced,
            elapsed_ms: start.elapsed().as_millis() as u64,
            remaining_pids: remaining_before_close,
        })
    }
}

impl Drop for SupervisedJob {
    fn drop(&mut self) {
        if !self.stopped {
            let _ = self.stop(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noop_emitter() -> EventEmitter {
        Arc::new(|_| {})
    }

    #[test]
    fn rejects_low_active_limit_and_forbidden_flags() {
        let mut req = SpawnRequest {
            chrome_exe: None,
            profile_dir: r"C:\sandbox_tmp\dummy".to_string(),
            port: 9333,
            mode: "clean".to_string(),
            start_url: None,
            active_limit: 16,
            soft_mem_mb: 4096,
            hard_mem_mb: 8192,
            extra_args: vec![],
            net_log_path: None,
            proxy_server: None,
            apply_acl: false,
            raw_args: false,
        };
        assert_eq!(build_chrome_args(&req).unwrap_err().code, "INVALID_ACTIVE_LIMIT");

        req.active_limit = 128;
        req.extra_args = vec!["--no-sandbox".to_string()];
        assert_eq!(build_chrome_args(&req).unwrap_err().code, "FORBIDDEN_FLAG");

        req.extra_args = vec!["--remote-allow-origins=*".to_string()];
        assert_eq!(build_chrome_args(&req).unwrap_err().code, "FORBIDDEN_FLAG");

        req.extra_args = vec![];
        let clean = build_chrome_args(&req).unwrap();
        assert!(clean.iter().any(|a| a == "--remote-debugging-port=9333"));
        assert!(clean.iter().any(|a| a == "--remote-debugging-address=127.0.0.1"));
        assert!(!clean.iter().any(|a| a.starts_with("--disable-component-update")));

        req.mode = "debug".to_string();
        let debug = build_chrome_args(&req).unwrap();
        assert!(debug.iter().any(|a| a == "--disable-background-networking"));
        assert!(debug.iter().any(|a| a.contains("AvoidCorsURLLoaderRestartOnRedirect")));
    }

    #[test]
    fn nested_job_spawns_tracks_stats_enforces_lock_and_terminates() {
        let base = std::env::temp_dir().join(format!("sg_job_ut_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prof = base.join("prof_job");
        std::fs::create_dir_all(&prof).unwrap();

        let req = SpawnRequest {
            chrome_exe: Some(r"C:\Windows\System32\PING.EXE".to_string()),
            profile_dir: prof.to_string_lossy().into_owned(),
            port: 0,
            mode: "clean".to_string(),
            start_url: Some(String::new()),
            active_limit: 128,
            soft_mem_mb: 4096,
            hard_mem_mb: 8192,
            extra_args: vec!["-n".into(), "30".into(), "127.0.0.1".into()],
            net_log_path: None,
            proxy_server: None,
            apply_acl: true,
            raw_args: true,
        };

        let (mut job, ev) = SupervisedJob::spawn(&req, noop_emitter()).expect("spawn should succeed");
        assert!(ev.child_in_job);
        assert!(ev.root_pid > 0);

        // Concurrent second spawn on same profile MUST fail fast with PROFILE_LOCKED.
        let err = SupervisedJob::spawn(&req, noop_emitter()).err().expect("must contend");
        assert_eq!(err.code, "PROFILE_LOCKED");

        let st = job.stats().expect("stats should succeed");
        assert!(st.pids.contains(&ev.root_pid));
        assert!(st.active_processes >= 1);
        assert!(st.total_working_set_bytes > 0);

        let stopped = job.stop(0).expect("stop should succeed");
        assert!(stopped.forced);
        assert_eq!(stopped.remaining_pids, 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn iocp_soft_memory_notification_fires_before_hard_limit() {
        let base = std::env::temp_dir().join(format!("sg_job_soft_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prof = base.join("prof_soft");
        std::fs::create_dir_all(&prof).unwrap();

        let events: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let events_cb = Arc::clone(&events);
        let emitter: EventEmitter = Arc::new(move |val| {
            if let Ok(mut g) = events_cb.lock() {
                g.push(val);
            }
        });

        let req = SpawnRequest {
            chrome_exe: Some(r"C:\Windows\System32\PING.EXE".to_string()),
            profile_dir: prof.to_string_lossy().into_owned(),
            port: 0,
            mode: "clean".to_string(),
            start_url: Some(String::new()),
            active_limit: 128,
            soft_mem_mb: 1, // 1 MiB soft alert threshold; PING.EXE commits >1 MiB
            hard_mem_mb: 512,
            extra_args: vec!["-n".into(), "5".into(), "127.0.0.1".into()],
            net_log_path: None,
            proxy_server: None,
            apply_acl: false,
            raw_args: true,
        };

        let (mut job, _ev) = SupervisedJob::spawn(&req, emitter).expect("spawn should succeed");
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut saw_soft = false;
        while Instant::now() < deadline {
            if let Ok(g) = events.lock()
                && g.iter().any(|v| v.get("event").and_then(|e| e.as_str()) == Some("mem_soft_limit"))
            {
                saw_soft = true;
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(saw_soft, "expected IOCP mem_soft_limit event, got {:?}", events.lock().unwrap());
        let _ = job.stop(0);
        let _ = std::fs::remove_dir_all(&base);
    }
}
