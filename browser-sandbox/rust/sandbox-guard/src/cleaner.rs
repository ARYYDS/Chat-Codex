use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
    GetFileAttributesW, INVALID_FILE_ATTRIBUTES, SetFileAttributesW,
};
use windows_sys::Win32::System::RestartManager::{
    CCH_RM_SESSION_KEY, RM_PROCESS_INFO, RmEndSession, RmGetList, RmRegisterResources,
    RmStartSession,
};

use crate::acl_path::{check_path_in_root, open_handle, to_wide_null, wide_slice_to_string};

const BACKOFF_MS: [u64; 7] = [50, 100, 200, 500, 1000, 2000, 4000];
const MAX_RM_FILES: usize = 64;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CulpritProcess {
    pub pid: u32,
    pub app_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_short_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupResult {
    pub event: &'static str,
    pub ok: bool,
    pub dir: String,
    pub attempts: u32,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "is_false")]
    pub already_absent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub locked_files: Vec<String>,
    pub culprits: Vec<CulpritProcess>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

struct RmSessionGuard(u32);

impl Drop for RmSessionGuard {
    fn drop(&mut self) {
        unsafe {
            RmEndSession(self.0);
        }
    }
}

fn is_retryable_io_error(err: &io::Error) -> bool {
    if matches!(
        err.raw_os_error(),
        Some(5)   // ERROR_ACCESS_DENIED
        | Some(32)  // ERROR_SHARING_VIOLATION
        | Some(33)  // ERROR_LOCK_VIOLATION
        | Some(145) // ERROR_DIR_NOT_EMPTY
        | Some(170) // ERROR_BUSY
    ) {
        return true;
    }
    matches!(
        err.kind(),
        io::ErrorKind::PermissionDenied
            | io::ErrorKind::DirectoryNotEmpty
            | io::ErrorKind::ResourceBusy
    )
}

fn clear_readonly_if_needed(path: &Path) {
    let wide = to_wide_null(&path.to_string_lossy());
    let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
    if attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_READONLY) != 0 {
        let cleared = attrs & !FILE_ATTRIBUTE_READONLY;
        let next = if cleared == 0 { FILE_ATTRIBUTE_NORMAL } else { cleared };
        unsafe {
            SetFileAttributesW(wide.as_ptr(), next);
        }
    }
}

fn remove_file_safe(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
            clear_readonly_if_needed(path);
            std::fs::remove_file(path)
        }
        Err(e) => Err(e),
    }
}

fn remove_dir_safe(path: &Path) -> io::Result<()> {
    match std::fs::remove_dir(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
            clear_readonly_if_needed(path);
            std::fs::remove_dir(path)
        }
        Err(e) => Err(e),
    }
}

/// Recursively remove a directory tree without following any reparse point/junction/symlink.
fn try_remove_tree(
    dir: &Path,
    locked_files: &mut Vec<PathBuf>,
    last_err: &mut Option<io::Error>,
    retryable: &mut bool,
) {
    let entries = match std::fs::read_dir(dir) {
        Ok(it) => it,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return,
        Err(e) => {
            if is_retryable_io_error(&e) {
                *retryable = true;
            }
            *last_err = Some(e);
            return;
        }
    };

    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                if is_retryable_io_error(&e) {
                    *retryable = true;
                }
                *last_err = Some(e);
                continue;
            }
        };
        let path = entry.path();
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => {
                if is_retryable_io_error(&e) {
                    *retryable = true;
                }
                *last_err = Some(e);
                continue;
            }
        };

        let is_reparse = open_handle(&path, true)
            .map(|(_h, attrs)| (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
            .unwrap_or(false);

        if is_reparse || meta.file_type().is_symlink() {
            // Never recurse into a junction/symlink; remove only the link itself.
            let res = if meta.is_dir() {
                remove_dir_safe(&path).or_else(|_| remove_file_safe(&path))
            } else {
                remove_file_safe(&path)
            };
            if let Err(e) = res {
                if is_retryable_io_error(&e) {
                    *retryable = true;
                }
                *last_err = Some(e);
            }
        } else if meta.is_dir() {
            try_remove_tree(&path, locked_files, last_err, retryable);
        } else if let Err(e) = remove_file_safe(&path) {
            if is_retryable_io_error(&e) {
                *retryable = true;
            }
            if locked_files.len() < MAX_RM_FILES {
                locked_files.push(path);
            }
            *last_err = Some(e);
        }
    }

    if let Err(e) = remove_dir_safe(dir) {
        if is_retryable_io_error(&e) {
            *retryable = true;
        }
        *last_err = Some(e);
    }
}

fn collect_remaining_files(dir: &Path, out: &mut Vec<PathBuf>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= limit {
            break;
        }
        let p = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_remaining_files(&p, out, limit);
        } else if !out.contains(&p) {
            out.push(p);
        }
    }
}

/// Tier 2 diagnostic escalation via Windows Restart Manager (`RmStartSession` ->
/// `RmRegisterResources` -> two-call `RmGetList`) returning exact culprit PIDs & app names.
pub fn diagnose_locked_files(paths: &[PathBuf]) -> Vec<CulpritProcess> {
    if paths.is_empty() {
        return Vec::new();
    }
    let mut session_handle: u32 = 0;
    let mut session_key = [0u16; (CCH_RM_SESSION_KEY + 1) as usize];
    let rc = unsafe { RmStartSession(&mut session_handle, 0, session_key.as_mut_ptr()) };
    if rc != ERROR_SUCCESS {
        return Vec::new();
    }
    let _session = RmSessionGuard(session_handle);

    let wide_storage: Vec<Vec<u16>> = paths
        .iter()
        .take(MAX_RM_FILES)
        .map(|p| to_wide_null(&p.to_string_lossy()))
        .collect();
    let ptrs: Vec<*const u16> = wide_storage.iter().map(|w| w.as_ptr()).collect();

    let rc = unsafe {
        RmRegisterResources(
            session_handle,
            ptrs.len() as u32,
            ptrs.as_ptr(),
            0,
            null(),
            0,
            null(),
        )
    };
    if rc != ERROR_SUCCESS {
        return Vec::new();
    }

    let mut needed: u32 = 0;
    let mut count: u32 = 0;
    let mut reboot_reasons: u32 = 0;
    let rc = unsafe {
        RmGetList(
            session_handle,
            &mut needed,
            &mut count,
            null_mut(),
            &mut reboot_reasons,
        )
    };
    if rc != ERROR_MORE_DATA || needed == 0 {
        return Vec::new();
    }

    let mut infos = vec![RM_PROCESS_INFO::default(); (needed as usize) + 4];
    let mut cap = infos.len() as u32;
    let rc = unsafe {
        RmGetList(
            session_handle,
            &mut needed,
            &mut cap,
            infos.as_mut_ptr(),
            &mut reboot_reasons,
        )
    };
    if rc != ERROR_SUCCESS {
        return Vec::new();
    }

    let mut seen: HashSet<(u32, String)> = HashSet::new();
    let mut culprits = Vec::new();
    for info in &infos[..(cap as usize).min(infos.len())] {
        let pid = info.Process.dwProcessId;
        let app_name = wide_slice_to_string(&info.strAppName);
        let svc = wide_slice_to_string(&info.strServiceShortName);
        if seen.insert((pid, app_name.clone())) {
            culprits.push(CulpritProcess {
                pid,
                app_name,
                service_short_name: if svc.is_empty() { None } else { Some(svc) },
            });
        }
    }
    culprits
}

/// Validate `dir` strictly inside `root` via `acl_path::check_path_in_root`, then remove it
/// using Tier 1 exponential backoff (`50..4000 ms`) and Tier 2 Restart Manager diagnostics.
pub fn cleanup_dir(root: &str, dir: &str) -> CleanupResult {
    cleanup_dir_with_schedule(root, dir, &BACKOFF_MS)
}

pub(crate) fn cleanup_dir_with_schedule(root: &str, dir: &str, schedule_ms: &[u64]) -> CleanupResult {
    let start = Instant::now();
    let checked = match check_path_in_root(root, dir) {
        Ok(c) => c,
        Err(e) => {
            return CleanupResult {
                event: "cleaned",
                ok: false,
                dir: dir.to_string(),
                attempts: 0,
                elapsed_ms: start.elapsed().as_millis() as u64,
                already_absent: false,
                error: Some(e.code.to_string()),
                last_error: Some(e.message),
                locked_files: Vec::new(),
                culprits: Vec::new(),
            };
        }
    };

    let target = PathBuf::from(&checked.canonical_target);
    if !target.exists() {
        return CleanupResult {
            event: "cleaned",
            ok: true,
            dir: checked.canonical_target,
            attempts: 0,
            elapsed_ms: start.elapsed().as_millis() as u64,
            already_absent: true,
            error: None,
            last_error: None,
            locked_files: Vec::new(),
            culprits: Vec::new(),
        };
    }

    let mut attempts = 0u32;
    let mut last_err: Option<io::Error> = None;
    let mut locked_files: Vec<PathBuf> = Vec::new();

    for step in 0..=schedule_ms.len() {
        attempts += 1;
        locked_files.clear();
        last_err = None;
        let mut retryable = false;

        try_remove_tree(&target, &mut locked_files, &mut last_err, &mut retryable);
        if !target.exists() {
            return CleanupResult {
                event: "cleaned",
                ok: true,
                dir: checked.canonical_target,
                attempts,
                elapsed_ms: start.elapsed().as_millis() as u64,
                already_absent: false,
                error: None,
                last_error: None,
                locked_files: Vec::new(),
                culprits: Vec::new(),
            };
        }
        if !retryable || step == schedule_ms.len() {
            break;
        }
        thread::sleep(Duration::from_millis(schedule_ms[step]));
    }

    collect_remaining_files(&target, &mut locked_files, MAX_RM_FILES);
    let culprits = diagnose_locked_files(&locked_files);
    CleanupResult {
        event: "cleaned",
        ok: false,
        dir: checked.canonical_target,
        attempts,
        elapsed_ms: start.elapsed().as_millis() as u64,
        already_absent: false,
        error: Some("CLEANUP_FAILED".to_string()),
        last_error: last_err.map(|e| e.to_string()),
        locked_files: locked_files
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        culprits,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;

    #[test]
    fn cleanup_refuses_escape_outside_root() {
        let base = std::env::temp_dir().join(format!("sg_clean_ut_esc_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let res = cleanup_dir(&base.to_string_lossy(), r"..\outside");
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some("TRAVERSAL_FORBIDDEN"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn cleanup_removes_nested_readonly_tree_attempt_one() {
        let base = std::env::temp_dir().join(format!("sg_clean_ut_ok_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prof = base.join("profile_1");
        let sub = prof.join("Default");
        std::fs::create_dir_all(&sub).unwrap();
        let f = sub.join("readonly.txt");
        std::fs::write(&f, b"hello").unwrap();
        let mut perms = std::fs::metadata(&f).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&f, perms).unwrap();

        let res = cleanup_dir(&base.to_string_lossy(), &prof.to_string_lossy());
        assert!(res.ok, "expected ok cleanup, got {res:?}");
        assert_eq!(res.attempts, 1);
        assert!(!prof.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn cleanup_reports_restart_manager_culprit_on_locked_file() {
        let base = std::env::temp_dir().join(format!("sg_clean_ut_rm_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let prof = base.join("locked_prof");
        std::fs::create_dir_all(&prof).unwrap();
        let locked = prof.join("held.db");

        // Hold an exclusive handle with share_mode(0) so delete fails with SHARING_VIOLATION.
        let handle = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .open(&locked)
            .unwrap();

        let res = cleanup_dir_with_schedule(
            &base.to_string_lossy(),
            &prof.to_string_lossy(),
            &[10, 20],
        );
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some("CLEANUP_FAILED"));
        assert_eq!(res.attempts, 3);
        assert!(!res.locked_files.is_empty());
        assert!(
            res.culprits.iter().any(|c| c.pid == std::process::id()),
            "expected Restart Manager to identify current process PID {}, got {:?}",
            std::process::id(),
            res.culprits
        );

        drop(handle);
        let res2 = cleanup_dir(&base.to_string_lossy(), &prof.to_string_lossy());
        assert!(res2.ok);
        let _ = std::fs::remove_dir_all(&base);
    }
}
